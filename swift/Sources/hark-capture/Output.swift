import Foundation

/// Writes one JSON object per line to stdout. This is the whole protocol between
/// hark-capture and whatever runs it (the hark TUI, or a person reading the pipe).
enum Output {
    private static let lock = NSLock()

    static func emit(_ event: [String: Any]) {
        guard let data = try? JSONSerialization.data(
            withJSONObject: event,
            options: [.withoutEscapingSlashes, .sortedKeys]
        ) else { return }
        lock.lock()
        defer { lock.unlock() }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    }

    static func status(_ state: String, _ extra: [String: Any] = [:]) {
        var event: [String: Any] = ["type": "status", "state": state]
        for (key, value) in extra { event[key] = value }
        emit(event)
    }

    static func error(_ code: String, _ message: String) {
        emit(["type": "error", "code": code, "message": message])
    }

    static let debugEnabled = ProcessInfo.processInfo.environment["HARK_DEBUG"] != nil

    static func debug(_ message: @autoclosure () -> String) {
        guard debugEnabled else { return }
        FileHandle.standardError.write(Data("[hark-capture] \(message())\n".utf8))
    }

    static func nowMs() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000).rounded())
    }
}

struct CaptureError: Error, CustomStringConvertible {
    let code: String
    let message: String
    var description: String { message }
}
