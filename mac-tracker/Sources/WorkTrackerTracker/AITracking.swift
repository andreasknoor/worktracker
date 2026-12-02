import AppKit

// AI tool tracking (docs/PLAN_AI_TOOL_TRACKING.md): on every captured event
// the tracker stamps which AI tool the user was working in, if any.
//
// Privacy boundary: the frontmost app's bundle identifier is read locally on
// each activity tick and matched against the list the server serves
// (`GET /api/tracker/ai-config`, maintained in the dashboard). Only the
// *name of a matched tool* is ever sent; the bundle id of any other app never
// leaves this Mac, and no window titles or URLs are read.

/// An app that counts as an AI tool, e.g. the ChatGPT desktop app.
struct AIAppConfig: Codable, Equatable {
    /// Label stamped on events and shown in the dashboard.
    var name: String
    /// macOS bundle identifiers of the app (several, if it shipped under more than one).
    var bundleIds: [String]
}

/// How Claude Code time is recognized: it runs inside other apps (terminals,
/// editors), so the frontmost app alone can't tell. It counts when a hook
/// has pinged recently *and* one of the host apps is in front.
struct ClaudeCodeConfig: Codable, Equatable {
    var enabled: Bool
    /// How recent the hook heartbeat must be.
    var freshnessSeconds: Int
    var hostBundleIds: [String]
}

/// The list served by the server. Mirrors `AiTrackingConfig` in
/// `src/server/aiTrackingConfig.ts`, including the defaults, which apply
/// until the server has been reached once.
struct AITrackingConfig: Codable, Equatable {
    var enabled: Bool
    var apps: [AIAppConfig]
    var claudeCode: ClaudeCodeConfig

    /// The label stamped for Claude Code time.
    static let claudeCodeToolName = "Claude Code"

    static let defaults = AITrackingConfig(
        enabled: true,
        apps: [
            AIAppConfig(name: "Claude", bundleIds: ["com.anthropic.claudefordesktop"]),
            AIAppConfig(name: "ChatGPT", bundleIds: ["com.openai.chat", "com.openai.codex"]),
            AIAppConfig(name: "Perplexity", bundleIds: ["ai.perplexity.macv3", "ai.perplexity.mac"]),
        ],
        claudeCode: ClaudeCodeConfig(
            enabled: true,
            freshnessSeconds: 600,
            hostBundleIds: [
                "com.apple.Terminal",
                "com.googlecode.iterm2",
                "com.mitchellh.ghostty",
                "com.microsoft.VSCode",
                "com.todesktop.230313mzl4w4u92",
                "com.anthropic.claudefordesktop",
            ]
        )
    )
}

/// The cached copy of the server's list, in its own file next to
/// `config.json` so that a problem with it can never cost the API key.
/// A missing or unreadable file means the defaults.
enum AIConfigStore {
    static func defaultFileURL() -> URL {
        ConfigStore.defaultConfigFileURL().deletingLastPathComponent().appendingPathComponent("ai-config.json")
    }

    static func load(from url: URL) -> AITrackingConfig {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(AITrackingConfig.self, from: data) else { return .defaults }
        return decoded
    }

    static func save(_ config: AITrackingConfig, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(config).write(to: url, options: .atomic)
    }
}

/// The pure decision: which AI tool, if any, is the user working in?
///
/// - Claude Code wins over the app list: with the hook fresh and a host app
///   in front, time counts as Claude Code even if the host is also a listed
///   app (the Claude desktop app's Code tab versus its chat).
/// - Otherwise a listed app in front counts as that app.
/// - Anything else, or tracking switched off, is no tool (`nil`).
///
/// Bundle ids compare case-insensitively. `heartbeatAge` is how long ago the
/// hook last pinged, nil if it never did; a heartbeat dated in the future
/// (clock skew) counts as fresh.
enum AIToolDetector {
    static func detect(frontmostBundleId: String?, heartbeatAge: TimeInterval?, config: AITrackingConfig) -> String? {
        guard config.enabled, let frontmost = frontmostBundleId?.lowercased() else { return nil }

        let claudeCode = config.claudeCode
        if claudeCode.enabled,
           let age = heartbeatAge, age <= TimeInterval(claudeCode.freshnessSeconds),
           claudeCode.hostBundleIds.contains(where: { $0.lowercased() == frontmost }) {
            return AITrackingConfig.claudeCodeToolName
        }

        return config.apps.first { app in app.bundleIds.contains { $0.lowercased() == frontmost } }?.name
    }
}

/// Which app is in front. Abstracted so the tracker can be tested without AppKit state.
protocol FrontmostAppSource {
    func frontmostBundleIdentifier() -> String?
}

struct WorkspaceFrontmostAppSource: FrontmostAppSource {
    func frontmostBundleIdentifier() -> String? {
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier
    }
}

/// When the Claude Code hook last pinged. Abstracted for tests.
protocol ClaudeCodeHeartbeatSource {
    /// Seconds since the last ping, nil if there never was one.
    func heartbeatAge(now: Date) -> TimeInterval?
}

/// The hook just touches a file (`~/Library/Application Support/WorkTracker/claude-code-heartbeat`);
/// its modification time is the heartbeat. No API key or network is involved.
struct FileHeartbeatSource: ClaudeCodeHeartbeatSource {
    let url: URL

    static func defaultFileURL() -> URL {
        ConfigStore.defaultConfigFileURL().deletingLastPathComponent()
            .appendingPathComponent(TrackerConstants.claudeCodeHeartbeatFileName)
    }

    func heartbeatAge(now: Date) -> TimeInterval? {
        guard let modified = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date else {
            return nil
        }
        return now.timeIntervalSince(modified)
    }
}

/// Combines the two sources with the current list. Used from the main thread only.
final class AIToolTracker {
    var config: AITrackingConfig
    private let frontmostApp: FrontmostAppSource
    private let heartbeat: ClaudeCodeHeartbeatSource

    init(
        config: AITrackingConfig,
        frontmostApp: FrontmostAppSource = WorkspaceFrontmostAppSource(),
        heartbeat: ClaudeCodeHeartbeatSource = FileHeartbeatSource(url: FileHeartbeatSource.defaultFileURL())
    ) {
        self.config = config
        self.frontmostApp = frontmostApp
        self.heartbeat = heartbeat
    }

    /// The AI tool in use right now, or nil. Skips both lookups when tracking is off.
    func currentTool(now: Date = Date()) -> String? {
        guard config.enabled else { return nil }
        return AIToolDetector.detect(
            frontmostBundleId: frontmostApp.frontmostBundleIdentifier(),
            heartbeatAge: config.claudeCode.enabled ? heartbeat.heartbeatAge(now: now) : nil,
            config: config
        )
    }
}
