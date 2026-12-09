import AVFoundation
import CoreAudio
import Foundation

protocol AudioSource: AnyObject {
    func start(into pipeline: AudioPipeline) throws
    func stop()
}

// MARK: - System audio (Core Audio process tap)

/// Captures everything this Mac plays, through a private process tap on a private
/// aggregate device. Needs macOS 14.4+ and the "System Audio Recording" permission,
/// which macOS asks for on behalf of the terminal app hark runs in.
final class SystemAudioSource: AudioSource, @unchecked Sendable {
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private let ring = FloatRing(capacity: 48_000 * 10)
    private var drainTimer: DispatchSourceTimer?
    private var format: AVAudioFormat?

    func start(into pipeline: AudioPipeline) throws {
        let description = CATapDescription(monoGlobalTapButExcludeProcesses: [])
        description.name = "hark system audio"
        description.isPrivate = true
        description.muteBehavior = .unmuted

        try check(AudioHardwareCreateProcessTap(description, &tapID), "create the system audio tap")
        let uid = try readString(tapID, kAudioTapPropertyUID, "read the tap's UID")
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        try check(AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &asbd), "read the tap's format")
        guard asbd.mFormatID == kAudioFormatLinearPCM,
              asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              asbd.mBitsPerChannel == 32,
              asbd.mChannelsPerFrame == 1,
              let format = AVAudioFormat(
                  commonFormat: .pcmFormatFloat32,
                  sampleRate: asbd.mSampleRate,
                  channels: 1,
                  interleaved: false
              )
        else {
            throw CaptureError(code: "unsupported_format", message: "The system audio tap returned an unsupported format.")
        }
        self.format = format

        let aggregate: [String: Any] = [
            kAudioAggregateDeviceNameKey: "hark",
            kAudioAggregateDeviceUIDKey: "hark.capture.\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: uid]],
            kAudioAggregateDeviceTapAutoStartKey: true,
        ]
        try check(AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &aggregateID), "create the capture device")
        try check(
            AudioDeviceCreateIOProcID(aggregateID, harkTapIOProc, Unmanaged.passUnretained(self).toOpaque(), &ioProcID),
            "create the audio callback"
        )
        guard let ioProcID else {
            throw CaptureError(code: "capture_failed", message: "Core Audio did not create an audio callback.")
        }

        // Move samples off the real-time thread every 100 ms.
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "hark.drain"))
        timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
        timer.setEventHandler { [weak self] in self?.drain(into: pipeline) }
        timer.resume()
        drainTimer = timer

        try check(AudioDeviceStart(aggregateID, ioProcID), "start capturing system audio")
    }

    fileprivate func receive(_ list: UnsafePointer<AudioBufferList>) {
        let buffer = list.pointee.mBuffers
        guard let data = buffer.mData, buffer.mDataByteSize > 0 else { return }
        ring.write(data.assumingMemoryBound(to: Float.self), count: Int(buffer.mDataByteSize) / MemoryLayout<Float>.size)
    }

    private func drain(into pipeline: AudioPipeline) {
        guard let format else { return }
        let samples = ring.readAll()
        guard !samples.isEmpty,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))
        else { return }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
            buffer.floatChannelData![0].update(from: source.baseAddress!, count: samples.count)
        }
        pipeline.ingest(buffer)
    }

    func stop() {
        if aggregateID != kAudioObjectUnknown, let ioProcID {
            AudioDeviceStop(aggregateID, ioProcID)
            AudioDeviceDestroyIOProcID(aggregateID, ioProcID)
        }
        drainTimer?.cancel()
        drainTimer = nil
        ioProcID = nil
        if aggregateID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregateID) }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
    }

    private func check(_ status: OSStatus, _ what: String) throws {
        guard status != kAudioHardwareNoError else { return }
        if status == kAudioDevicePermissionsError {
            throw CaptureError(
                code: "permission_denied",
                message: "macOS denied system audio recording. Allow your terminal app in System Settings → Privacy & Security → Screen & System Audio Recording, then try again."
            )
        }
        throw CaptureError(code: "capture_failed", message: "Core Audio could not \(what) (OSStatus \(status)).")
    }

    private func readString(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ what: String) throws -> String {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        try check(AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value), what)
        guard let value else { throw CaptureError(code: "capture_failed", message: "Core Audio could not \(what).") }
        return value.takeRetainedValue() as String
    }
}

private let harkTapIOProc: AudioDeviceIOProc = { _, _, input, _, output, _, client in
    guard let client else { return kAudioHardwareNoError }
    Unmanaged<SystemAudioSource>.fromOpaque(client).takeUnretainedValue().receive(input)
    for buffer in UnsafeMutableAudioBufferListPointer(output) where buffer.mDataByteSize > 0 {
        if let data = buffer.mData { memset(data, 0, Int(buffer.mDataByteSize)) }
    }
    return kAudioHardwareNoError
}

/// Single-producer, single-consumer sample ring. The lock is held only for a copy.
final class FloatRing: @unchecked Sendable {
    private var storage: [Float]
    private var readIndex = 0
    private var writeIndex = 0
    private var lock = os_unfair_lock()

    init(capacity: Int) {
        storage = [Float](repeating: 0, count: capacity)
    }

    func write(_ samples: UnsafePointer<Float>, count: Int) {
        os_unfair_lock_lock(&lock)
        let capacity = storage.count
        for index in 0..<count {
            storage[(writeIndex + index) % capacity] = samples[index]
        }
        writeIndex += count
        if writeIndex - readIndex > capacity { readIndex = writeIndex - capacity }
        os_unfair_lock_unlock(&lock)
    }

    func readAll() -> [Float] {
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }
        let count = writeIndex - readIndex
        guard count > 0 else { return [] }
        let capacity = storage.count
        var out = [Float](repeating: 0, count: count)
        for index in 0..<count {
            out[index] = storage[(readIndex + index) % capacity]
        }
        readIndex = writeIndex
        return out
    }
}

// MARK: - Microphone

final class MicrophoneSource: AudioSource {
    private let engine = AVAudioEngine()

    func start(into pipeline: AudioPipeline) throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else {
            throw CaptureError(code: "no_microphone", message: "No microphone is available.")
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            pipeline.ingest(buffer)
        }
        do {
            try engine.start()
        } catch {
            throw CaptureError(code: "permission_denied", message: "Could not start the microphone: \(error.localizedDescription). Allow your terminal app under Privacy & Security → Microphone.")
        }
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

// MARK: - Audio file (for imports and tests)

final class FileSource: AudioSource, @unchecked Sendable {
    private let url: URL
    private let realtime: Bool
    private var stopped = false
    var onEnd: (() -> Void)?

    init(path: String, realtime: Bool) {
        url = URL(fileURLWithPath: path)
        self.realtime = realtime
    }

    func start(into pipeline: AudioPipeline) throws {
        let file: AVAudioFile
        do {
            file = try AVAudioFile(forReading: url)
        } catch {
            throw CaptureError(code: "file_unreadable", message: "Could not read \(url.path): \(error.localizedDescription)")
        }
        let format = file.processingFormat
        // In real time, a tenth of a second at a time, as a microphone delivers it. Each chunk waits
        // for its own moment on the clock, so the time spent reading doesn't add up to a lag.
        let chunk = AVAudioFrameCount(format.sampleRate / (realtime ? 10 : 2))
        Thread.detachNewThread { [weak self] in
            let start = Date()
            var fed = 0.0
            while let self, !self.stopped {
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: chunk) else { break }
                do { try file.read(into: buffer, frameCount: chunk) } catch { break }
                if buffer.frameLength == 0 { break }
                if self.realtime {
                    // A chunk is handed on once its last sample would have been heard.
                    fed += Double(buffer.frameLength) / format.sampleRate
                    let wait = start.addingTimeInterval(fed).timeIntervalSinceNow
                    if wait > 0 { Thread.sleep(forTimeInterval: wait) }
                }
                pipeline.ingest(buffer)
            }
            self?.onEnd?()
        }
    }

    func stop() {
        stopped = true
    }
}
