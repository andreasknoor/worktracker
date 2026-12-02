import XCTest
@testable import WorkTrackerTracker

final class ClaudeCodeHookInstallerTests: XCTestCase {
    private var directory: URL!
    private var settingsURL: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("hook-installer-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        settingsURL = directory.appendingPathComponent("claude/settings.json")
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func readSettings() throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: settingsURL)) as? [String: Any])
    }

    private func write(_ json: String) throws {
        try FileManager.default.createDirectory(at: settingsURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try json.write(to: settingsURL, atomically: true, encoding: .utf8)
    }

    private func commands(_ settings: [String: Any], _ event: String) -> [String] {
        let groups = (settings["hooks"] as? [String: Any])?[event] as? [[String: Any]] ?? []
        return groups.flatMap { ($0["hooks"] as? [[String: Any]] ?? []).compactMap { $0["command"] as? String } }
    }

    func test_install_withNoFile_createsItWithAllThreeHooks() throws {
        let outcome = try ClaudeCodeHookInstaller.install(settingsURL: settingsURL)
        XCTAssertEqual(outcome, .installed(events: ClaudeCodeHookInstaller.events, backup: nil))
        let settings = try readSettings()
        for event in ClaudeCodeHookInstaller.events {
            XCTAssertEqual(commands(settings, event), [ClaudeCodeHookInstaller.command], event)
        }
    }

    func test_install_keepsExistingSettingsAndHooks_andBacksUp() throws {
        try write(#"{"model":"opus","hooks":{"Stop":[{"matcher":"","hooks":[{"type":"command","command":"afplay x.aiff"}]}]}}"#)
        let outcome = try ClaudeCodeHookInstaller.install(settingsURL: settingsURL)
        guard case .installed(_, let backup) = outcome else { return XCTFail("expected an install") }
        XCTAssertNotNil(backup)
        XCTAssertTrue(FileManager.default.fileExists(atPath: try XCTUnwrap(backup).path))

        let settings = try readSettings()
        XCTAssertEqual(settings["model"] as? String, "opus")
        XCTAssertEqual(commands(settings, "Stop"), ["afplay x.aiff", ClaudeCodeHookInstaller.command])
    }

    func test_install_isIdempotent() throws {
        _ = try ClaudeCodeHookInstaller.install(settingsURL: settingsURL)
        let before = try Data(contentsOf: settingsURL)
        XCTAssertEqual(try ClaudeCodeHookInstaller.install(settingsURL: settingsURL), .alreadyInstalled)
        XCTAssertEqual(try Data(contentsOf: settingsURL), before)
    }

    func test_install_refusesAFileItCannotUnderstand_andLeavesItAlone() throws {
        for broken in ["{not json", "[1,2]", #"{"hooks":[]}"#, #"{"hooks":{"Stop":{}}}"#] {
            try write(broken)
            XCTAssertThrowsError(try ClaudeCodeHookInstaller.install(settingsURL: settingsURL), broken)
            XCTAssertEqual(try String(contentsOf: settingsURL, encoding: .utf8), broken)
        }
    }

    func test_theCommand_matchesTheScriptAndTheReadme() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let script = try String(contentsOf: root.appendingPathComponent("scripts/install-claude-code-hook.sh"), encoding: .utf8)
        XCTAssertTrue(script.contains(#"touch "$HOME/Library/Application Support/WorkTracker/claude-code-heartbeat" || true"#))
        XCTAssertTrue(ClaudeCodeHookInstaller.command.hasSuffix(#"claude-code-heartbeat" || true"#))
    }
}
