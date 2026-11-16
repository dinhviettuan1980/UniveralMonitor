import Foundation

/// WebSocket to /ws delivering status, VU levels, playback, alerts and journal
/// entries. Reconnects with exponential backoff until stopped.
@MainActor
final class LiveSocket {
    var onMessage: ((LiveMessage) -> Void)?
    var onConnected: ((Bool) -> Void)?

    private let client: APIClient
    private var task: URLSessionWebSocketTask?
    private var loop: Task<Void, Never>?

    init(client: APIClient) {
        self.client = client
    }

    func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            var attempt = 0
            while !Task.isCancelled {
                guard let self else { return }
                let opened = await self.runOnce()
                attempt = opened ? 0 : attempt + 1
                self.onConnected?(false)
                let delay = min(15.0, 0.5 * pow(2.0, Double(attempt)))
                try? await Task.sleep(for: .seconds(delay))
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        onConnected?(false)
    }

    /// One connection lifetime. Returns whether it ever received a message.
    private func runOnce() async -> Bool {
        guard let req = try? await client.webSocketRequest() else { return false }
        let ws = URLSession.shared.webSocketTask(with: req)
        task = ws
        ws.resume()
        var received = false
        let pinger = Task { [weak ws] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                ws?.sendPing { _ in }
            }
        }
        defer { pinger.cancel() }
        while !Task.isCancelled {
            do {
                let msg = try await ws.receive()
                if !received {
                    received = true
                    onConnected?(true)
                }
                let data: Data
                switch msg {
                case .string(let s): data = Data(s.utf8)
                case .data(let d): data = d
                @unknown default: continue
                }
                if let decoded = try? LiveMessage.decode(data) { onMessage?(decoded) }
            } catch {
                break
            }
        }
        return received
    }
}
