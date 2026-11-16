import UIKit

/// Streams MJPEG from the server with URLSession's streaming delegate and hands
/// decoded frames to `onFrame` on the main thread. Reconnects with backoff; the
/// owner stops it when the app leaves the foreground (iOS suspends sockets anyway).
final class MJPEGStream: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    enum State: Equatable {
        case idle, connecting, streaming, failed(String)
    }

    var onFrame: ((UIImage) -> Void)?
    var onState: ((State) -> Void)?

    private let client: APIClient
    private let fps: Int
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var parser = MJPEGParser(boundary: nil)
    private var running = false
    private var attempt = 0
    private var retryWork: DispatchWorkItem?
    private let queue = DispatchQueue(label: "birdmonitor.mjpeg")
    private var decoding = false

    init(client: APIClient, fps: Int = 15) {
        self.client = client
        self.fps = fps
    }

    func start() {
        queue.async { [self] in
            guard !running else { return }
            running = true
            attempt = 0
            connect()
        }
    }

    func stop() {
        queue.async { [self] in
            running = false
            retryWork?.cancel()
            task?.cancel()
            task = nil
            session?.invalidateAndCancel()
            session = nil
            report(.idle)
        }
    }

    private func connect() {
        guard running else { return }
        report(.connecting)
        Task {
            do {
                var req = try await client.authorizedRequest("/api/stream?fps=\(fps)", timeout: 15)
                req.cachePolicy = .reloadIgnoringLocalCacheData
                queue.async { [self] in
                    guard running else { return }
                    let config = URLSessionConfiguration.default
                    config.timeoutIntervalForRequest = 15 // per-read idle timeout → detects stalls
                    config.timeoutIntervalForResource = 24 * 3600
                    config.requestCachePolicy = .reloadIgnoringLocalCacheData
                    let opQueue = OperationQueue()
                    opQueue.underlyingQueue = queue
                    opQueue.maxConcurrentOperationCount = 1
                    session = URLSession(configuration: config, delegate: self, delegateQueue: opQueue)
                    task = session?.dataTask(with: req)
                    task?.resume()
                }
            } catch {
                queue.async { [self] in scheduleRetry(error.localizedDescription) }
            }
        }
    }

    private func scheduleRetry(_ reason: String) {
        guard running else { return }
        report(.failed(reason))
        session?.invalidateAndCancel()
        session = nil
        task = nil
        let delay = min(15.0, 0.5 * pow(2.0, Double(attempt)))
        attempt += 1
        let work = DispatchWorkItem { [weak self] in self?.connect() }
        retryWork = work
        queue.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func report(_ state: State) {
        let cb = onState
        DispatchQueue.main.async { cb?(state) }
    }

    // MARK: URLSessionDataDelegate (called on `queue`)

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            completionHandler(.cancel)
            scheduleRetry(code == 401 ? "Token không hợp lệ" : "HTTP \(code)")
            return
        }
        parser = MJPEGParser(boundary: MJPEGParser.boundary(fromContentType: http.value(forHTTPHeaderField: "Content-Type")))
        attempt = 0
        report(.streaming)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let last = parser.append(data).last else { return }
        // Decode only the newest frame and skip while a decode is in flight:
        // a slow device drops frames instead of queueing them.
        guard !decoding else { return }
        decoding = true
        let cb = onFrame
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let image = UIImage(data: last)?.preparingForDisplay()
            DispatchQueue.main.async {
                if let image { cb?(image) }
            }
            self?.queue.async { self?.decoding = false }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard running, task === self.task else { return }
        scheduleRetry(error?.localizedDescription ?? "luồng video kết thúc")
    }
}
