import AVFoundation
import CoreImage
import Observation
import UIKit

/// Video call to the bird: the front camera (JPEG, ~8 fps) and the microphone
/// (16 kHz PCM) go over /ws?role=call to the server, which shows and plays
/// them on the phone by the cage. The bird is watched through the normal live
/// stream. After 19:00 the server takes voice only (the cage screen stays dark).
@MainActor
@Observable
final class VideoCall {
    enum Phase: Equatable { case idle, connecting, live, ended }

    private(set) var phase: Phase = .idle
    /// The server shows the picture (false after 19:00: voice only).
    private(set) var videoOn = false
    private(set) var message: String?
    var muted = false {
        didSet { media.muted = muted }
    }

    let media = CallMedia()
    private var task: URLSessionWebSocketTask?
    private var receiver: Task<Void, Never>?

    func start(client: APIClient) {
        guard phase != .connecting && phase != .live else { return }
        phase = .connecting
        message = nil
        Task {
            guard await TalkRecorder.requestPermission() else {
                end("Chưa cho phép micro. Vào Cài đặt iPhone → BirdMonitor → Micro.")
                return
            }
            let camera = await AVCaptureDevice.requestAccess(for: .video)
            do {
                let ws = URLSession.shared.webSocketTask(with: try await client.callWebSocketRequest())
                ws.maximumMessageSize = 1 << 20
                task = ws
                ws.resume()
                media.send = { [weak ws] data in ws?.send(.data(data)) { _ in } }
                receiver = Task { await self.receive(ws, camera: camera) }
            } catch {
                end(error.localizedDescription)
            }
        }
    }

    func stop() {
        end(nil)
    }

    private func receive(_ ws: URLSessionWebSocketTask, camera: Bool) async {
        while !Task.isCancelled {
            guard let msg = try? await ws.receive() else {
                if phase != .ended { end(phase == .live ? "Mất kết nối" : "Không kết nối được server") }
                return
            }
            guard case .string(let text) = msg,
                  let obj = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  let type = obj["type"] as? String else { continue }
            if type == "ready" {
                videoOn = (obj["video"] as? Bool ?? false) && camera
                do {
                    try media.start(video: videoOn)
                    phase = .live
                    if !camera { message = "Chưa cho phép camera: bé chỉ nghe tiếng bạn" }
                    else if !videoOn { message = "Sau 19:00 màn hình ở nhà tắt: bé chỉ nghe tiếng bạn" }
                } catch {
                    end("Không mở được micro/camera: \(error.localizedDescription)")
                }
            } else if type == "ended" {
                end(obj["reason"] as? String)
                return
            }
        }
    }

    private func end(_ reason: String?) {
        media.stop()
        receiver?.cancel()
        receiver = nil
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        phase = .ended
        message = reason
    }
}

/// Camera + microphone capture for a call, off the main thread. Frames are
/// prefixed with 1 (JPEG) or 2 (PCM s16le 16 kHz mono) as the server expects.
final class CallMedia: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    static let frameJPEG: UInt8 = 1
    static let framePCM: UInt8 = 2
    static let sampleRate = 16_000.0
    static let fps = 8.0

    let session = AVCaptureSession()
    var send: (@Sendable (Data) -> Void)?
    var muted = false

    private let engine = AVAudioEngine()
    private let videoQueue = DispatchQueue(label: "call.video")
    private let ciContext = CIContext()
    private var lastFrame = CFAbsoluteTime(0)
    private var configured = false

    func start(video: Bool) throws {
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.playAndRecord, mode: .videoChat, options: [.defaultToSpeaker, .allowBluetooth])
        try audio.setActive(true)
        try startAudio()
        if video { startVideo() }
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        let session = self.session
        videoQueue.async { if session.isRunning { session.stopRunning() } }
        send = nil
    }

    // MARK: audio

    private func startAudio() throws {
        let input = engine.inputNode
        // Echo cancellation: the bird's live sound may be playing on this iPhone.
        try? input.setVoiceProcessingEnabled(true)
        let inFormat = input.outputFormat(forBus: 0)
        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.sampleRate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: inFormat, to: outFormat) else {
            throw NSError(domain: "call", code: 1, userInfo: [NSLocalizedDescriptionKey: "định dạng micro không hỗ trợ"])
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: inFormat) { [weak self] buffer, _ in
            guard let self, let send = self.send else { return }
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * Self.sampleRate / inFormat.sampleRate) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
            var fed = false
            converter.convert(to: out, error: nil) { _, status in
                if fed { status.pointee = .noDataNow; return nil }
                fed = true
                status.pointee = .haveData
                return buffer
            }
            let n = Int(out.frameLength)
            guard n > 0, let samples = out.int16ChannelData?[0] else { return }
            var data = Data(capacity: 1 + n * 2)
            data.append(Self.framePCM)
            if self.muted {
                data.append(Data(count: n * 2))
            } else {
                data.append(UnsafeBufferPointer(start: samples, count: n))
            }
            send(data)
        }
        engine.prepare()
        try engine.start()
    }

    // MARK: video

    private func startVideo() {
        videoQueue.async { [self] in
            if !configured {
                configured = true
                session.beginConfiguration()
                session.sessionPreset = .vga640x480
                if let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front),
                   let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input) {
                    session.addInput(input)
                }
                let output = AVCaptureVideoDataOutput()
                output.alwaysDiscardsLateVideoFrames = true
                output.setSampleBufferDelegate(self, queue: videoQueue)
                if session.canAddOutput(output) { session.addOutput(output) }
                if let conn = output.connection(with: .video) {
                    // Upright portrait, mirrored like a selfie.
                    if conn.isVideoRotationAngleSupported(90) { conn.videoRotationAngle = 90 }
                    if conn.isVideoMirroringSupported { conn.isVideoMirrored = true }
                }
                session.commitConfiguration()
            }
            if !session.isRunning { session.startRunning() }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let now = CFAbsoluteTimeGetCurrent()
        guard let send, now - lastFrame >= 1 / Self.fps,
              let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        lastFrame = now
        let image = CIImage(cvPixelBuffer: pixels)
        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let jpeg = ciContext.jpegRepresentation(
                  of: image, colorSpace: colorSpace,
                  options: [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.5])
        else { return }
        var data = Data(capacity: jpeg.count + 1)
        data.append(Self.frameJPEG)
        data.append(jpeg)
        send(data)
    }
}
