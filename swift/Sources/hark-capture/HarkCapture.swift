import AVFoundation
import Foundation
import Speech

// hark-capture: system audio (or mic, or a file) → Apple SpeechAnalyzer → JSON lines.
//
//   hark-capture listen [--locale en-US] [--source system|mic]
//   hark-capture file <path> [--locale en-US] [--realtime]
//   hark-capture locales
//   hark-capture prepare [--locale en-US]
//
// While listening, stdin accepts the lines `pause`, `resume` and `stop`; SIGINT and
// SIGTERM also stop. Stopping finalizes the last words before exiting.
//
// Events (one JSON object per line):
//   {"type":"status","state":"preparing|downloading|listening|stopped", ...}
//   {"type":"draft","text":…,"startMs":n,"endMs":n}   provisional, replaced by the next draft
//   {"type":"final","text":…,"startMs":n,"endMs":n}   never changes
//   {"type":"level","db":-32}
//   {"type":"error","code":…,"message":…}
// startMs/endMs count audio from `startedAt` (status listening, epoch ms). Paused
// time is fed as silence, so audio time stays in step with the clock.

let version = "0.1.0"

struct Options {
    var command = "listen"
    var locale = Locale.current.identifier(.bcp47)
    var source = "system"
    var path: String?
    var realtime = false
}

func parse(_ args: [String]) -> Options {
    var options = Options()
    var rest = args[...]
    if let first = rest.first, !first.hasPrefix("-") {
        options.command = first
        rest = rest.dropFirst()
    }
    while let arg = rest.popFirst() {
        switch arg {
        case "--locale": options.locale = rest.popFirst() ?? options.locale
        case "--source": options.source = rest.popFirst() ?? options.source
        case "--realtime": options.realtime = true
        case "--version":
            print(version)
            exit(0)
        default:
            if !arg.hasPrefix("-"), options.path == nil { options.path = arg }
        }
    }
    return options
}

func resolveLocale(_ identifier: String) async throws -> Locale {
    let wanted = Locale(identifier: identifier)
    if let match = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) { return match }
    let supported = await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }.sorted()
    throw CaptureError(
        code: "unsupported_locale",
        message: "Speech recognition does not support \(identifier). Supported: \(supported.joined(separator: ", "))"
    )
}

func makeTranscriber(_ locale: Locale) -> SpeechTranscriber {
    SpeechTranscriber(
        locale: locale,
        transcriptionOptions: [],
        // fastResults trades a little accuracy for drafts every few hundred ms; without it
        // the transcriber waits for ~4 s of audio before saying anything.
        reportingOptions: [.volatileResults, .fastResults],
        attributeOptions: [.audioTimeRange]
    )
}

/// Downloads the on-device model for the locale if macOS doesn't have it yet.
func ensureAssets(_ transcriber: SpeechTranscriber, locale: Locale) async throws {
    let status = await AssetInventory.status(forModules: [transcriber])
    if status == .installed { return }
    if status == .unsupported {
        throw CaptureError(code: "unsupported_locale", message: "This Mac can't install speech recognition for \(locale.identifier(.bcp47)).")
    }
    guard let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) else { return }
    Output.status("downloading", ["locale": locale.identifier(.bcp47), "percent": 0])
    let observation = request.progress.observe(\.fractionCompleted) { progress, _ in
        Output.status("downloading", ["locale": locale.identifier(.bcp47), "percent": Int((progress.fractionCompleted * 100).rounded())])
    }
    defer { observation.invalidate() }
    try await request.downloadAndInstall()
}

final class Session: @unchecked Sendable {
    let source: AudioSource
    let pipeline: AudioPipeline
    private let lock = NSLock()
    private var stopping = false
    private var stopContinuation: CheckedContinuation<Void, Never>?

    init(source: AudioSource, pipeline: AudioPipeline) {
        self.source = source
        self.pipeline = pipeline
    }

    func requestStop() {
        lock.lock()
        let first = !stopping
        stopping = true
        let continuation = stopContinuation
        stopContinuation = nil
        lock.unlock()
        guard first else { return }
        source.stop()
        pipeline.finish()
        continuation?.resume()
    }

    func waitForStop() async {
        await withCheckedContinuation { continuation in
            lock.lock()
            if stopping {
                lock.unlock()
                continuation.resume()
            } else {
                stopContinuation = continuation
                lock.unlock()
            }
        }
    }
}

func transcribe(_ options: Options, source: AudioSource) async throws {
    Output.status("preparing", ["locale": options.locale])
    let locale = try await resolveLocale(options.locale)
    let transcriber = makeTranscriber(locale)
    try await ensureAssets(transcriber, locale: locale)
    Output.debug("assets ready")
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
        throw CaptureError(code: "no_format", message: "Speech recognition reported no usable audio format.")
    }

    Output.debug("format \(format)")
    let pipeline = AudioPipeline(target: format)
    let session = Session(source: source, pipeline: pipeline)
    let analyzer = SpeechAnalyzer(
        modules: [transcriber],
        options: .init(priority: .userInitiated, modelRetention: .processLifetime)
    )
    // Load the model now, not when the first words arrive.
    try await analyzer.prepareToAnalyze(in: format)

    let results = Task {
        for try await result in transcriber.results {
            let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
            Output.emit([
                "type": result.isFinal ? "final" : "draft",
                "text": text,
                "startMs": Int((result.range.start.seconds * 1000).rounded()),
                "endMs": Int((result.range.end.seconds * 1000).rounded()),
            ])
        }
    }

    installStopHandlers(session, stopOnStdinEOF: options.command == "listen")
    if let file = source as? FileSource { file.onEnd = { session.requestStop() } }

    Output.debug("starting analyzer")
    try await analyzer.start(inputSequence: PullInput(queue: pipeline.queue))
    Output.debug("analyzer started")
    // The first system-audio capture makes macOS ask for permission, and Core Audio
    // blocks until the person answers: say so, so the UI can point at the prompt.
    Output.status("starting", ["source": options.command == "file" ? "file" : options.source])
    try await startOffMain(source, pipeline)
    Output.status("listening", [
        "locale": locale.identifier(.bcp47),
        "source": options.command == "file" ? "file" : options.source,
        "startedAt": Output.nowMs(),
        "version": version,
    ])

    await session.waitForStop()
    Output.debug("finalizing")
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    Output.debug("finalized")
    // The results stream ends once the analyzer has finished; don't wait forever if it doesn't.
    let drained = Task {
        _ = try? await results.value
        return true
    }
    let timeout = Task {
        try? await Task.sleep(for: .seconds(5))
        results.cancel()
    }
    _ = await drained.value
    timeout.cancel()
    Output.status("stopped", ["audioMs": Int(Double(pipeline.deliveredFrames) / format.sampleRate * 1000)])
}

func startOffMain(_ source: AudioSource, _ pipeline: AudioPipeline) async throws {
    let box = UncheckedBox(source)
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                try box.value.start(into: pipeline)
                continuation.resume()
            } catch {
                continuation.resume(throwing: error)
            }
        }
    }
}

struct UncheckedBox<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}

var signalSources: [DispatchSourceSignal] = []

var stopSignals = 0
let signalQueue = DispatchQueue(label: "hark.signals")

func installStopHandlers(_ session: Session, stopOnStdinEOF: Bool) {
    for sig in [SIGINT, SIGTERM] {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
        source.setEventHandler {
            // A second signal means "now": skip finalizing.
            stopSignals += 1
            if stopSignals > 1 { exit(130) }
            session.requestStop()
        }
        source.resume()
        signalSources.append(source)
    }
    Thread.detachNewThread {
        while let line = readLine() {
            switch line.trimmingCharacters(in: .whitespaces) {
            case "pause":
                session.pipeline.setPaused(true)
                Output.status("paused")
            case "resume":
                session.pipeline.setPaused(false)
                Output.status("listening")
            case "stop":
                session.requestStop()
                return
            default:
                continue
            }
        }
        // stdin closed: whoever started us is gone.
        if stopOnStdinEOF { session.requestStop() }
    }
}

@main
struct HarkCapture {
    static func main() async {
        setvbuf(stdout, nil, _IOLBF, 0)
        let options = parse(Array(CommandLine.arguments.dropFirst()))
        do {
            switch options.command {
            case "listen":
                let source: AudioSource = options.source == "mic" ? MicrophoneSource() : SystemAudioSource()
                try await transcribe(options, source: source)
            case "file":
                guard let path = options.path else {
                    throw CaptureError(code: "usage", message: "Usage: hark-capture file <path> [--locale en-US] [--realtime]")
                }
                try await transcribe(options, source: FileSource(path: path, realtime: options.realtime))
            case "locales":
                let supported = await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }.sorted()
                let installed = await SpeechTranscriber.installedLocales.map { $0.identifier(.bcp47) }.sorted()
                Output.emit(["type": "locales", "supported": supported, "installed": installed])
            case "prepare":
                let locale = try await resolveLocale(options.locale)
                try await ensureAssets(makeTranscriber(locale), locale: locale)
                Output.status("ready", ["locale": locale.identifier(.bcp47)])
            default:
                throw CaptureError(code: "usage", message: "Unknown command \(options.command). Use listen, file, locales or prepare.")
            }
            exit(0)
        } catch let error as CaptureError {
            Output.error(error.code, error.message)
            exit(1)
        } catch {
            Output.error("failed", error.localizedDescription)
            exit(1)
        }
    }
}
