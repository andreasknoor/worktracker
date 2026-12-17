import Foundation

// Project tracking (docs/PLAN_PROJECT_TRACKING.md): work time can belong to
// a project. The list and the default project are maintained in the
// dashboard; the tracker stamps its choice on every captured event (like
// the work type, since events sit in the offline queue), and the server
// resolves "follow the default" with the default in effect at the time.

/// The project choice stamped on an event.
enum ProjectChoice: Equatable {
    /// Whatever the default project is at that moment (omitted on the wire).
    case followDefault
    /// Explicitly no project, even if a default is set.
    case none
    /// A specific project, by id.
    case project(String)

    /// Stored form, in `config.json`, the queue file and the state file.
    var storedValue: String {
        switch self {
        case .followDefault: return "default"
        case .none: return "none"
        case .project(let id): return id
        }
    }

    /// The inverse of `storedValue`. Anything unreadable is `.followDefault`,
    /// the choice every event had before projects existed.
    init(storedValue: String?) {
        switch storedValue?.lowercased() {
        case nil, "", "default": self = .followDefault
        case "none": self = .none
        case let value?:
            self = ProjectChoice.isProjectId(value) ? .project(value) : .followDefault
        }
    }

    static func isProjectId(_ value: String) -> Bool {
        UUID(uuidString: value) != nil
    }
}

/// A project as served by `GET /api/tracker/projects`.
struct TrackerProject: Codable, Equatable {
    var id: String
    var name: String
    var color: String
}

/// The active projects in sort order, plus the default project (if any).
struct ProjectList: Codable, Equatable {
    var projects: [TrackerProject]
    var defaultProjectId: String?

    static let empty = ProjectList(projects: [], defaultProjectId: nil)

    func project(withId id: String) -> TrackerProject? {
        projects.first { $0.id.lowercased() == id.lowercased() }
    }

    var defaultProject: TrackerProject? { defaultProjectId.flatMap(project(withId:)) }
}

/// The cached copy of the server's list, in its own file next to
/// `config.json` so that a problem with it can never cost the API key.
/// A missing or unreadable file means no projects.
enum ProjectListStore {
    static func defaultFileURL() -> URL {
        ConfigStore.defaultConfigFileURL().deletingLastPathComponent().appendingPathComponent("projects.json")
    }

    static func load(from url: URL) -> ProjectList {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(ProjectList.self, from: data) else { return .empty }
        return decoded
    }

    static func save(_ list: ProjectList, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(list).write(to: url, options: .atomic)
    }
}

/// Reads the project list via `GET /api/tracker/projects`.
protocol ProjectsAPIClient {
    func getProjects(serverBaseURL: String, apiKey: String) async throws -> ProjectList
}

/// One entry of the tracking menu: what the user picks. The menu, the
/// `worktracker://` URL and the Stream Deck switch key all go through it.
enum TrackingSelection: Equatable {
    /// A listed project (the default one means "follow the default").
    case project(String)
    /// No project (the default entry while no default project is set).
    case noProject
    case leisure
    /// "As defined on server": no work type stamped.
    case server
}

/// Pure rules connecting the menu, the stored settings and the stamps.
enum ProjectTracking {
    /// What a menu pick stores. Picking the default project follows the
    /// default (so a later change in the dashboard is followed too); while no
    /// default is set, "No project" does the same.
    static func apply(_ selection: TrackingSelection, list: ProjectList) -> (WorkTypeSetting, ProjectChoice) {
        switch selection {
        case .project(let id):
            if let defaultId = list.defaultProjectId, defaultId.lowercased() == id.lowercased() {
                return (.work, .followDefault)
            }
            return (.work, .project(id.lowercased()))
        case .noProject:
            return (.work, list.defaultProjectId == nil ? .followDefault : .none)
        case .leisure:
            return (.leisure, .followDefault)
        case .server:
            return (.server, .followDefault)
        }
    }

    /// Which menu entry is checked for the stored settings.
    static func currentSelection(workType: WorkTypeSetting, choice: ProjectChoice, list: ProjectList) -> TrackingSelection {
        switch workType {
        case .leisure: return .leisure
        case .server: return .server
        case .work:
            switch choice {
            case .project(let id): return .project(id)
            case .none: return .noProject
            case .followDefault: return list.defaultProjectId.map(TrackingSelection.project) ?? .noProject
            }
        }
    }

    /// The project stamped on an event. Only work time carries one; for
    /// leisure and "as defined on server" the server decides (and leisure
    /// never has a project).
    static func stampedChoice(workType: WorkTypeSetting, choice: ProjectChoice) -> ProjectChoice {
        workType == .work ? choice : .followDefault
    }

    /// The project time is going to right now, for the menu-bar label and
    /// the state file: none for leisure, the default under "as defined on
    /// server" (the server may still call it leisure).
    static func resolvedProjectId(workType: WorkTypeSetting, choice: ProjectChoice, list: ProjectList) -> String? {
        switch workType {
        case .leisure: return nil
        case .server: return list.defaultProjectId
        case .work:
            switch choice {
            case .project(let id): return id
            case .none: return nil
            case .followDefault: return list.defaultProjectId
            }
        }
    }

    /// A pinned project that is no longer on the (freshly fetched) list —
    /// archived or deleted — falls back to following the default. Returns
    /// nil when nothing needs to change.
    static func reconcile(choice: ProjectChoice, list: ProjectList) -> ProjectChoice? {
        guard case .project(let id) = choice, list.project(withId: id) == nil else { return nil }
        return .followDefault
    }

    /// The short name next to the menu-bar icon: at most `maxLength`
    /// characters, an ellipsis marking a cut.
    static func shortLabel(_ name: String, maxLength: Int = 8) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        guard trimmed.count > maxLength else { return trimmed }
        return String(trimmed.prefix(maxLength - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }

    /// The selection a `worktracker://project?choice=…` URL asks for, or nil
    /// for anything else (other hosts, unknown or unlisted ids). `default`
    /// means the default project, `none` explicitly no project.
    static func selection(fromURL url: URL, list: ProjectList) -> URLSelection? {
        guard url.scheme?.lowercased() == "worktracker", url.host?.lowercased() == "project",
              let value = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                  .queryItems?.first(where: { $0.name == "choice" })?.value?.lowercased() else { return nil }
        switch value {
        case "default": return .settings(.work, .followDefault)
        case "none": return .settings(.work, .none)
        case "leisure": return .settings(.leisure, .followDefault)
        default:
            guard ProjectChoice.isProjectId(value), list.project(withId: value) != nil else { return nil }
            return .selection(.project(value))
        }
    }

    enum URLSelection: Equatable {
        case selection(TrackingSelection)
        case settings(WorkTypeSetting, ProjectChoice)
    }
}

/// The file the Stream Deck plugin reads to show the tracker's state:
/// `project-state.json` next to `config.json`. Holds no key and no activity
/// data. `pid` lets a reader tell whether the tracker is still running.
struct ProjectStateFile: Codable, Equatable {
    struct Project: Codable, Equatable {
        var id: String
        var name: String
        var color: String
        var isDefault: Bool
    }

    var version = 1
    var pid: Int32
    /// "default", "none" or a project id.
    var choice: String
    var resolvedProjectId: String?
    /// "work", "leisure" or "server".
    var workType: String
    var projects: [Project]
    var updatedAt: String

    init(workType: WorkTypeSetting, choice: ProjectChoice, list: ProjectList, pid: Int32, now: Date) {
        self.pid = pid
        self.choice = choice.storedValue
        self.resolvedProjectId = ProjectTracking.resolvedProjectId(workType: workType, choice: choice, list: list)
        self.workType = workType.rawValue
        self.projects = list.projects.map {
            Project(id: $0.id, name: $0.name, color: $0.color, isDefault: $0.id.lowercased() == list.defaultProjectId?.lowercased())
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        self.updatedAt = formatter.string(from: now)
    }

    static func defaultFileURL() -> URL {
        ConfigStore.defaultConfigFileURL().deletingLastPathComponent().appendingPathComponent("project-state.json")
    }

    /// Written atomically, so a reader never sees half a file.
    func write(to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        try encoder.encode(self).write(to: url, options: .atomic)
    }
}

/// One line of the tracking menu, computed without AppKit so it can be tested.
struct TrackingMenuEntry: Equatable {
    var title: String
    var selection: TrackingSelection
    var isChecked: Bool
    /// The projects and "No project"; moved into a submenu when there are many.
    var isProjectEntry: Bool
}

extension ProjectTracking {
    /// More listed projects than this move into a "Project" submenu.
    static let maxInlineProjects = 5

    /// Projects in list order (the default marked), "No project" (just "Work"
    /// while no project exists), then Leisure and "As defined on server".
    static func menuEntries(
        workType: WorkTypeSetting, choice: ProjectChoice, list: ProjectList, serverMode: TrackingMode?
    ) -> [TrackingMenuEntry] {
        let current = currentSelection(workType: workType, choice: choice, list: list)
        var entries = list.projects.map { project in
            TrackingMenuEntry(
                title: project.name + (project.id == list.defaultProjectId ? " (default)" : ""),
                selection: .project(project.id),
                isChecked: current == .project(project.id),
                isProjectEntry: true
            )
        }
        let noProjectTitle = list.projects.isEmpty ? "Work" : "No project" + (list.defaultProjectId == nil ? " (default)" : "")
        entries.append(TrackingMenuEntry(title: noProjectTitle, selection: .noProject, isChecked: current == .noProject, isProjectEntry: true))
        entries.append(TrackingMenuEntry(title: "Leisure", selection: .leisure, isChecked: current == .leisure, isProjectEntry: false))
        entries.append(TrackingMenuEntry(
            title: WorkTypeSetting.server.menuTitle(serverMode: serverMode), selection: .server,
            isChecked: current == .server, isProjectEntry: false
        ))
        return entries
    }

    /// The menu's summary line, e.g. "Tracking: Acme".
    static func summary(workType: WorkTypeSetting, choice: ProjectChoice, list: ProjectList, serverMode: TrackingMode?) -> String {
        switch workType {
        case .leisure: return "Tracking: Leisure"
        case .server:
            let project = list.defaultProject.map { ", project \($0.name)" } ?? ""
            return "Tracking: \(WorkTypeSetting.server.menuTitle(serverMode: serverMode))\(project)"
        case .work:
            if list.projects.isEmpty && list.defaultProjectId == nil { return "Tracking: Work" }
            guard let id = resolvedProjectId(workType: workType, choice: choice, list: list) else { return "Tracking: No project" }
            return "Tracking: \(list.project(withId: id)?.name ?? "Work")"
        }
    }

    /// The short name next to the menu-bar icon; nil for no project and leisure.
    static func menuBarLabel(workType: WorkTypeSetting, choice: ProjectChoice, list: ProjectList) -> String? {
        resolvedProjectId(workType: workType, choice: choice, list: list)
            .flatMap(list.project(withId:))
            .map { shortLabel($0.name) }
    }
}
