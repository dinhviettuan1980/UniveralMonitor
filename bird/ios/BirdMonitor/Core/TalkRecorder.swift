import AVFoundation

/// Push-to-talk recorder: AVAudioEngine input tap → AAC (.m4a) file.
/// Exposes a smoothed input level for the ripple animation.
final class TalkRecorder: @unchecked Sendable {
    enum RecorderError: LocalizedError {
        case permissionDenied
        case tooShort
        var errorDescription: String? {
            switch self {
            case .permissionDenied: return "Chưa cho phép micro. Vào Cài đặt iPhone → BirdMonitor → Micro."
            case .tooShort: return "Giữ nút lâu hơn một chút để nói"
            }
        }
    }

    static let minimumDuration: TimeInterval = 0.4

    private let engine = AVAudioEngine()
    private var file: AVAudioFile?
    private var url: URL?
    private var startedAt: Date?
    private let lock = NSLock()
    private var _level: Float = 0

    var level: Float {
        lock.lock(); defer { lock.unlock() }
        return _level
    }

    static func requestPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    func start() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothA2DP])
        try session.setActive(true)

        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("talk-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: format.sampleRate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 64_000,
        ]
        let file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: format.sampleRate, channels: 1, interleaved: false)!
        let converter = format.channelCount == 1 ? nil : AVAudioConverter(from: format, to: mono)

        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
            guard let self else { return }
            var out = buffer
            if let converter, let converted = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameCapacity) {
                var fed = false
                converter.convert(to: converted, error: nil) { _, status in
                    if fed { status.pointee = .noDataNow; return nil }
                    fed = true
                    status.pointee = .haveData
                    return buffer
                }
                out = converted
            }
            try? file.write(from: out)
            self.updateLevel(out)
        }
        self.file = file
        self.url = url
        engine.prepare()
        try engine.start()
        startedAt = Date()
    }

    /// Stop and return the recording, or throw `.tooShort` for accidental taps.
    /// `keepSession`: leave the audio session active (live sound is playing).
    func stop(keepSession: Bool = false) throws -> URL {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        file = nil // closes and finalizes the m4a
        // Keep the session alive while the live sound is playing.
        if !keepSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        lock.lock(); _level = 0; lock.unlock()
        guard let url, let startedAt else { throw RecorderError.tooShort }
        self.url = nil
        if Date().timeIntervalSince(startedAt) < Self.minimumDuration {
            try? FileManager.default.removeItem(at: url)
            throw RecorderError.tooShort
        }
        return url
    }

    func cancel() {
        if let url = try? stop() { try? FileManager.default.removeItem(at: url) }
    }

    private func updateLevel(_ buffer: AVAudioPCMBuffer) {
        guard let ch = buffer.floatChannelData?[0] else { return }
        let n = Int(buffer.frameLength)
        guard n > 0 else { return }
        var sum: Float = 0
        for i in 0..<n { sum += ch[i] * ch[i] }
        let rms = sqrt(sum / Float(n))
        lock.lock()
        _level = _level * 0.6 + min(1, rms * 6) * 0.4
        lock.unlock()
    }
}
