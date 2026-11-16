import Foundation

enum APIError: LocalizedError, Equatable {
    case notConfigured
    case unreachable(String)
    case unauthorized
    case server(status: Int, code: String, message: String)
    case decoding(String)

    var errorDescription: String? {
        switch self {
        case .notConfigured: return "Chưa cấu hình server và token"
        case .unreachable(let m): return "Không kết nối được server: \(m)"
        case .unauthorized: return "Token không hợp lệ"
        case .server(_, _, let message): return message
        case .decoding(let m): return "Dữ liệu từ server không hợp lệ: \(m)"
        }
    }

    var code: String? {
        if case .server(_, let code, _) = self { return code }
        return nil
    }
}

/// HTTP client for the BirdMonitor API. Tries the LAN address first (short
/// timeout) and falls back to the remote HTTPS address; the winner is cached
/// for a minute so normal calls do not pay the probe.
actor APIClient {
    private let session: URLSession
    private var settings: ServerSettings
    private var resolved: (url: URL, at: Date)?
    private let clientName: String

    init(settings: ServerSettings, session: URLSession = .shared, clientName: String = "ios") {
        self.settings = settings
        self.session = session
        self.clientName = clientName
    }

    func update(settings: ServerSettings) {
        self.settings = settings
        resolved = nil
    }

    var currentSettings: ServerSettings { settings }

    // MARK: - Base URL resolution

    func baseURL() async throws -> URL {
        if let r = resolved, Date().timeIntervalSince(r.at) < 60 { return r.url }
        guard settings.isConfigured else { throw APIError.notConfigured }
        var lastError = "không có địa chỉ"
        if let lan = settings.lanURL {
            if await probe(lan, timeout: 1.5) {
                resolved = (lan, Date())
                return lan
            }
            lastError = "LAN \(lan.host ?? "") không trả lời"
        }
        if let remote = settings.remoteURL {
            resolved = (remote, Date())
            return remote
        }
        throw APIError.unreachable(lastError)
    }

    /// Forget the cached base URL (network changed, request failed).
    func invalidateBase() {
        resolved = nil
    }

    private func probe(_ base: URL, timeout: TimeInterval) async -> Bool {
        var req = URLRequest(url: base.appending(path: "api/health"))
        req.timeoutInterval = timeout
        guard let (_, res) = try? await session.data(for: req), let http = res as? HTTPURLResponse else { return false }
        return http.statusCode == 200
    }

    // MARK: - Requests

    func authorizedRequest(_ path: String, method: String = "GET", timeout: TimeInterval = 20) async throws -> URLRequest {
        let base = try await baseURL()
        var req = URLRequest(url: Self.join(base, path))
        req.httpMethod = method
        req.timeoutInterval = timeout
        if let token = settings.token, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        req.setValue(clientName, forHTTPHeaderField: "X-Client")
        return req
    }

    /// Join "https://host" + "/api/x?y=1" without percent-encoding the query.
    static func join(_ base: URL, _ path: String) -> URL {
        let b = base.absoluteString.hasSuffix("/") ? String(base.absoluteString.dropLast()) : base.absoluteString
        let p = path.hasPrefix("/") ? path : "/" + path
        return URL(string: b + p)!
    }

    func send(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, res) = try await session.data(for: req)
            guard let http = res as? HTTPURLResponse else { throw APIError.unreachable("không phải HTTP") }
            if http.statusCode == 401 { throw APIError.unauthorized }
            guard (200..<300).contains(http.statusCode) else {
                if let body = try? JSONDecoder().decode(APIErrorBody.self, from: data) {
                    throw APIError.server(status: http.statusCode, code: body.error.code, message: body.error.message)
                }
                throw APIError.server(status: http.statusCode, code: "HTTP_\(http.statusCode)", message: "Lỗi HTTP \(http.statusCode)")
            }
            return (data, http)
        } catch let e as APIError {
            throw e
        } catch {
            invalidateBase()
            throw APIError.unreachable(error.localizedDescription)
        }
    }

    func get<T: Decodable>(_ path: String, as type: T.Type = T.self) async throws -> T {
        let (data, _) = try await send(try await authorizedRequest(path))
        return try decode(data)
    }

    func post<T: Decodable>(_ path: String, json: [String: Any] = [:], timeout: TimeInterval = 20, as type: T.Type = T.self) async throws -> T {
        var req = try await authorizedRequest(path, method: "POST", timeout: timeout)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: json)
        let (data, _) = try await send(req)
        return try decode(data)
    }

    func patch<T: Decodable>(_ path: String, json: [String: Any], as type: T.Type = T.self) async throws -> T {
        var req = try await authorizedRequest(path, method: "PATCH")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: json)
        let (data, _) = try await send(req)
        return try decode(data)
    }

    func data(_ path: String, timeout: TimeInterval = 20) async throws -> Data {
        try await send(try await authorizedRequest(path, timeout: timeout)).0
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }

    // MARK: - Endpoints

    func status() async throws -> StatusResponse { try await get("/api/status") }

    /// Ask the server to re-check the phone now; returns fresh status.
    func checkDevice() async throws -> StatusResponse { try await post("/api/device/check", timeout: 40) }

    func focus() async throws {
        struct R: Decodable { var ok: Bool }
        let _: R = try await post("/api/camera/focus")
    }
    func snapshot() async throws -> Data { try await data("/api/snapshot") }
    func sounds() async throws -> [Sound] { try await get("/api/sounds") }
    func logs(limit: Int = 200) async throws -> [LogEntry] { try await get("/api/logs?limit=\(limit)") }
    func settingsDoc() async throws -> RuntimeSettings { try await get("/api/settings") }
    func timelapse() async throws -> [TimelapseDay] { try await get("/api/timelapse") }
    func recordings() async throws -> RecordingsResponse { try await get("/api/recordings") }
    func mediaToken() async throws -> MediaToken { try await post("/api/auth/media-token") }

    func playSound(_ id: String, confirmBirdVideo: Bool = false) async throws -> PlaybackItem {
        let body: [String: Any] = confirmBirdVideo ? ["confirmBirdVideo": true] : [:]
        return try await post("/api/sounds/\(id)/play", json: body, as: PlaybackAccepted.self).item
    }

    func whistle() async throws -> PlaybackItem {
        try await post("/api/actions/whistle", as: PlaybackAccepted.self).item
    }

    func stopPlayback() async throws {
        struct Ok: Decodable {}
        _ = try await post("/api/playback/stop", as: Ok.self)
    }

    func setLight(_ on: Bool) async throws -> LightStatus {
        try await post("/api/light", json: ["on": on])
    }

    func training() async throws -> TrainingOverview { try await get("/api/training") }
    func whistles() async throws -> WhistlesOverview { try await get("/api/whistles") }
    func reactions() async throws -> ReactionsOverview { try await get("/api/reactions") }
    func soundImports() async throws -> [SoundImport] { try await get("/api/sounds/imports") }

    func importSound(url: String, name: String?, video: Bool, noBirds: Bool, maxMin: Int) async throws -> SoundImport {
        var body: [String: Any] = ["url": url, "video": video, "category": video ? "other" : "ambient", "maxMin": maxMin]
        if let name, !name.isEmpty { body["name"] = name }
        if video { body["noBirds"] = noBirds }
        return try await post("/api/sounds/import", json: body)
    }

    func setScreen(_ on: Bool, minutes: Int = 15) async throws -> (started: Bool, reason: String?) {
        struct R: Decodable { var started: Bool; var reason: String? }
        let r: R = try await post("/api/screen", json: ["on": on, "minutes": minutes])
        return (r.started, r.reason)
    }

    /// WebSocket for a video call (/ws?role=call), authenticated like every request.
    func callWebSocketRequest() async throws -> URLRequest {
        var req = try await authorizedRequest("/ws?role=call")
        var comps = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!
        comps.scheme = comps.scheme == "https" ? "wss" : "ws"
        req.url = comps.url
        return req
    }

    func runTraining() async throws {
        struct R: Decodable { var started: Bool }
        let _: R = try await post("/api/training/run")
    }

    /// Curriculum: +1 = "bé đã thuộc", -1 = previous phrase.
    func trainingAdvance(_ delta: Int) async throws {
        struct R: Decodable { var stage: Int }
        let _: R = try await post("/api/training/advance", json: ["delta": delta])
    }

    func stopTraining() async throws {
        struct R: Decodable { var ok: Bool }
        let _: R = try await post("/api/training/stop")
    }

    /// Phone camera zoom (100 = 1x … 800 = 8x); true when zones should be redrawn.
    func setZoom(_ zoom: Int) async throws -> (zoom: Int, zonesNeedRedraw: Bool) {
        struct R: Decodable { var zoom: Int; var zonesNeedRedraw: Bool }
        let r: R = try await post("/api/camera/zoom", json: ["zoom": zoom])
        return (r.zoom, r.zonesNeedRedraw)
    }

    /// Switch front/back camera; the server remembers the choice.
    func setCameraFacing(_ facing: String) async throws {
        struct R: Decodable { var facing: String }
        let _: R = try await post("/api/camera/facing", json: ["facing": facing])
    }

    /// Background-music switch; resumes immediately inside a scheduled music block.
    func setAmbient(_ on: Bool) async throws -> AmbientStatus {
        try await post("/api/ambient", json: ["on": on])
    }

    func clip(seconds: Int) async throws -> MediaFile {
        struct ClipResponse: Decodable { var name: String; var path: String; var durationSec: Double }
        let r: ClipResponse = try await post("/api/clip", json: ["seconds": seconds], timeout: 180)
        return MediaFile(name: r.name, path: r.path, sizeBytes: 0, createdAt: ISO8601DateFormatter().string(from: Date()), durationSec: r.durationSec)
    }

    /// Upload a push-to-talk recording (AAC in MP4) as the raw request body.
    func talk(audio: Data, mimeType: String = "audio/mp4") async throws -> PlaybackItem {
        var req = try await authorizedRequest("/api/talk", method: "POST", timeout: 60)
        req.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        let (data, _) = try await send(URLRequest(copying: req, body: audio))
        return try (decode(data) as PlaybackAccepted).item
    }

    func registerDevice(token: String, name: String, sandbox: Bool) async throws {
        struct R: Decodable { var ok: Bool }
        _ = try await post("/api/devices/register", json: [
            "token": token, "name": name, "environment": sandbox ? "sandbox" : "production",
        ], as: R.self)
    }

    func testPush() async throws -> Int {
        struct R: Decodable { var delivered: Int }
        return try await post("/api/devices/test", as: R.self).delivered
    }

    func highlights() async throws -> [Highlight] { try await get("/api/highlights") }

    func activityToday() async throws -> ActivityDay { try await get("/api/activity") }

    /// The same daily summary text Telegram gets at 20:00.
    func report() async throws -> String {
        struct R: Decodable { var text: String }
        return try await get("/api/report", as: R.self).text
    }

    func activityHistory(days: Int = 30) async throws -> [DaySummary] {
        try await get("/api/activity/history?days=\(days)")
    }

    /// Switch the phone charger plug by hand; auto charging waits `holdMinutes`.
    func charger(on: Bool, holdMinutes: Int = 120) async throws {
        _ = try await post("/api/charger", json: ["on": on, "holdMinutes": holdMinutes], as: ChargerStatus.self)
    }

    func patchSettings(_ patch: [String: Any]) async throws -> RuntimeSettings {
        try await self.patch("/api/settings", json: patch)
    }

    func calibrate() async throws -> [String: Double] {
        struct R: Decodable { var noiseFloorDb: Double; var p95Db: Double; var suggestedThresholdDb: Double }
        let r: R = try await post("/api/calibrate", json: ["apply": false], timeout: 120)
        return ["noiseFloorDb": r.noiseFloorDb, "p95Db": r.p95Db, "suggestedThresholdDb": r.suggestedThresholdDb]
    }

    /// URL with a media token for AVPlayer (which cannot send our auth header).
    func mediaURL(_ path: String) async throws -> URL {
        let base = try await baseURL()
        let token = try await mediaToken().token
        let sep = path.contains("?") ? "&" : "?"
        return Self.join(base, "\(path)\(sep)t=\(token)")
    }

    /// WebSocket request (Authorization header is allowed on URLSessionWebSocketTask).
    func webSocketRequest() async throws -> URLRequest {
        var req = try await authorizedRequest("/ws")
        var comps = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!
        comps.scheme = comps.scheme == "https" ? "wss" : "ws"
        req.url = comps.url
        return req
    }
}

extension URLRequest {
    init(copying other: URLRequest, body: Data) {
        self = other
        self.httpBody = body
    }
}
