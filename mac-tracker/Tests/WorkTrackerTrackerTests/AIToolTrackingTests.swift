import XCTest
@testable import WorkTrackerTracker

final class AIToolDetectorTests: XCTestCase {
    private let config = AITrackingConfig.defaults
    private let claude = "com.anthropic.claudefordesktop"
    private let terminal = "com.apple.Terminal"

    private func detect(_ bundleId: String?, heartbeatAge: TimeInterval? = nil, config override: AITrackingConfig? = nil) -> String? {
        AIToolDetector.detect(frontmostBundleId: bundleId, heartbeatAge: heartbeatAge, config: override ?? config)
    }

    func test_aListedApp_inFront_isThatTool() {
        XCTAssertEqual(detect("ai.perplexity.macv3"), "Perplexity")
        XCTAssertEqual(detect("com.openai.codex"), "ChatGPT", "any of an app's bundle ids matches")
    }

    func test_anyOtherApp_isNoTool() {
        XCTAssertNil(detect("com.apple.Safari"))
        XCTAssertNil(detect(nil))
    }

    func test_bundleIdsMatchCaseInsensitively() {
        XCTAssertEqual(detect("AI.Perplexity.MacV3"), "Perplexity")
    }

    func test_aHostApp_withAFreshHeartbeat_isClaudeCode() {
        XCTAssertEqual(detect(terminal, heartbeatAge: 5), "Claude Code")
        XCTAssertEqual(detect("com.microsoft.VSCode", heartbeatAge: 599), "Claude Code")
    }

    func test_aHostApp_withoutAFreshHeartbeat_isNoTool() {
        XCTAssertNil(detect(terminal, heartbeatAge: nil), "the hook never pinged")
        XCTAssertNil(detect(terminal, heartbeatAge: 601), "the last ping is older than the freshness window")
    }

    func test_theFreshnessWindowIsInclusive_andAFutureHeartbeatCountsAsFresh() {
        XCTAssertEqual(detect(terminal, heartbeatAge: 600), "Claude Code")
        XCTAssertEqual(detect(terminal, heartbeatAge: -30), "Claude Code", "clock skew")
    }

    func test_aFreshHeartbeat_doesNotCountWhenAnotherAppIsInFront() {
        XCTAssertNil(detect("com.apple.Safari", heartbeatAge: 1))
    }

    func test_claudeCodeWinsOverTheAppList_forTheClaudeDesktopApp() {
        XCTAssertEqual(detect(claude, heartbeatAge: 30), "Claude Code", "the Code tab")
        XCTAssertEqual(detect(claude, heartbeatAge: nil), "Claude", "plain chat")
        XCTAssertEqual(detect(claude, heartbeatAge: 3600), "Claude", "a stale heartbeat is chat again")
    }

    func test_claudeCodeSwitchedOff_fallsBackToTheAppList() {
        var off = config
        off.claudeCode.enabled = false
        XCTAssertNil(detect(terminal, heartbeatAge: 1, config: off))
        XCTAssertEqual(detect(claude, heartbeatAge: 1, config: off), "Claude")
    }

    func test_trackingSwitchedOff_isNeverATool() {
        var off = config
        off.enabled = false
        XCTAssertNil(detect(claude, heartbeatAge: 1, config: off))
        XCTAssertNil(detect("ai.perplexity.macv3", config: off))
    }

    func test_theFirstMatchingAppWins_whenTwoShareABundleId() {
        var custom = config
        custom.apps = [
            AIAppConfig(name: "First", bundleIds: ["com.example.app"]),
            AIAppConfig(name: "Second", bundleIds: ["com.example.app"]),
        ]
        XCTAssertEqual(detect("com.example.app", config: custom), "First")
    }
}

final class AIConfigStoreTests: XCTestCase {
    private var tempURL: URL!

    override func setUp() {
        super.setUp()
        tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathComponent("ai-config.json")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: tempURL.deletingLastPathComponent())
        super.tearDown()
    }

    func test_load_withNothingSaved_isTheDefaults() {
        XCTAssertEqual(AIConfigStore.load(from: tempURL), .defaults)
    }

    func test_save_thenLoad_roundTrips() throws {
        var config = AITrackingConfig.defaults
        config.apps.append(AIAppConfig(name: "Cursor AI", bundleIds: ["com.todesktop.230313mzl4w4u92"]))
        config.claudeCode.freshnessSeconds = 120

        try AIConfigStore.save(config, to: tempURL)

        XCTAssertEqual(AIConfigStore.load(from: tempURL), config)
    }

    func test_load_anUnreadableFile_isTheDefaults() throws {
        try FileManager.default.createDirectory(at: tempURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(#"{"enabled":"maybe"}"#.utf8).write(to: tempURL)

        XCTAssertEqual(AIConfigStore.load(from: tempURL), .defaults)
    }

    func test_aBrokenAiConfigFile_neverTouchesTheTrackerConfig() throws {
        // They are separate files on purpose: the API key must survive.
        let configURL = tempURL.deletingLastPathComponent().appendingPathComponent("config.json")
        let saved = TrackerConfig(serverBaseURL: "https://x.example", apiKey: "wtk_live_x", pollIntervalSeconds: 30)
        try ConfigStore.save(saved, to: configURL)
        try Data("not json".utf8).write(to: tempURL)

        XCTAssertEqual(AIConfigStore.load(from: tempURL), .defaults)
        XCTAssertEqual(ConfigStore.load(from: configURL), saved)
    }

    func test_theDefaults_matchTheServersDefaults() throws {
        // `DEFAULT_AI_TRACKING_CONFIG` in src/server/aiTrackingConfig.ts is the
        // other half of this: a drift between the two would make a fresh
        // tracker behave differently from a server that has never been edited.
        let serverSource = try String(
            contentsOf: URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().appendingPathComponent("src/server/aiTrackingConfig.ts"),
            encoding: .utf8
        )
        let defaults = AITrackingConfig.defaults
        let bundleIds = defaults.apps.flatMap(\.bundleIds) + defaults.claudeCode.hostBundleIds
        for id in bundleIds {
            XCTAssertTrue(serverSource.contains("\"\(id)\""), "\(id) is missing from the server's defaults")
        }
        for app in defaults.apps {
            XCTAssertTrue(serverSource.contains("name: \"\(app.name)\""), "\(app.name) is missing from the server's defaults")
        }
        XCTAssertTrue(serverSource.contains("freshnessSeconds: \(defaults.claudeCode.freshnessSeconds)"))
    }
}

private struct FakeFrontmostApp: FrontmostAppSource {
    var bundleId: String?
    func frontmostBundleIdentifier() -> String? { bundleId }
}

private final class FakeHeartbeat: ClaudeCodeHeartbeatSource {
    var age: TimeInterval?
    private(set) var reads = 0
    init(age: TimeInterval?) { self.age = age }
    func heartbeatAge(now: Date) -> TimeInterval? {
        reads += 1
        return age
    }
}

final class AIToolTrackerTests: XCTestCase {
    func test_combinesTheFrontmostAppAndTheHeartbeat() {
        let heartbeat = FakeHeartbeat(age: 10)
        let tracker = AIToolTracker(
            config: .defaults, frontmostApp: FakeFrontmostApp(bundleId: "com.apple.Terminal"), heartbeat: heartbeat
        )
        XCTAssertEqual(tracker.currentTool(), "Claude Code")

        heartbeat.age = nil
        XCTAssertNil(tracker.currentTool())
    }

    func test_usesTheListItIsGiven() {
        let tracker = AIToolTracker(
            config: .defaults, frontmostApp: FakeFrontmostApp(bundleId: "com.example.newai"), heartbeat: FakeHeartbeat(age: nil)
        )
        XCTAssertNil(tracker.currentTool())

        tracker.config.apps.append(AIAppConfig(name: "New AI", bundleIds: ["com.example.newai"]))
        XCTAssertEqual(tracker.currentTool(), "New AI")
    }

    func test_doesntReadTheHeartbeat_whenItIsNotNeeded() {
        let heartbeat = FakeHeartbeat(age: 1)
        var config = AITrackingConfig.defaults
        config.claudeCode.enabled = false
        let tracker = AIToolTracker(config: config, frontmostApp: FakeFrontmostApp(bundleId: "com.apple.Terminal"), heartbeat: heartbeat)
        XCTAssertNil(tracker.currentTool())

        config.enabled = false
        config.claudeCode.enabled = true
        tracker.config = config
        XCTAssertNil(tracker.currentTool())
        XCTAssertEqual(heartbeat.reads, 0)
    }

    func test_theFileHeartbeat_isTheFilesAge_andNilWithoutOne() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("claude-code-heartbeat")
        let source = FileHeartbeatSource(url: file)
        let now = Date()

        XCTAssertNil(source.heartbeatAge(now: now))

        try Data().write(to: file)
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-90)], ofItemAtPath: file.path)
        let age = try XCTUnwrap(source.heartbeatAge(now: now))
        XCTAssertEqual(age, 90, accuracy: 1)
    }
}
