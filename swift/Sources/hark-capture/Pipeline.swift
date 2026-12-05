import AVFoundation
import Foundation
import Speech

/// Buffers waiting for the analyzer. The analyzer pulls them one at a time through
/// `PullInput`: SpeechAnalyzer has crashed when fed through an eagerly buffered
/// AsyncStream, and a pull-based sequence avoids that.
final class BufferQueue: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [AVAudioPCMBuffer] = []
    private var waiter: CheckedContinuation<AVAudioPCMBuffer?, Never>?
    private var finished = false

    func push(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        if let waiter {
            self.waiter = nil
            lock.unlock()
            waiter.resume(returning: buffer)
            return
        }
        items.append(buffer)
        lock.unlock()
    }

    func finish() {
        lock.lock()
        finished = true
        let waiter = self.waiter
        self.waiter = nil
        lock.unlock()
        waiter?.resume(returning: nil)
    }

    func pop() async -> AVAudioPCMBuffer? {
        await withCheckedContinuation { continuation in
            lock.lock()
            if !items.isEmpty {
                let buffer = items.removeFirst()
                lock.unlock()
                continuation.resume(returning: buffer)
            } else if finished {
                lock.unlock()
                continuation.resume(returning: nil)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }
}

struct PullInput: AsyncSequence, Sendable {
    typealias Element = AnalyzerInput
    let queue: BufferQueue

    struct Iterator: AsyncIteratorProtocol {
        let queue: BufferQueue
        mutating func next() async -> AnalyzerInput? {
            guard let buffer = await queue.pop() else { return nil }
            return AnalyzerInput(buffer: buffer)
        }
    }

    func makeAsyncIterator() -> Iterator { Iterator(queue: queue) }
}

/// Converts whatever a source delivers into the analyzer's format, swaps in silence
/// while paused (so audio time keeps matching wall-clock time), reports the level,
/// and hands the result to the queue.
final class AudioPipeline: @unchecked Sendable {
    let target: AVAudioFormat
    let queue = BufferQueue()
    private let lock = NSLock()
    private var converters: [String: AVAudioConverter] = [:]
    private var paused = false
    private var lastLevelAt: TimeInterval = 0
    private var levelPeak: Float = 0
    private(set) var deliveredFrames: Int64 = 0

    init(target: AVAudioFormat) {
        self.target = target
    }

    func setPaused(_ value: Bool) {
        lock.lock()
        paused = value
        lock.unlock()
    }

    var isPaused: Bool {
        lock.lock()
        defer { lock.unlock() }
        return paused
    }

    func ingest(_ input: AVAudioPCMBuffer) {
        guard input.frameLength > 0 else { return }
        reportLevel(input)
        guard let output = convert(input) else { return }
        if isPaused { silence(output) }
        deliveredFrames += Int64(output.frameLength)
        queue.push(output)
    }

    func finish() {
        queue.finish()
    }

    private func convert(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let format = input.format
        let key = "\(format.sampleRate)-\(format.channelCount)-\(format.commonFormat.rawValue)-\(format.isInterleaved)"
        lock.lock()
        var converter = converters[key]
        if converter == nil {
            converter = AVAudioConverter(from: format, to: target)
            converters[key] = converter
        }
        lock.unlock()
        guard let converter else { return nil }

        let ratio = target.sampleRate / format.sampleRate
        let capacity = AVAudioFrameCount(Double(input.frameLength) * ratio + 64)
        guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }

        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if supplied {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        if status == .error || error != nil || output.frameLength == 0 { return nil }
        return output
    }

    private func silence(_ buffer: AVAudioPCMBuffer) {
        let frames = Int(buffer.frameLength)
        if let int16 = buffer.int16ChannelData {
            for channel in 0..<Int(buffer.format.channelCount) {
                memset(int16[channel], 0, frames * MemoryLayout<Int16>.size)
            }
        } else if let float = buffer.floatChannelData {
            for channel in 0..<Int(buffer.format.channelCount) {
                memset(float[channel], 0, frames * MemoryLayout<Float>.size)
            }
        }
    }

    /// Emits the loudest level seen in the last quarter second, in dBFS.
    private func reportLevel(_ buffer: AVAudioPCMBuffer) {
        guard let data = buffer.floatChannelData else { return }
        let frames = Int(buffer.frameLength)
        var sum: Float = 0
        let samples = data[0]
        for index in 0..<frames {
            sum += samples[index] * samples[index]
        }
        let rms = sqrt(sum / Float(max(frames, 1)))
        lock.lock()
        levelPeak = max(levelPeak, rms)
        let now = Date().timeIntervalSince1970
        let due = now - lastLevelAt >= 0.25
        let peak = levelPeak
        if due {
            lastLevelAt = now
            levelPeak = 0
        }
        lock.unlock()
        if due {
            let db = peak > 0 ? max(-80, 20 * log10(peak)) : -80
            Output.emit(["type": "level", "db": Int(db.rounded())])
        }
    }
}
