import Foundation

enum APIClientError: Error {
    case invalidServerURL
    case unauthorized
    case requestFailed(statusCode: Int)

    /// The server understood the request and refuses this data (malformed
    /// or oversized batch). Retrying the identical payload can never
    /// succeed, unlike a 5xx, 429 or network error.
    var isPermanentRejection: Bool {
        if case .requestFailed(let status) = self { return [400, 413, 422].contains(status) }
        return false
    }
}

/// Pushes activity timestamps to the server. Abstracted so `ActivityQueue`
/// can be tested against a fake without making real network calls.
protocol EventsAPIClient {
    /// Posts a batch of timestamps to `POST {serverBaseURL}/api/events`,
    /// authenticated with the device's API key. `workType` is what all of
    /// them were captured under; nil ("as defined on the server") is
    /// omitted from the request. `aiTools` runs parallel to `timestamps`:
    /// the AI tool each event was captured in, nil for none; it is omitted
    /// from the request when no event has one. See API_CONTRACT.md.
    func postEvents(
        _ timestamps: [Date], workType: WorkType?, aiTools: [String?], serverBaseURL: String, apiKey: String
    ) async throws
}

/// Reads the AI tool list via `GET /api/tracker/ai-config`.
protocol AIConfigAPIClient {
    func getAIConfig(serverBaseURL: String, apiKey: String) async throws -> AITrackingConfig
}

/// Adds one app to the server's AI tool list via `POST /api/tracker/ai-apps`.
protocol AIAppsAPIClient {
    @discardableResult
    func addAIApp(name: String, bundleId: String, serverBaseURL: String, apiKey: String) async throws -> AITrackingConfig
}

private struct AddAIAppBody: Encodable {
    let name: String
    let bundleId: String
}

private struct EventsBatchBody: Encodable {
    let timestamps: [String]
    let workType: WorkType?
    /// nil (omitted) when none of the events has a tool; otherwise one entry
    /// per timestamp, JSON null for "no tool".
    let aiTools: [String?]?
}

private struct EventsResponseBody: Decodable {
    let trackingMode: String?
    let acceptsWorkType: Bool?
    let acceptsAiTools: Bool?
}

private struct TrackingModeBody: Decodable {
    let trackingMode: String
}

final class URLSessionEventsAPIClient: EventsAPIClient, TrackingModeAPIClient, AIConfigAPIClient, AIAppsAPIClient {
    private let session: URLSession
    private let dateFormatter: ISO8601DateFormatter

    /// Called with the device's current tracking mode whenever an event
    /// batch is accepted (the server includes it in the response) — see
    /// `TrackingModeController.report`. May be called on any thread.
    var onTrackingModeReported: ((TrackingMode) -> Void)?

    /// Called after every accepted batch that carried a work type: true if
    /// the server stored it, false if it's a pre-v1.30 server that silently
    /// ignored it (no `acceptsWorkType` in the response). May be called on
    /// any thread.
    var onWorkTypeSupportReported: ((Bool) -> Void)?

    /// Same for AI tools (v1.35): called after every accepted batch that
    /// carried at least one; false means a server that silently ignored them.
    /// May be called on any thread.
    var onAiToolsSupportReported: ((Bool) -> Void)?

    init(session: URLSession = .shared) {
        self.session = session
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        self.dateFormatter = formatter
    }

    func postEvents(
        _ timestamps: [Date], workType: WorkType?, aiTools: [String?], serverBaseURL: String, apiKey: String
    ) async throws {
        let sendsAiTools = aiTools.contains { $0 != nil }
        let body = try JSONEncoder().encode(
            EventsBatchBody(
                timestamps: timestamps.map { dateFormatter.string(from: $0) },
                workType: workType,
                aiTools: sendsAiTools ? aiTools : nil
            )
        )
        let data = try await send("POST", path: "api/events", body: body, serverBaseURL: serverBaseURL, apiKey: apiKey)

        // Servers before v1.24 answer with an empty body; that's fine.
        let response = try? JSONDecoder().decode(EventsResponseBody.self, from: data)
        if let raw = response?.trackingMode, let mode = TrackingMode(rawValue: raw) {
            onTrackingModeReported?(mode)
        }
        if workType != nil {
            onWorkTypeSupportReported?(response?.acceptsWorkType == true)
        }
        if sendsAiTools {
            onAiToolsSupportReported?(response?.acceptsAiTools == true)
        }
    }

    func getAIConfig(serverBaseURL: String, apiKey: String) async throws -> AITrackingConfig {
        let data = try await send("GET", path: "api/tracker/ai-config", body: nil, serverBaseURL: serverBaseURL, apiKey: apiKey)
        guard let config = try? JSONDecoder().decode(AITrackingConfig.self, from: data) else {
            throw APIClientError.requestFailed(statusCode: -1)
        }
        return config
    }

    func addAIApp(name: String, bundleId: String, serverBaseURL: String, apiKey: String) async throws -> AITrackingConfig {
        let body = try JSONEncoder().encode(AddAIAppBody(name: name, bundleId: bundleId))
        let data = try await send("POST", path: "api/tracker/ai-apps", body: body, serverBaseURL: serverBaseURL, apiKey: apiKey)
        guard let config = try? JSONDecoder().decode(AITrackingConfig.self, from: data) else {
            throw APIClientError.requestFailed(statusCode: -1)
        }
        return config
    }

    func getTrackingMode(serverBaseURL: String, apiKey: String) async throws -> TrackingMode {
        let data = try await send("GET", path: "api/tracker/mode", body: nil, serverBaseURL: serverBaseURL, apiKey: apiKey)
        return try Self.decodeMode(data)
    }

    private static func decodeMode(_ data: Data) throws -> TrackingMode {
        guard let body = try? JSONDecoder().decode(TrackingModeBody.self, from: data),
              let mode = TrackingMode(rawValue: body.trackingMode) else {
            throw APIClientError.requestFailed(statusCode: -1)
        }
        return mode
    }

    private func send(_ method: String, path: String, body: Data?, serverBaseURL: String, apiKey: String) async throws -> Data {
        guard let base = URL(string: serverBaseURL) else {
            throw APIClientError.invalidServerURL
        }
        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = method
        request.timeoutInterval = TrackerConstants.requestTimeoutSeconds
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.httpBody = body

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw APIClientError.requestFailed(statusCode: -1)
        }
        if http.statusCode == 401 {
            throw APIClientError.unauthorized
        }
        guard (200...299).contains(http.statusCode) else {
            throw APIClientError.requestFailed(statusCode: http.statusCode)
        }
        return data
    }
}
