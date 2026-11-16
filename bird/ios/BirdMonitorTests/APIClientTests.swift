import XCTest
@testable import BirdMonitor

/// URLProtocol stub so APIClient talks to canned responses instead of the network.
final class StubProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, Data, [String: String]))?
    nonisolated(unsafe) static var requests: [URLRequest] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.requests.append(request)
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let (status, body, headers) = handler(request)
        if status == -1 {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let res = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class APIClientTests: XCTestCase {
    private let token = String(repeating: "a", count: 64)
    private var session: URLSession!

    override func setUp() {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        session = URLSession(configuration: config)
        StubProtocol.requests = []
        StubProtocol.handler = nil
    }

    private func client(lan: String? = nil, remote: String? = "https://bird.example") -> APIClient {
        APIClient(settings: ServerSettings(lanURL: lan.flatMap(URL.init(string:)), remoteURL: remote.flatMap(URL.init(string:)), token: token),
                  session: session)
    }

    private let soundsJSON = """
    [{"id":"s1","name":"Huýt sáo","category":"whistle","durationSec":3,"sizeBytes":1000,"createdAt":"2026-10-01T00:00:00Z","containsBirdVideo":false}]
    """

    func testSendsBearerTokenAndClientHeader() async throws {
        StubProtocol.handler = { _ in (200, Data(self.soundsJSON.utf8), ["Content-Type": "application/json"]) }
        let sounds = try await client().sounds()
        XCTAssertEqual(sounds.first?.name, "Huýt sáo")
        let req = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(req.url?.absoluteString, "https://bird.example/api/sounds")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-Client"), "ios")
    }

    func testPrefersLANWhenHealthy() async throws {
        StubProtocol.handler = { req in
            if req.url?.path == "/api/health" { return (200, Data("{\"ok\":true}".utf8), [:]) }
            return (200, Data(self.soundsJSON.utf8), [:])
        }
        _ = try await client(lan: "http://192.168.1.10:8787").sounds()
        XCTAssertEqual(StubProtocol.requests.last?.url?.host, "192.168.1.10")
    }

    func testFallsBackToRemoteWhenLANIsDown() async throws {
        StubProtocol.handler = { req in
            if req.url?.host == "192.168.1.10" { return (-1, Data(), [:]) }
            return (200, Data(self.soundsJSON.utf8), [:])
        }
        _ = try await client(lan: "http://192.168.1.10:8787").sounds()
        XCTAssertEqual(StubProtocol.requests.last?.url?.host, "bird.example")
    }

    func testMapsServerErrors() async {
        StubProtocol.handler = { _ in
            (429, Data(#"{"error":{"code":"QUEUE_FULL","message":"Đang phát, thử lại sau"}}"#.utf8), [:])
        }
        do {
            _ = try await client().playSound("s1")
            XCTFail("expected error")
        } catch let e as APIError {
            XCTAssertEqual(e.code, "QUEUE_FULL")
            XCTAssertEqual(e.errorDescription, "Đang phát, thử lại sau")
        } catch {
            XCTFail("unexpected \(error)")
        }
    }

    func testUnauthorized() async {
        StubProtocol.handler = { _ in (401, Data(), [:]) }
        do {
            _ = try await client().status()
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(error as? APIError, .unauthorized)
        }
    }

    func testNotConfiguredWithoutServer() async {
        let c = APIClient(settings: ServerSettings(lanURL: nil, remoteURL: nil, token: nil), session: session)
        do {
            _ = try await c.status()
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(error as? APIError, .notConfigured)
        }
    }

    func testTokenIsOptional() {
        // Servers without API_TOKEN: a URL alone is enough; signing out still shows login.
        var s = ServerSettings(lanURL: nil, remoteURL: URL(string: "https://x.example"), token: nil)
        XCTAssertTrue(s.isConfigured)
        s.signedOut = true
        XCTAssertFalse(s.isConfigured)
    }

    func testTalkUploadsRawAudio() async throws {
        StubProtocol.handler = { _ in
            (202, Data(#"{"item":{"id":"p1","kind":"talk","label":"Giọng nói","status":"queued","source":"ios","createdAt":"2026-10-01T00:00:00Z"}}"#.utf8), [:])
        }
        let item = try await client().talk(audio: Data(repeating: 1, count: 2048))
        XCTAssertEqual(item.status, "queued")
        let req = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "audio/mp4")
        XCTAssertEqual(req.url?.path, "/api/talk")
    }

    func testURLJoinKeepsQuery() {
        XCTAssertEqual(APIClient.join(URL(string: "https://a.example/")!, "/api/logs?limit=5").absoluteString,
                       "https://a.example/api/logs?limit=5")
    }

    func testDecodesLiveMessages() throws {
        let level = try LiveMessage.decode(Data(#"{"type":"audio_level","rmsDb":-31.5,"peakDb":-12,"at":1}"#.utf8))
        guard case .audioLevel(let rms, let peak) = level else { return XCTFail("wrong case") }
        XCTAssertEqual(rms, -31.5)
        XCTAssertEqual(peak, -12)
        guard case .unknown = try LiveMessage.decode(Data(#"{"type":"future"}"#.utf8)) else { return XCTFail("wrong case") }
    }

    func testParsesUserEnteredURLs() {
        XCTAssertEqual(ServerSettings.parseURL(" birdapi.example.com/ ", defaultScheme: "https")?.absoluteString, "https://birdapi.example.com")
        XCTAssertEqual(ServerSettings.parseURL("192.168.1.10:8787", defaultScheme: "http")?.absoluteString, "http://192.168.1.10:8787")
        XCTAssertNil(ServerSettings.parseURL("ftp://x", defaultScheme: "https"))
        XCTAssertNil(ServerSettings.parseURL("", defaultScheme: "https"))
    }
}
