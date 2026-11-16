import AVFoundation
import Observation

/// Live sound from the phone's microphone: plays the server's endless MP3 stream
/// (/api/audio.mp3) and reconnects when it ends or fails. Foreground only.
@MainActor
@Observable
final class LiveAudio {
    static let shared = LiveAudio()

    enum State { case off, loading, playing, error }
    private(set) var state: State = .off
    var isListening: Bool { state != .off }

    private var player: AVPlayer?
    private var observers: [NSObjectProtocol] = []
    private var statusObservation: NSKeyValueObservation?
    private var client: APIClient?

    func toggle(client: APIClient) {
        if isListening { stop() } else { start(client: client) }
    }

    func start(client: APIClient) {
        self.client = client
        state = .loading
        Task {
            do {
                let session = AVAudioSession.sharedInstance()
                // Same category as push-to-talk, so talking does not cut the sound off.
                try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
                try session.setActive(true)
                let url = try await client.mediaURL("/api/audio?format=mp3&n=\(Int(Date().timeIntervalSince1970))")
                guard state != .off else { return }
                play(url)
            } catch {
                state = .error
            }
        }
    }

    func stop() {
        state = .off
        teardown()
    }

    private func play(_ url: URL) {
        teardown()
        let item = AVPlayerItem(url: url)
        item.preferredForwardBufferDuration = 1
        let player = AVPlayer(playerItem: item)
        player.automaticallyWaitsToMinimizeStalling = false
        self.player = player
        statusObservation = player.observe(\.timeControlStatus) { [weak self] p, _ in
            let status = p.timeControlStatus
            Task { @MainActor in
                guard let self, self.state != .off else { return }
                self.state = status == .playing ? .playing : .loading
            }
        }
        for name in [AVPlayerItem.didPlayToEndTimeNotification, AVPlayerItem.failedToPlayToEndTimeNotification] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: item, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.retry() }
            })
        }
        player.play()
    }

    /// Stream ended (server restart, phone hiccup): reconnect while still listening.
    private func retry() {
        guard state != .off, let client else { return }
        state = .loading
        Task {
            try? await Task.sleep(for: .seconds(3))
            if state != .off { start(client: client) }
        }
    }

    private func teardown() {
        player?.pause()
        player = nil
        statusObservation = nil
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
    }
}
