import XCTest
@testable import WorkTrackerTracker

/// Serves canned responses to `URLSession` requests, recording each request.
private final class StubURLProtocol: URLProtocol {
    static var responses: [(status: Int, body: String)] = []
    static var requests: [URLRequest] = []
    static var bodies: [Data] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.requests.append(request)
        if let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            stream.close()
            Self.bodies.append(data)
        } else {
            Self.bodies.append(request.httpBody ?? Data())
        }
        let (status, body) = Self.responses.isEmpty ? (500, "") : Self.responses.removeFirst()
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class APIClientTests: XCTestCase {
    private var client: URLSessionEventsAPIClient!

    override func setUp() {
        super.setUp()
        StubURLProtocol.responses = []
        StubURLProtocol.requests = []
        StubURLProtocol.bodies = []
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        client = URLSessionEventsAPIClient(session: URLSession(configuration: configuration))
    }

    func test_postEvents_reportsTheModeFromTheResponse() async throws {
        StubURLProtocol.responses = [(201, #"{"trackingMode":"alwaysLeisure","acceptsWorkType":true}"#)]
        var reported: TrackingMode?
        client.onTrackingModeReported = { reported = $0 }

        try await client.postEvents([Date()], workType: nil, aiTools: [nil], serverBaseURL: "https://example.test", apiKey: "k")
        XCTAssertEqual(reported, .alwaysLeisure)
    }

    func test_postEvents_acceptsAnOlderServersEmptyBody() async throws {
        StubURLProtocol.responses = [(201, "")]
        var reported: TrackingMode?
        client.onTrackingModeReported = { reported = $0 }

        try await client.postEvents([Date()], workType: nil, aiTools: [nil], serverBaseURL: "https://example.test", apiKey: "k")
        XCTAssertNil(reported)
    }

    func test_postEvents_omitsANilWorkType_andDoesNotReportSupport() async throws {
        StubURLProtocol.responses = [(201, #"{"trackingMode":"auto"}"#)]
        var supportReports: [Bool] = []
        client.onWorkTypeSupportReported = { supportReports.append($0) }

        try await client.postEvents([Date()], workType: nil, aiTools: [nil], serverBaseURL: "https://example.test", apiKey: "k")

        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[0]) as? [String: Any])
        XCTAssertNil(body["workType"])
        XCTAssertEqual(supportReports, [])
    }

    func test_postEvents_sendsTheWorkType_andReportsWhetherTheServerStoredIt() async throws {
        StubURLProtocol.responses = [
            (201, #"{"trackingMode":"auto","acceptsWorkType":true}"#),
            (201, #"{"trackingMode":"auto"}"#),
        ]
        var supportReports: [Bool] = []
        client.onWorkTypeSupportReported = { supportReports.append($0) }

        try await client.postEvents([Date()], workType: .leisure, aiTools: [nil], serverBaseURL: "https://example.test", apiKey: "k")
        try await client.postEvents([Date()], workType: .work, aiTools: [nil], serverBaseURL: "https://example.test", apiKey: "k")

        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[0]) as? [String: Any])
        XCTAssertEqual(body["workType"] as? String, "leisure")
        XCTAssertEqual(supportReports, [true, false], "a pre-v1.30 server omits acceptsWorkType")
    }

    func test_postEvents_omitsAiToolsWhenNoEventHasOne_andDoesNotReportSupport() async throws {
        StubURLProtocol.responses = [(201, #"{"trackingMode":"auto","acceptsAiTools":true}"#)]
        var supportReports: [Bool] = []
        client.onAiToolsSupportReported = { supportReports.append($0) }

        try await client.postEvents([Date(), Date()], workType: nil, aiTools: [nil, nil], serverBaseURL: "https://example.test", apiKey: "k")

        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[0]) as? [String: Any])
        XCTAssertNil(body["aiTools"])
        XCTAssertEqual(supportReports, [])
    }

    func test_postEvents_sendsOneAiToolPerTimestamp_withNullForNone_andReportsSupport() async throws {
        StubURLProtocol.responses = [
            (201, #"{"trackingMode":"auto","acceptsWorkType":true,"acceptsAiTools":true}"#),
            (201, #"{"trackingMode":"auto"}"#),
        ]
        var supportReports: [Bool] = []
        client.onAiToolsSupportReported = { supportReports.append($0) }

        let dates = [Date(), Date(), Date()]
        try await client.postEvents(dates, workType: nil, aiTools: [nil, "Claude Code", "ChatGPT"], serverBaseURL: "https://example.test", apiKey: "k")
        try await client.postEvents([Date()], workType: nil, aiTools: ["Claude"], serverBaseURL: "https://example.test", apiKey: "k")

        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[0]) as? [String: Any])
        let tools = try XCTUnwrap(body["aiTools"] as? [Any])
        XCTAssertEqual(tools.count, 3)
        XCTAssertTrue(tools[0] is NSNull)
        XCTAssertEqual(tools[1] as? String, "Claude Code")
        XCTAssertEqual(tools[2] as? String, "ChatGPT")
        XCTAssertEqual(supportReports, [true, false], "a pre-v1.35 server omits acceptsAiTools")
    }

    func test_postEvents_sendsTheProjectChoice_andReportsSupportAndTheDefault() async throws {
        let p1 = "11111111-1111-4111-8111-111111111111"
        StubURLProtocol.responses = [
            (201, #"{"trackingMode":"auto","acceptsProject":true,"defaultProjectId":"AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"}"#),
            (201, #"{"trackingMode":"auto","acceptsProject":true,"defaultProjectId":null}"#),
            (201, #"{"trackingMode":"auto"}"#),
            (201, #"{"trackingMode":"auto","acceptsProject":true,"defaultProjectId":null}"#),
        ]
        var supportReports: [Bool] = []
        var defaults: [String?] = []
        client.onProjectSupportReported = { supportReports.append($0) }
        client.onDefaultProjectReported = { defaults.append($0) }

        try await client.postEvents([Date()], workType: .work, aiTools: [nil], project: .project(p1), serverBaseURL: "https://example.test", apiKey: "k")
        try await client.postEvents([Date()], workType: .work, aiTools: [nil], project: .none, serverBaseURL: "https://example.test", apiKey: "k")
        try await client.postEvents([Date()], workType: .work, aiTools: [nil], project: .none, serverBaseURL: "https://example.test", apiKey: "k")
        try await client.postEvents([Date()], workType: .work, aiTools: [nil], serverBaseURL: "https://example.test", apiKey: "k")

        let first = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[0]) as? [String: Any])
        XCTAssertEqual(first["project"] as? [String: String], ["mode": "project", "id": p1])
        let second = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[1]) as? [String: Any])
        XCTAssertEqual(second["project"] as? [String: String], ["mode": "none"])
        let last = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.bodies[3]) as? [String: Any])
        XCTAssertNil(last["project"], "following the default is omitted")
        XCTAssertEqual(supportReports, [true, true, false], "a pre-v1.50 server omits acceptsProject")
        XCTAssertEqual(defaults, ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", nil, nil], "only servers that know projects report a default")
    }

    func test_getProjects_readsTheListWithTheDeviceKey() async throws {
        StubURLProtocol.responses = [(200, ##"{"projects":[{"id":"11111111-1111-4111-8111-111111111111","name":"Acme","color":"#2bb3a3"}],"defaultProjectId":"11111111-1111-4111-8111-111111111111"}"##)]

        let list = try await client.getProjects(serverBaseURL: "https://example.test", apiKey: "secret")

        XCTAssertEqual(list.projects.map(\.name), ["Acme"])
        XCTAssertEqual(list.defaultProject?.name, "Acme")
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "https://example.test/api/tracker/projects")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
    }

    func test_getAIConfig_readsTheListWithTheDeviceKey() async throws {
        StubURLProtocol.responses = [(200, """
        {"enabled":true,"apps":[{"name":"Cursor AI","bundleIds":["com.todesktop.230313mzl4w4u92"]}],\
        "claudeCode":{"enabled":false,"freshnessSeconds":300,"hostBundleIds":["com.apple.Terminal"]}}
        """)]

        let config = try await client.getAIConfig(serverBaseURL: "https://example.test", apiKey: "secret")

        XCTAssertEqual(config.apps, [AIAppConfig(name: "Cursor AI", bundleIds: ["com.todesktop.230313mzl4w4u92"])])
        XCTAssertFalse(config.claudeCode.enabled)
        XCTAssertEqual(config.claudeCode.freshnessSeconds, 300)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "https://example.test/api/tracker/ai-config")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
    }

    func test_getAIConfig_rejectsAnUnreadableAnswer() async {
        StubURLProtocol.responses = [(200, #"{"enabled":"yes"}"#)]
        do {
            _ = try await client.getAIConfig(serverBaseURL: "https://example.test", apiKey: "k")
            XCTFail("expected a failure")
        } catch {
            guard case APIClientError.requestFailed = error else { return XCTFail("unexpected \(error)") }
        }
    }

    func test_getTrackingMode_readsTheModeWithTheDeviceKey() async throws {
        StubURLProtocol.responses = [(200, #"{"trackingMode":"alwaysWork","effectiveFrom":"2026-10-01T10:00:00.000Z"}"#)]

        let mode = try await client.getTrackingMode(serverBaseURL: "https://example.test", apiKey: "secret")

        XCTAssertEqual(mode, .alwaysWork)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, "https://example.test/api/tracker/mode")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
    }

    func test_getTrackingMode_mapsUnauthorized() async {
        StubURLProtocol.responses = [(401, "")]
        do {
            _ = try await client.getTrackingMode(serverBaseURL: "https://example.test", apiKey: "k")
            XCTFail("expected unauthorized")
        } catch {
            guard case APIClientError.unauthorized = error else { return XCTFail("unexpected \(error)") }
        }
    }
}
