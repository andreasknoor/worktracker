import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let configFileURL = ConfigStore.defaultConfigFileURL()
    private let queueFileURL = ConfigStore.defaultConfigFileURL()
        .deletingLastPathComponent()
        .appendingPathComponent("queue.json")

    private var config: TrackerConfig = .empty
    private var statusBarController: StatusBarController!
    private var activityQueue: ActivityQueue!
    private let apiClient = URLSessionEventsAPIClient()
    private lazy var trackingMode = TrackingModeController(client: apiClient)

    private let aiConfigFileURL = AIConfigStore.defaultFileURL()
    private var aiTracker: AIToolTracker!
    private var aiConfigTimer: Timer?
    /// The tool stamped on the most recent event, for the menu line.
    private var lastAITool: String?

    /// Held for the life of the process; the OS releases the flock on exit.
    private var instanceLockFileDescriptor: Int32 = -1

    private var idleMonitor: IdleMonitor?
    private var flushTimer: Timer?
    private var pendingCountForDisplay = 0

    /// Set when a server answered a batch carrying a work type without
    /// `acceptsWorkType` (pre-v1.30), i.e. silently ignored it.
    private var serverIgnoresWorkType = false

    /// Same for a batch carrying AI tools without `acceptsAiTools` (pre-v1.35).
    private var serverIgnoresAiTools = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        // A second instance would race the first on queue.json and show a
        // duplicate menu-bar icon (the Windows tracker uses a named mutex).
        guard acquireSingleInstanceLock() else {
            NSApp.terminate(nil)
            return
        }

        NSApp.setActivationPolicy(.accessory) // menu-bar only, no Dock icon
        NSApp.mainMenu = Self.buildMainMenu()

        config = ConfigStore.load(from: configFileURL)
        activityQueue = ActivityQueue(storageURL: queueFileURL)
        aiTracker = AIToolTracker(config: AIConfigStore.load(from: aiConfigFileURL))

        statusBarController = StatusBarController(initialConfig: config)
        statusBarController.onSettingsSaved = { [weak self] newConfig in
            guard let self else { return }
            // The settings dialog doesn't edit the work type setting.
            var merged = newConfig
            merged.workTypeSetting = self.config.workTypeSetting
            self.applyConfig(merged)
        }
        statusBarController.onWorkTypeSettingSelected = { [weak self] setting in
            self?.selectWorkTypeSetting(setting)
        }
        // Every accepted event batch reports the device's current mode (e.g.
        // after a change in the dashboard). Only the controller is touched
        // here, off the main thread; the menu refreshes after each flush.
        let controller = trackingMode
        apiClient.onTrackingModeReported = { mode in
            controller.report(mode)
        }
        apiClient.onWorkTypeSupportReported = { [weak self] supported in
            DispatchQueue.main.async { self?.serverIgnoresWorkType = !supported }
        }
        apiClient.onAiToolsSupportReported = { [weak self] supported in
            DispatchQueue.main.async {
                self?.serverIgnoresAiTools = !supported
                self?.refreshAIMenu()
            }
        }

        applyConfig(config)
    }

    private func acquireSingleInstanceLock() -> Bool {
        let lockURL = configFileURL.deletingLastPathComponent().appendingPathComponent("instance.lock")
        try? FileManager.default.createDirectory(
            at: lockURL.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        let descriptor = open(lockURL.path, O_CREAT | O_RDWR, 0o600)
        guard descriptor >= 0 else { return true } // can't lock; don't block tracking
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
            close(descriptor)
            return false
        }
        instanceLockFileDescriptor = descriptor
        return true
    }

    /// Persistence of queued activity timestamps is debounced (see
    /// `ActivityQueue`) to avoid rewriting the whole queue file on every
    /// activity tick. On a graceful quit there's no reason to accept even
    /// that small window of data loss, so force a final write here.
    func applicationWillTerminate(_ notification: Notification) {
        activityQueue?.persistNow()
    }

    private func applyConfig(_ newConfig: TrackerConfig) {
        config = newConfig
        try? ConfigStore.save(config, to: configFileURL)

        idleMonitor?.stop()
        flushTimer?.invalidate()
        aiConfigTimer?.invalidate()

        // The server URL or API key may have changed, i.e. a different device.
        trackingMode.reset()
        serverIgnoresWorkType = false
        serverIgnoresAiTools = false
        refreshTrackingModeMenu()
        refreshAIMenu()

        guard config.isConfigured else {
            statusBarController.update(
                isActive: false, pendingCount: activityQueue.pendingCount,
                lastSuccessfulSyncAt: activityQueue.lastSuccessfulSyncAt, lastError: activityQueue.lastError
            )
            return
        }

        let pollInterval = TimeInterval(config.pollIntervalSeconds)

        idleMonitor = IdleMonitor(
            idleTimeSource: CGEventIdleTimeSource(),
            pollInterval: pollInterval
        ) { [weak self] in
            self?.recordActivity()
        }
        idleMonitor?.start()

        // Flush at least as often as we poll, but never more than every
        // minFlushIntervalSeconds, so the dashboard's live view (polled at
        // the same cadence) sees fresh data.
        let flushInterval = max(pollInterval, TrackerConstants.minFlushIntervalSeconds)
        let timer = Timer(timeInterval: flushInterval, repeats: true) { [weak self] _ in
            self?.flushQueue()
        }
        RunLoop.main.add(timer, forMode: .common)
        flushTimer = timer

        let controller = trackingMode
        let serverBaseURL = config.serverBaseURL
        let apiKey = config.apiKey
        Task {
            await controller.refresh(serverBaseURL: serverBaseURL, apiKey: apiKey)
            await MainActor.run { self.refreshTrackingModeMenu() }
        }

        // The AI tool list lives on the server: fetch it now and then hourly,
        // keeping the last copy while the server can't be reached.
        refreshAIConfig()
        let aiTimer = Timer(timeInterval: TrackerConstants.aiConfigRefreshIntervalSeconds, repeats: true) { [weak self] _ in
            self?.refreshAIConfig()
        }
        RunLoop.main.add(aiTimer, forMode: .common)
        aiConfigTimer = aiTimer

        statusBarController.update(
            isActive: false, pendingCount: activityQueue.pendingCount,
                lastSuccessfulSyncAt: activityQueue.lastSuccessfulSyncAt, lastError: activityQueue.lastError
        )
    }

    /// A minimal application menu with a standard Edit submenu. Without one,
    /// Cmd+C/Cmd+V/Cmd+X/Cmd+A don't work anywhere in the app: those
    /// shortcuts are dispatched by AppKit matching them against a menu
    /// item's key equivalent (which then forwards the action, e.g. `paste:`,
    /// up the responder chain) — with no main menu at all, that dispatch
    /// never happens, even though the focused text view implements `paste:`
    /// itself. This bit the settings window's text fields directly.
    private static func buildMainMenu() -> NSMenu {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu
        appMenu.addItem(withTitle: "Quit WorkTracker", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenuItem.submenu = editMenu
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        return mainMenu
    }

    private func recordActivity() {
        // Read the frontmost app (and the Claude Code heartbeat) at capture
        // time: the event may sit in the queue for days before it's sent.
        lastAITool = aiTracker.currentTool()
        activityQueue.enqueue(Date(), workType: config.workTypeSetting.stampedWorkType, aiTool: lastAITool)
        refreshAIMenu()
        statusBarController.update(
            isActive: true, pendingCount: activityQueue.pendingCount,
            lastSuccessfulSyncAt: activityQueue.lastSuccessfulSyncAt, lastError: activityQueue.lastError
        )
    }

    private func flushQueue() {
        let queue = activityQueue!
        let client = apiClient
        let serverBaseURL = config.serverBaseURL
        let apiKey = config.apiKey

        Task {
            await queue.flush(client: client, serverBaseURL: serverBaseURL, apiKey: apiKey)
            await MainActor.run {
                self.statusBarController.update(
                    isActive: false, pendingCount: queue.pendingCount,
                    lastSuccessfulSyncAt: queue.lastSuccessfulSyncAt, lastError: queue.lastError
                )
                self.refreshTrackingModeMenu()
            }
        }
    }

    /// Purely local and instant: events captured from now on are stamped
    /// with the new setting, nothing already queued changes.
    private func selectWorkTypeSetting(_ setting: WorkTypeSetting) {
        config.workTypeSetting = setting
        try? ConfigStore.save(config, to: configFileURL)
        refreshTrackingModeMenu()
    }

    private func refreshAIConfig() {
        guard config.isConfigured else { return }
        let client = apiClient
        let serverBaseURL = config.serverBaseURL
        let apiKey = config.apiKey
        Task {
            guard let fetched = try? await client.getAIConfig(serverBaseURL: serverBaseURL, apiKey: apiKey) else { return }
            await MainActor.run {
                self.aiTracker.config = fetched
                try? AIConfigStore.save(fetched, to: self.aiConfigFileURL)
                self.refreshAIMenu()
            }
        }
    }

    private func refreshAIMenu() {
        let enabled = aiTracker.config.enabled
        statusBarController.updateAITool(
            enabled ? lastAITool : nil, enabled: enabled, serverIgnoresAiTools: serverIgnoresAiTools && enabled
        )
    }

    private func refreshTrackingModeMenu() {
        statusBarController.updateTrackingMode(
            config.workTypeSetting,
            serverMode: trackingMode.currentMode,
            serverIgnoresWorkType: serverIgnoresWorkType && config.workTypeSetting != .server
        )
    }
}
