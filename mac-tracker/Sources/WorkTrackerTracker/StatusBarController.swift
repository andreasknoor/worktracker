import AppKit

/// Owns the menu-bar icon and its dropdown: a live status line, a pending
/// (not-yet-synced) event count, the work/leisure tracking-mode choice, a
/// settings dialog, and Quit. All actual tracking logic lives in
/// `IdleMonitor` / `ActivityQueue` / `TrackingModeController`; this is just
/// the UI shell around them.
final class StatusBarController {
    private let statusItem: NSStatusItem
    private let statusMenuItem: NSMenuItem
    private let pendingMenuItem: NSMenuItem
    private let lastSyncMenuItem: NSMenuItem
    private let errorMenuItem: NSMenuItem
    private let trackingModeMenuItem: NSMenuItem
    private let trackingModeErrorMenuItem: NSMenuItem
    private let aiToolMenuItem: NSMenuItem
    private let aiToolErrorMenuItem: NSMenuItem
    private let trackingModeMenu = NSMenu()
    private let projectNoticeMenuItem: NSMenuItem
    private let menuOpenObserver = MenuOpenObserver()
    private let openDashboardItem = NSMenuItem(title: "Open Dashboard", action: nil, keyEquivalent: "d")
    private let meetingMenuItem = NSMenuItem(title: "Meeting", action: nil, keyEquivalent: "")
    private let endMeetingItem = NSMenuItem(title: "End meeting now", action: nil, keyEquivalent: "")
    private let detectCallsItem = NSMenuItem(title: "Count Teams/browser calls automatically", action: nil, keyEquivalent: "")
    var onManualMeetingStarted: ((Int) -> Void)?
    var onManualMeetingEnded: (() -> Void)?
    var onDetectCallsToggled: (() -> Void)?
    var onSettingsSaved: ((TrackerConfig) -> Void)?
    var onTrackingSelected: ((TrackingSelection) -> Void)?
    /// Called each time the menu opens (to refresh a stale project list).
    var onMenuWillOpen: (() -> Void)? {
        get { menuOpenObserver.onOpen }
        set { menuOpenObserver.onOpen = newValue }
    }
    var onMarkFrontmostAppAsAITool: (() -> Void)?
    var onInstallClaudeCodeHook: (() -> Void)?

    private var currentConfig: TrackerConfig
    private var settingsWindowController: SettingsWindowController?

    /// Sticky across `update()` calls that don't pass a fresh value (e.g.
    /// the settings-saved callback below, which has no queue reference of
    /// its own) — otherwise the line would flicker back to "Never" any time
    /// something else about the status changes.
    private var lastKnownSyncAt: Date?

    private static let lastSyncFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .medium
        return formatter
    }()

    init(initialConfig: TrackerConfig) {
        self.currentConfig = initialConfig
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        pendingMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        lastSyncMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        errorMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        errorMenuItem.isHidden = true
        trackingModeMenuItem = NSMenuItem(title: "Tracking mode", action: nil, keyEquivalent: "")
        trackingModeErrorMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        trackingModeErrorMenuItem.isHidden = true
        projectNoticeMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        projectNoticeMenuItem.isHidden = true
        aiToolMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        aiToolErrorMenuItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        aiToolErrorMenuItem.isHidden = true

        statusItem.button?.image = NSImage(
            systemSymbolName: "stopwatch", accessibilityDescription: "WorkTracker"
        )

        let menu = NSMenu()
        menu.addItem(statusMenuItem)
        menu.addItem(pendingMenuItem)
        menu.addItem(lastSyncMenuItem)
        menu.addItem(errorMenuItem)
        menu.addItem(.separator())

        // The disabled hint stays disabled; AppKit would enable it otherwise.
        trackingModeMenu.autoenablesItems = false
        trackingModeMenuItem.submenu = trackingModeMenu
        menu.addItem(trackingModeMenuItem)
        menu.addItem(trackingModeErrorMenuItem)
        menu.addItem(projectNoticeMenuItem)

        let meetingMenu = NSMenu()
        meetingMenu.autoenablesItems = false
        for minutes in TrackerConstants.manualMeetingMinutes {
            let item = NSMenuItem(title: "In a meeting for \(minutes) minutes", action: #selector(startMeeting(_:)), keyEquivalent: "")
            item.target = self
            item.tag = minutes
            meetingMenu.addItem(item)
        }
        endMeetingItem.target = self
        endMeetingItem.action = #selector(endMeeting)
        meetingMenu.addItem(endMeetingItem)
        meetingMenu.addItem(.separator())
        detectCallsItem.target = self
        detectCallsItem.action = #selector(toggleDetectCalls)
        meetingMenu.addItem(detectCallsItem)
        meetingMenuItem.submenu = meetingMenu
        menu.addItem(meetingMenuItem)

        menu.addItem(aiToolMenuItem)
        menu.addItem(aiToolErrorMenuItem)

        let aiMenuItem = NSMenuItem(title: "AI tools", action: nil, keyEquivalent: "")
        let aiMenu = NSMenu()
        let markItem = NSMenuItem(
            title: "Mark frontmost app as AI tool…", action: #selector(markFrontmostApp), keyEquivalent: ""
        )
        markItem.target = self
        aiMenu.addItem(markItem)
        let hookItem = NSMenuItem(title: "Install Claude Code hook…", action: #selector(installHook), keyEquivalent: "")
        hookItem.target = self
        aiMenu.addItem(hookItem)
        aiMenuItem.submenu = aiMenu
        menu.addItem(aiMenuItem)
        menu.addItem(.separator())

        openDashboardItem.target = self
        openDashboardItem.action = #selector(openDashboard)
        menu.addItem(openDashboardItem)

        let settingsItem = NSMenuItem(title: "Settings…", action: #selector(openSettings), keyEquivalent: ",")
        settingsItem.target = self
        menu.addItem(settingsItem)

        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit WorkTracker", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))

        menu.delegate = menuOpenObserver
        statusItem.menu = menu
        statusItem.button?.imagePosition = .imageLeft

        update(isActive: false, pendingCount: 0)
        updateTracking(
            entries: ProjectTracking.menuEntries(
                workType: initialConfig.workTypeSetting, choice: initialConfig.projectChoice, list: .empty, serverMode: nil
            ),
            summary: "Tracking mode", menuBarLabel: nil, warning: nil, notice: nil
        )
        updateAITool(nil, enabled: false, serverIgnoresAiTools: false)
        updateMeeting(manualEnd: nil, callActive: false, detectCalls: initialConfig.detectCalls)
    }

    /// `manualEnd` is when the meeting announced in the menu ends, if there is one.
    func updateMeeting(manualEnd: Date?, callActive: Bool, detectCalls: Bool) {
        if let manualEnd {
            let time = DateFormatter.localizedString(from: manualEnd, dateStyle: .none, timeStyle: .short)
            meetingMenuItem.title = "Meeting: until \(time)"
        } else {
            meetingMenuItem.title = callActive ? "Meeting: call detected" : "Meeting: none"
        }
        endMeetingItem.isEnabled = manualEnd != nil
        detectCallsItem.state = detectCalls ? .on : .off
    }

    /// The AI tool stamped on the most recent event ("none" while the user
    /// wasn't in one). Hidden while AI tracking is switched off on the server.
    /// `serverIgnoresAiTools` warns that a pre-v1.35 server dropped the tools.
    func updateAITool(_ tool: String?, enabled: Bool, serverIgnoresAiTools: Bool) {
        aiToolMenuItem.title = "AI tool: \(tool ?? "none")"
        aiToolMenuItem.isHidden = !enabled
        aiToolErrorMenuItem.title = "⚠︎ Server ignores AI tools (update the server)"
        aiToolErrorMenuItem.isHidden = !serverIgnoresAiTools
    }

    /// Rebuilds the tracking submenu (projects, No project, Leisure, As
    /// defined on server; see `ProjectTracking.menuEntries`). More than
    /// `ProjectTracking.maxInlineProjects` projects move into a nested
    /// "Project" submenu. `menuBarLabel` sits next to the icon; `warning`
    /// (an outdated server) and `notice` (a pinned project that's gone) are
    /// one-line hints below the submenu.
    func updateTracking(entries: [TrackingMenuEntry], summary: String, menuBarLabel: String?, warning: String?, notice: String?) {
        trackingModeMenuItem.title = summary
        trackingModeMenu.removeAllItems()

        let projectEntries = entries.filter(\.isProjectEntry)
        if projectEntries.count - 1 > ProjectTracking.maxInlineProjects {
            let checked = projectEntries.first(where: \.isChecked)
            let projectItem = NSMenuItem(title: "Project" + (checked.map { ": \($0.title)" } ?? ""), action: nil, keyEquivalent: "")
            projectItem.state = checked == nil ? .off : .on
            let projectMenu = NSMenu()
            projectMenu.autoenablesItems = false
            projectEntries.forEach { projectMenu.addItem(trackingItem(for: $0)) }
            projectItem.submenu = projectMenu
            trackingModeMenu.addItem(projectItem)
        } else {
            projectEntries.forEach { trackingModeMenu.addItem(trackingItem(for: $0)) }
        }
        trackingModeMenu.addItem(.separator())
        entries.filter { !$0.isProjectEntry }.forEach { trackingModeMenu.addItem(trackingItem(for: $0)) }
        trackingModeMenu.addItem(.separator())
        let hint = NSMenuItem(title: "Applies from now on", action: nil, keyEquivalent: "")
        hint.isEnabled = false
        trackingModeMenu.addItem(hint)

        statusItem.button?.title = menuBarLabel.map { " \($0)" } ?? ""
        trackingModeErrorMenuItem.title = warning.map { "⚠︎ \($0)" } ?? ""
        trackingModeErrorMenuItem.isHidden = warning == nil
        projectNoticeMenuItem.title = notice ?? ""
        projectNoticeMenuItem.isHidden = notice == nil
    }

    private func trackingItem(for entry: TrackingMenuEntry) -> NSMenuItem {
        let item = NSMenuItem(title: entry.title, action: #selector(selectTracking(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = TrackingSelectionBox(entry.selection)
        item.state = entry.isChecked ? .on : .off
        return item
    }

    @objc private func startMeeting(_ sender: NSMenuItem) { onManualMeetingStarted?(sender.tag) }
    @objc private func endMeeting() { onManualMeetingEnded?() }
    @objc private func toggleDetectCalls() { onDetectCallsToggled?() }
    @objc private func markFrontmostApp() { onMarkFrontmostAppAsAITool?() }
    @objc private func installHook() { onInstallClaudeCodeHook?() }

    @objc private func selectTracking(_ sender: NSMenuItem) {
        guard let box = sender.representedObject as? TrackingSelectionBox else { return }
        onTrackingSelected?(box.selection)
    }

    func update(isActive: Bool, pendingCount: Int, lastSuccessfulSyncAt: Date? = nil, lastError: String? = nil) {
        if let lastSuccessfulSyncAt {
            lastKnownSyncAt = lastSuccessfulSyncAt
        }

        openDashboardItem.isHidden = currentConfig.dashboardURL == nil

        if !currentConfig.isConfigured {
            statusMenuItem.title = "Not configured — open Settings…"
        } else {
            statusMenuItem.title = isActive ? "Status: Active" : "Status: Idle"
        }
        pendingMenuItem.title = pendingCount == 0 ? "All events synced" : "\(pendingCount) event(s) queued"
        lastSyncMenuItem.title = lastKnownSyncAt.map { "Last synced: \(Self.lastSyncFormatter.string(from: $0))" }
            ?? "Last synced: never"
        errorMenuItem.title = lastError.map { "⚠︎ Sync problem: \($0)" } ?? ""
        errorMenuItem.isHidden = lastError == nil

        statusItem.button?.image = NSImage(
            systemSymbolName: isActive ? "stopwatch.fill" : "stopwatch",
            accessibilityDescription: "WorkTracker"
        )
    }

    @objc private func openDashboard() {
        guard let url = currentConfig.dashboardURL else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func openSettings() {
        if settingsWindowController == nil {
            settingsWindowController = SettingsWindowController(config: currentConfig) { [weak self] updated in
                guard let self else { return }
                self.currentConfig = updated
                self.update(isActive: false, pendingCount: 0)
                self.onSettingsSaved?(updated)
            }
        } else {
            settingsWindowController?.reload(config: currentConfig)
        }
        settingsWindowController?.show()
    }
}

/// Carries a `TrackingSelection` in `NSMenuItem.representedObject`.
private final class TrackingSelectionBox: NSObject {
    let selection: TrackingSelection
    init(_ selection: TrackingSelection) { self.selection = selection }
}

/// The status menu's delegate, only to notice it opening.
private final class MenuOpenObserver: NSObject, NSMenuDelegate {
    var onOpen: (() -> Void)?
    func menuWillOpen(_ menu: NSMenu) { onOpen?() }
}
