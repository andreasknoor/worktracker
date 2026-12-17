import XCTest
@testable import WorkTrackerTracker

final class ProjectTrackingTests: XCTestCase {
    private let p1 = "11111111-1111-4111-8111-111111111111"
    private let p2 = "22222222-2222-4222-8222-222222222222"
    private var list: ProjectList {
        ProjectList(
            projects: [TrackerProject(id: p1, name: "Acme", color: "#2bb3a3"), TrackerProject(id: p2, name: "Globex", color: "#e0a030")],
            defaultProjectId: p1
        )
    }
    private var listWithoutDefault: ProjectList {
        var copy = list
        copy.defaultProjectId = nil
        return copy
    }

    func test_choiceStoredValue_roundTrips_andUnreadableValuesFollowTheDefault() {
        for choice in [ProjectChoice.followDefault, .none, .project(p1)] {
            XCTAssertEqual(ProjectChoice(storedValue: choice.storedValue), choice)
        }
        XCTAssertEqual(ProjectChoice(storedValue: nil), .followDefault)
        XCTAssertEqual(ProjectChoice(storedValue: "garbage"), .followDefault)
    }

    func test_pickingTheDefaultProject_followsTheDefault_otherProjectsArePinned() {
        XCTAssertEqual(ProjectTracking.apply(.project(p1), list: list).1, .followDefault)
        XCTAssertEqual(ProjectTracking.apply(.project(p2), list: list).1, .project(p2))
        XCTAssertEqual(ProjectTracking.apply(.project(p2), list: list).0, .work)
    }

    func test_noProject_isExplicit_onlyWhileADefaultIsSet() {
        XCTAssertTrue(ProjectTracking.apply(.noProject, list: list) == (.work, .none))
        XCTAssertTrue(ProjectTracking.apply(.noProject, list: listWithoutDefault) == (.work, .followDefault))
    }

    func test_leisureAndServer_carryNoProject() {
        XCTAssertTrue(ProjectTracking.apply(.leisure, list: list) == (.leisure, .followDefault))
        XCTAssertTrue(ProjectTracking.apply(.server, list: list) == (.server, .followDefault))
        XCTAssertEqual(ProjectTracking.stampedChoice(workType: .leisure, choice: .project(p2)), .followDefault)
        XCTAssertEqual(ProjectTracking.stampedChoice(workType: .work, choice: .project(p2)), .project(p2))
    }

    func test_currentSelection_checksTheDefaultEntryWhileFollowing() {
        XCTAssertEqual(ProjectTracking.currentSelection(workType: .work, choice: .followDefault, list: list), .project(p1))
        XCTAssertEqual(ProjectTracking.currentSelection(workType: .work, choice: .followDefault, list: listWithoutDefault), .noProject)
        XCTAssertEqual(ProjectTracking.currentSelection(workType: .work, choice: .none, list: list), .noProject)
        XCTAssertEqual(ProjectTracking.currentSelection(workType: .work, choice: .project(p2), list: list), .project(p2))
        XCTAssertEqual(ProjectTracking.currentSelection(workType: .server, choice: .project(p2), list: list), .server)
    }

    func test_resolvedProject() {
        XCTAssertEqual(ProjectTracking.resolvedProjectId(workType: .work, choice: .followDefault, list: list), p1)
        XCTAssertEqual(ProjectTracking.resolvedProjectId(workType: .server, choice: .followDefault, list: list), p1)
        XCTAssertNil(ProjectTracking.resolvedProjectId(workType: .work, choice: .none, list: list))
        XCTAssertNil(ProjectTracking.resolvedProjectId(workType: .leisure, choice: .project(p2), list: list))
    }

    func test_aPinnedProjectThatLeftTheList_fallsBackToTheDefault() {
        XCTAssertNil(ProjectTracking.reconcile(choice: .project(p2), list: list))
        XCTAssertNil(ProjectTracking.reconcile(choice: .none, list: list))
        let archived = ProjectList(projects: [list.projects[0]], defaultProjectId: p1)
        XCTAssertEqual(ProjectTracking.reconcile(choice: .project(p2), list: archived), .followDefault)
    }

    func test_shortLabel() {
        XCTAssertEqual(ProjectTracking.shortLabel("Acme"), "Acme")
        XCTAssertEqual(ProjectTracking.shortLabel("Initech GmbH"), "Initech…")
        XCTAssertEqual(ProjectTracking.shortLabel("12345678"), "12345678")
    }

    func test_urlScheme() {
        func parse(_ string: String) -> ProjectTracking.URLSelection? {
            ProjectTracking.selection(fromURL: URL(string: string)!, list: list)
        }
        XCTAssertEqual(parse("worktracker://project?choice=default"), .settings(.work, .followDefault))
        XCTAssertEqual(parse("worktracker://project?choice=none"), .settings(.work, .none))
        XCTAssertEqual(parse("worktracker://project?choice=leisure"), .settings(.leisure, .followDefault))
        XCTAssertEqual(parse("worktracker://project?choice=\(p2.uppercased())"), .selection(.project(p2)))
        XCTAssertNil(parse("worktracker://project?choice=33333333-3333-4333-8333-333333333333"), "unlisted ids are ignored")
        XCTAssertNil(parse("worktracker://project?choice=bogus"))
        XCTAssertNil(parse("worktracker://other?choice=none"))
        XCTAssertNil(parse("https://project?choice=none"))
    }

    func test_stateFile_describesTheTrackersChoice() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent("project-state.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let state = ProjectStateFile(workType: .work, choice: .followDefault, list: list, pid: 42, now: Date(timeIntervalSince1970: 0))
        try state.write(to: url)

        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        XCTAssertEqual(json["version"] as? Int, 1)
        XCTAssertEqual(json["pid"] as? Int, 42)
        XCTAssertEqual(json["choice"] as? String, "default")
        XCTAssertEqual(json["resolvedProjectId"] as? String, p1)
        XCTAssertEqual(json["workType"] as? String, "work")
        XCTAssertEqual((json["projects"] as? [[String: Any]])?.map { $0["isDefault"] as? Bool }, [true, false])
        XCTAssertEqual(json["updatedAt"] as? String, "1970-01-01T00:00:00.000Z")
    }

    func test_projectListStore_missingFileIsEmpty_andRoundTrips() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent("projects.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        XCTAssertEqual(ProjectListStore.load(from: url), .empty)
        try ProjectListStore.save(list, to: url)
        XCTAssertEqual(ProjectListStore.load(from: url), list)
    }
}

final class TrackingMenuTests: XCTestCase {
    private let p1 = "11111111-1111-4111-8111-111111111111"
    private let p2 = "22222222-2222-4222-8222-222222222222"
    private var list: ProjectList {
        ProjectList(
            projects: [TrackerProject(id: p1, name: "Acme", color: "#2bb3a3"), TrackerProject(id: p2, name: "Globex Corporation", color: "#e0a030")],
            defaultProjectId: p1
        )
    }

    func test_withoutProjects_theMenuIsTheOldOne() {
        let entries = ProjectTracking.menuEntries(workType: .work, choice: .followDefault, list: .empty, serverMode: .auto)
        XCTAssertEqual(entries.map(\.title), ["Work", "Leisure", "As defined on server (currently: Auto)"])
        XCTAssertEqual(entries.map(\.isChecked), [true, false, false])
        XCTAssertEqual(ProjectTracking.summary(workType: .work, choice: .followDefault, list: .empty, serverMode: nil), "Tracking: Work")
        XCTAssertNil(ProjectTracking.menuBarLabel(workType: .work, choice: .followDefault, list: .empty))
    }

    func test_withProjects_theDefaultIsMarkedAndChecked() {
        let entries = ProjectTracking.menuEntries(workType: .work, choice: .followDefault, list: list, serverMode: nil)
        XCTAssertEqual(entries.map(\.title), ["Acme (default)", "Globex Corporation", "No project", "Leisure", "As defined on server"])
        XCTAssertEqual(entries.map(\.isChecked), [true, false, false, false, false])
        XCTAssertEqual(entries.map(\.isProjectEntry), [true, true, true, false, false])
        XCTAssertEqual(ProjectTracking.summary(workType: .work, choice: .followDefault, list: list, serverMode: nil), "Tracking: Acme")
        XCTAssertEqual(ProjectTracking.menuBarLabel(workType: .work, choice: .followDefault, list: list), "Acme")
    }

    func test_aPinnedProject_andNoProject() {
        XCTAssertEqual(ProjectTracking.menuBarLabel(workType: .work, choice: .project(p2), list: list), "Globex…")
        XCTAssertEqual(ProjectTracking.summary(workType: .work, choice: .none, list: list, serverMode: nil), "Tracking: No project")
        XCTAssertNil(ProjectTracking.menuBarLabel(workType: .work, choice: .none, list: list))
        XCTAssertNil(ProjectTracking.menuBarLabel(workType: .leisure, choice: .followDefault, list: list))
    }

    func test_serverDefined_showsTheDefaultProject() {
        XCTAssertEqual(
            ProjectTracking.summary(workType: .server, choice: .followDefault, list: list, serverMode: .auto),
            "Tracking: As defined on server (currently: Auto), project Acme"
        )
        XCTAssertEqual(ProjectTracking.menuBarLabel(workType: .server, choice: .followDefault, list: list), "Acme")
    }
}
