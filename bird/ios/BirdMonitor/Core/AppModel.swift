import Foundation
import Observation
import OSLog
import UIKit
import WidgetKit

/// App-wide state. One API client and one WebSocket shared by every screen.
private let log = Logger(subsystem: "birdmonitor", category: "app")

@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    private(set) var settings: ServerSettings
    let client: APIClient
    private let socket: LiveSocket

    var status: StatusResponse?
    var playback: PlaybackState?
    var level: (rms: Double, peak: Double)?
    var connected = false
    var sounds: [Sound] = []
    var logs: [LogEntry] = []
    var runtime: RuntimeSettings?
    var toast: Toast?
    var selectedTab: Tab = .live

    enum Tab: Hashable { case live, history, settings, log }

    struct Toast: Identifiable, Equatable {
        let id = UUID()
        var text: String
        var isError: Bool
    }

    private init() {
        let s = ServerSettings.load()
        settings = s
        client = APIClient(settings: s)
        socket = LiveSocket(client: client)
        socket.onConnected = { [weak self] in self?.connected = $0 }
        socket.onMessage = { [weak self] in self?.handle($0) }
    }

    var isConfigured: Bool { settings.isConfigured }

    func save(settings new: ServerSettings) async {
        settings = new
        new.save()
        await client.update(settings: new)
        socket.stop()
        if new.isConfigured { activate() }
        WidgetCenter.shared.reloadAllTimelines()
    }

    func logout() async {
        var s = settings
        s.token = nil
        s.signedOut = true
        await save(settings: s)
        status = nil
    }

    /// App entered the foreground.
    func activate() {
        guard isConfigured else { return }
        socket.start()
        Task { await refresh() }
    }

    /// "Kết nối lại" from the status sheet.
    func reconnect() {
        socket.stop()
        activate()
    }

    /// Re-check the phone now and show the fresh status.
    func checkDevice() async {
        do {
            status = try await client.checkDevice()
            show("Đã kiểm tra lại")
        } catch {
            show(error.localizedDescription, error: true)
        }
    }

    /// App left the foreground: iOS will suspend sockets; close them cleanly.
    func deactivate() {
        socket.stop()
        LiveAudio.shared.stop()
    }

    func refresh() async {
        do {
            async let st = client.status()
            async let snd = client.sounds()
            async let rt = client.settingsDoc()
            let s = try await st
            status = s
            playback = s.playback
            sounds = try await snd
            runtime = try await rt
        } catch {
            log.error("refresh failed: \(error.localizedDescription, privacy: .public)")
            show(error.localizedDescription, error: true)
        }
    }

    func show(_ text: String, error: Bool = false) {
        toast = Toast(text: text, isError: error)
        let id = toast?.id
        Task {
            try? await Task.sleep(for: .seconds(error ? 5 : 2.5))
            if toast?.id == id { toast = nil }
        }
    }

    func play(_ sound: Sound, confirmBirdVideo: Bool = false) async -> APIError? {
        do {
            let item = try await client.playSound(sound.id, confirmBirdVideo: confirmBirdVideo)
            show(item.status == "queued" ? "Đã xếp hàng \"\(sound.name)\"" : "Đang phát \"\(sound.name)\"")
            return nil
        } catch let e as APIError {
            if e.code == "BIRD_VIDEO_WARNING" { return e }
            show(e.localizedDescription, error: true)
            return nil
        } catch {
            show(error.localizedDescription, error: true)
            return nil
        }
    }

    func perform(_ action: @escaping () async throws -> Void, success: String? = nil) {
        Task {
            do {
                try await action()
                if let success { show(success) }
            } catch {
                show(error.localizedDescription, error: true)
            }
        }
    }

    private func handle(_ msg: LiveMessage) {
        switch msg {
        case .status(let s):
            status = s
            playback = s.playback
        case .audioLevel(let rms, let peak):
            level = (rms, peak)
        case .playback(let p):
            playback = p
        case .alert(let a):
            show("\(a.title)", error: a.severity == "critical")
        case .log(let e):
            logs.insert(e, at: 0)
            if logs.count > 300 { logs.removeLast(logs.count - 300) }
        case .unknown:
            break
        }
    }
}
