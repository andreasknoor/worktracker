import XCTest
@testable import WorkTrackerTracker

final class ConfigTests: XCTestCase {
    private var tempURL: URL!

    override func setUp() {
        super.setUp()
        tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathComponent("config.json")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: tempURL.deletingLastPathComponent())
        super.tearDown()
    }

    func test_load_withNothingSaved_returnsEmptyDefaults() {
        let config = ConfigStore.load(from: tempURL)

        XCTAssertEqual(config, .empty)
        XCTAssertFalse(config.isConfigured)
    }

    func test_save_thenLoad_roundTrips() throws {
        let saved = TrackerConfig(serverBaseURL: "https://worktracker.example.vercel.app", apiKey: "wtk_live_abc123", pollIntervalSeconds: 45)

        try ConfigStore.save(saved, to: tempURL)
        let loaded = ConfigStore.load(from: tempURL)

        XCTAssertEqual(loaded, saved)
    }

    func test_workTypeSetting_defaultsToServer_andRoundTrips() throws {
        var saved = TrackerConfig(serverBaseURL: "https://x.example", apiKey: "wtk_live_x", pollIntervalSeconds: 30)
        XCTAssertEqual(saved.workTypeSetting, .server)

        saved.workTypeSetting = .leisure
        saved.detectCalls = false
        try ConfigStore.save(saved, to: tempURL)
        XCTAssertEqual(ConfigStore.load(from: tempURL).workTypeSetting, .leisure)
        XCTAssertFalse(ConfigStore.load(from: tempURL).detectCalls)
    }

    func test_load_aConfigWrittenBeforeWorkTypeSettingExisted_keepsTheApiKey() throws {
        try FileManager.default.createDirectory(at: tempURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let json = #"{"serverBaseURL":"https://x.example","apiKey":"wtk_live_x","pollIntervalSeconds":45}"#
        try Data(json.utf8).write(to: tempURL)

        let loaded = ConfigStore.load(from: tempURL)

        XCTAssertEqual(loaded.apiKey, "wtk_live_x")
        XCTAssertEqual(loaded.pollIntervalSeconds, 45)
        XCTAssertTrue(loaded.detectCalls)
        XCTAssertEqual(loaded.workTypeSetting, .server)
    }

    func test_load_anUnknownWorkTypeSetting_fallsBackToServer() throws {
        try FileManager.default.createDirectory(at: tempURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let json = #"{"serverBaseURL":"https://x.example","apiKey":"wtk_live_x","pollIntervalSeconds":30,"workTypeSetting":"sometimes"}"#
        try Data(json.utf8).write(to: tempURL)

        let loaded = ConfigStore.load(from: tempURL)

        XCTAssertEqual(loaded.apiKey, "wtk_live_x")
        XCTAssertEqual(loaded.workTypeSetting, .server)
    }

    func test_projectChoice_defaultsToFollowingTheDefault_roundTrips_andToleratesGarbage() throws {
        var saved = TrackerConfig(serverBaseURL: "https://x.example", apiKey: "wtk_live_x", pollIntervalSeconds: 30)
        XCTAssertEqual(saved.projectChoice, .followDefault)
        saved.projectChoice = .project("11111111-1111-4111-8111-111111111111")
        try ConfigStore.save(saved, to: tempURL)
        XCTAssertEqual(ConfigStore.load(from: tempURL), saved)

        let json = #"{"serverBaseURL":"https://x.example","apiKey":"wtk_live_x","pollIntervalSeconds":30,"projectChoice":42}"#
        try Data(json.utf8).write(to: tempURL)
        let loaded = ConfigStore.load(from: tempURL)
        XCTAssertEqual(loaded.apiKey, "wtk_live_x", "a bad project choice never costs the API key")
        XCTAssertEqual(loaded.projectChoice, .followDefault)
    }

    func test_dashboardURL_isTheServerURL_onlyIfItIsAWebAddress() {
        func url(_ server: String) -> String? {
            TrackerConfig(serverBaseURL: server, apiKey: "", pollIntervalSeconds: 30).dashboardURL?.absoluteString
        }
        XCTAssertEqual(url("https://x.example"), "https://x.example")
        XCTAssertEqual(url("http://localhost:3000"), "http://localhost:3000")
        XCTAssertNil(url(""))
        XCTAssertNil(url("x.example"))
        XCTAssertNil(url("file:///etc"))
    }

    func test_save_createsIntermediateDirectories() throws {
        try ConfigStore.save(.empty, to: tempURL)

        XCTAssertTrue(FileManager.default.fileExists(atPath: tempURL.path))
    }

    func test_isConfigured_requiresBothServerURLAndApiKey() {
        XCTAssertFalse(TrackerConfig(serverBaseURL: "", apiKey: "", pollIntervalSeconds: 30).isConfigured)
        XCTAssertFalse(TrackerConfig(serverBaseURL: "https://x.example", apiKey: "", pollIntervalSeconds: 30).isConfigured)
        XCTAssertFalse(TrackerConfig(serverBaseURL: "", apiKey: "wtk_live_x", pollIntervalSeconds: 30).isConfigured)
        XCTAssertTrue(TrackerConfig(serverBaseURL: "https://x.example", apiKey: "wtk_live_x", pollIntervalSeconds: 30).isConfigured)
    }
}
