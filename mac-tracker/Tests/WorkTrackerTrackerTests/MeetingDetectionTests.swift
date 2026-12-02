import XCTest
@testable import WorkTrackerTracker

final class MeetingDetectionTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_000_000)

    private func isCall(_ ids: [String], idle: TimeInterval = 2700) -> Bool {
        MeetingDetector.isCall(bundleIdsUsingMicrophone: ids, secondsSinceLastInput: idle)
    }

    func test_teamsAndBrowserHelpers_countAsCall() {
        XCTAssertTrue(isCall(["com.microsoft.teams2"]))
        XCTAssertTrue(isCall(["com.microsoft.teams2.modulehost"]))
        XCTAssertTrue(isCall(["com.apple.CoreSpeech", "com.google.Chrome.helper"]))
    }

    func test_otherAppsOrNoMicrophone_doNotCount() {
        XCTAssertFalse(isCall([]))
        XCTAssertFalse(isCall(["com.apple.CoreSpeech", "net.whatsapp.WhatsApp", "com.google.chromecast"]))
    }

    func test_callWithoutInput_isCapped() {
        XCTAssertFalse(isCall(["com.microsoft.teams2"], idle: TrackerConstants.maxCallWithoutInputSeconds))
    }

    func test_manualMeeting_handsOutEachTimestampOnce() {
        var meeting = ManualMeeting(start: start, duration: 120)
        XCTAssertEqual(meeting.takeTimestamps(now: start, step: 30), [start])
        XCTAssertEqual(meeting.takeTimestamps(now: start + 31, step: 30), [start + 30])
        XCTAssertEqual(meeting.takeTimestamps(now: start + 40, step: 30), [])
    }

    func test_manualMeeting_fillsSleepButNeverPastItsEnd() {
        var meeting = ManualMeeting(start: start, duration: 100)
        XCTAssertEqual(
            meeting.takeTimestamps(now: start + 9999, step: 30),
            [start, start + 30, start + 60, start + 90, start + 100]
        )
        XCTAssertTrue(meeting.isOver(now: start + 9999))
        XCTAssertEqual(meeting.takeTimestamps(now: start + 10_000, step: 30), [])
    }

    func test_realMicrophoneSource_canBeQueried() {
        _ = CoreAudioMicrophoneUseSource().bundleIdsUsingMicrophone()
    }
}
