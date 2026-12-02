import Foundation

/// Adds the Claude Code heartbeat hooks to `~/.claude/settings.json` from
/// inside the app ("Install Claude Code hook…"). The same change
/// `scripts/install-claude-code-hook.sh` makes, with the same command, so
/// either one recognizes the other's work; existing settings and hooks are
/// kept, a changed file is backed up first, and a file it can't make sense of
/// is left untouched.
enum ClaudeCodeHookInstaller {
    static let events = ["UserPromptSubmit", "PreToolUse", "Stop"]

    /// Kept in sync with the install script, README.md and test/scripts/claudeCodeHook.test.ts.
    static let command =
        "mkdir -p \"$HOME/Library/Application Support/WorkTracker\" && touch \"$HOME/Library/Application Support/WorkTracker/claude-code-heartbeat\" || true"

    enum Outcome: Equatable {
        case installed(events: [String], backup: URL?)
        case alreadyInstalled
    }

    enum InstallError: Error, Equatable, LocalizedError {
        case unreadable(String)
        var errorDescription: String? {
            switch self {
            case .unreadable(let why): return why + " Nothing was changed."
            }
        }
    }

    static func defaultSettingsURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claude/settings.json")
    }

    static func install(settingsURL: URL = defaultSettingsURL(), now: Date = Date()) throws -> Outcome {
        let fileManager = FileManager.default
        var settings: [String: Any] = [:]
        let exists = fileManager.fileExists(atPath: settingsURL.path)
        if exists {
            guard let data = try? Data(contentsOf: settingsURL) else {
                throw InstallError.unreadable("\(settingsURL.path) could not be read.")
            }
            if !data.isEmpty {
                guard let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    throw InstallError.unreadable("\(settingsURL.path) is not a valid JSON object; fix it first.")
                }
                settings = parsed
            }
        }

        var hooks: [String: Any] = [:]
        if let existing = settings["hooks"] {
            guard let object = existing as? [String: Any] else {
                throw InstallError.unreadable("\"hooks\" in \(settingsURL.path) is not an object.")
            }
            hooks = object
        }

        var added: [String] = []
        for event in events {
            var groups: [Any] = []
            if let existing = hooks[event] {
                guard let list = existing as? [Any] else {
                    throw InstallError.unreadable("\"hooks.\(event)\" in \(settingsURL.path) is not a list.")
                }
                groups = list
            }
            let present = groups.contains { group in
                guard let group = group as? [String: Any], let inner = group["hooks"] as? [Any] else { return false }
                return inner.contains { ($0 as? [String: Any])?["command"] as? String == command }
            }
            if present { continue }
            groups.append(["matcher": "", "hooks": [["type": "command", "command": command]]])
            hooks[event] = groups
            added.append(event)
        }
        if added.isEmpty { return .alreadyInstalled }
        settings["hooks"] = hooks

        var backup: URL?
        if exists {
            let stamp = DateFormatter()
            stamp.dateFormat = "yyyyMMdd-HHmmss"
            let target = URL(fileURLWithPath: settingsURL.path + ".bak-" + stamp.string(from: now))
            try fileManager.copyItem(at: settingsURL, to: target)
            backup = target
        }
        try fileManager.createDirectory(at: settingsURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONSerialization.data(
            withJSONObject: settings, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        )
        try (data + Data("\n".utf8)).write(to: settingsURL, options: .atomic)
        return .installed(events: added, backup: backup)
    }
}
