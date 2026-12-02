import CoreAudio
import Foundation

/// Which apps currently have a microphone stream open. Abstracted for tests.
protocol MicrophoneUseSource {
    func bundleIdsUsingMicrophone() -> [String]
}

/// Asks CoreAudio which processes run audio input. Only this on/off state is
/// read, never any audio, so it needs no microphone permission. The process
/// list needs macOS 14.2; older systems report nothing.
struct CoreAudioMicrophoneUseSource: MicrophoneUseSource {
    func bundleIdsUsingMicrophone() -> [String] {
        guard #available(macOS 14.2, *) else { return [] }
        let system = AudioObjectID(kAudioObjectSystemObject)
        var address = Self.address(kAudioHardwarePropertyProcessObjectList)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
        var processes = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &processes) == noErr else { return [] }
        // The list may have shrunk between the two calls.
        return processes.prefix(Int(size) / MemoryLayout<AudioObjectID>.size)
            .filter(Self.isRunningInput)
            .compactMap(Self.bundleId)
    }

    @available(macOS 14.2, *)
    private static func isRunningInput(_ process: AudioObjectID) -> Bool {
        var address = address(kAudioProcessPropertyIsRunningInput)
        var running: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(process, &address, 0, nil, &size, &running) == noErr && running != 0
    }

    @available(macOS 14.2, *)
    private static func bundleId(_ process: AudioObjectID) -> String? {
        var address = address(kAudioProcessPropertyBundleID)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(process, &address, 0, nil, &size, &value) == noErr else { return nil }
        return value?.takeRetainedValue() as String?
    }

    private static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(
            mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain
        )
    }
}

/// Pure decision: does this microphone use look like a call?
enum MeetingDetector {
    /// Teams, plus the browsers it can run in (audio is captured by helper
    /// processes, e.g. `com.google.Chrome.helper`; Safari's is WebKit.GPU).
    /// Dictation, Siri and other apps are deliberately not counted.
    static let meetingBundleIds = [
        "com.microsoft.teams", "com.microsoft.teams2",
        "com.google.chrome", "com.microsoft.edgemac", "org.mozilla.firefox",
        "com.apple.safari", "com.apple.webkit.gpu",
    ]

    static func isCall(bundleIdsUsingMicrophone: [String], secondsSinceLastInput: TimeInterval) -> Bool {
        // A forgotten call (or stuck microphone) must not count all night.
        guard secondsSinceLastInput < TrackerConstants.maxCallWithoutInputSeconds else { return false }
        return bundleIdsUsingMicrophone.contains { used in
            let used = used.lowercased()
            return meetingBundleIds.contains { used == $0 || used.hasPrefix($0 + ".") }
        }
    }
}

/// An in-person meeting the user announced in the menu, for a fixed duration.
/// `takeTimestamps` hands out the activity timestamps due since the last call,
/// so time the Mac spent asleep (lid closed) is filled in after it wakes up.
struct ManualMeeting {
    let end: Date
    private var recordedUntil: Date
    private var startPending = true

    init(start: Date, duration: TimeInterval) {
        end = start.addingTimeInterval(duration)
        recordedUntil = start
    }

    func isOver(now: Date) -> Bool { now >= end }

    mutating func takeTimestamps(now: Date, step: TimeInterval) -> [Date] {
        var due: [Date] = []
        if startPending {
            due.append(recordedUntil)
            startPending = false
        }
        let limit = min(now, end)
        while recordedUntil.addingTimeInterval(step) <= limit {
            recordedUntil = recordedUntil.addingTimeInterval(step)
            due.append(recordedUntil)
        }
        if now >= end, recordedUntil < end {
            recordedUntil = end
            due.append(end)
        }
        return due
    }
}
