import Foundation

/// Small tracker-wide tuning constants, named here instead of left as
/// unexplained magic numbers where they're used (AppDelegate.swift,
/// SettingsWindowController.swift).
enum TrackerConstants {
    /// Flushes never happen more often than this, no matter how short the
    /// configured poll interval is — the dashboard's live view only polls
    /// `/api/stats/live` every 15s, so flushing faster than that buys nothing.
    static let minFlushIntervalSeconds: TimeInterval = 15

    /// The shortest poll interval a user can configure. Polling much faster
    /// than this doesn't meaningfully improve activity resolution, just add
    /// CPU/battery overhead.
    static let minPollIntervalSeconds: Int = 5

    /// The longest poll interval a user can configure (matches the Windows
    /// tracker's settings dialog).
    static let maxPollIntervalSeconds: Int = 3600

    /// How often the AI tool list is re-fetched from the server (it is also
    /// fetched at launch and whenever the configuration changes). Offline,
    /// the last copy stays in use.
    static let aiConfigRefreshIntervalSeconds: TimeInterval = 3600

    /// The file the Claude Code hook touches, in the same folder as `config.json`.
    static let claudeCodeHeartbeatFileName = "claude-code-heartbeat"

    /// A detected call stops counting after this long without any input.
    static let maxCallWithoutInputSeconds: TimeInterval = 4 * 3600

    /// Durations offered for an in-person meeting in the menu.
    static let manualMeetingMinutes = [30, 60, 90, 120]

    /// Per-request network timeout. Shorter than a flush interval times a
    /// few, so a hung connection can't stall syncing for long.
    static let requestTimeoutSeconds: TimeInterval = 30
}
