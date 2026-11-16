import Foundation

/// Where the server lives and how to authenticate. URLs live in the App Group's
/// UserDefaults (visible to widget/extension); the token lives in the Keychain.
struct ServerSettings: Equatable, Sendable {
    /// Optional plain-HTTP address on the home network (tried first, faster at home).
    var lanURL: URL?
    /// Public HTTPS address (Tailscale/nginx), used when the LAN address is unreachable.
    var remoteURL: URL?
    /// Optional: servers without API_TOKEN accept every request.
    var token: String?
    /// Set by "Đăng xuất" so the login screen shows even though a default server exists.
    var signedOut = false

    var isConfigured: Bool { (lanURL != nil || remoteURL != nil) && !signedOut }

    private static let lanKey = "server.lanURL"
    private static let remoteKey = "server.remoteURL"
    private static let signedOutKey = "server.signedOut"
    private static let tokenAccount = "api-token"

    static var defaults: UserDefaults {
        if let group = Bundle.main.object(forInfoDictionaryKey: "BirdMonitorAppGroup") as? String,
           !group.isEmpty, !group.hasPrefix("$"), let d = UserDefaults(suiteName: group) {
            return d
        }
        return .standard
    }

    static var defaultRemote: URL? {
        (Bundle.main.object(forInfoDictionaryKey: "BirdMonitorDefaultServer") as? String).flatMap(URL.init(string:))
    }

    static func load() -> ServerSettings {
        #if DEBUG
        // UI testing / simulator: `SIMCTL_CHILD_BIRDMONITOR_SERVER=... xcrun simctl launch ...`
        let env = ProcessInfo.processInfo.environment
        if let server = env["BIRDMONITOR_SERVER"], let token = env["BIRDMONITOR_TOKEN"] {
            return ServerSettings(lanURL: URL(string: server), remoteURL: nil, token: token)
        }
        #endif
        let d = defaults
        return ServerSettings(
            lanURL: d.string(forKey: lanKey).flatMap(URL.init(string:)),
            remoteURL: d.string(forKey: remoteKey).flatMap(URL.init(string:)) ?? defaultRemote,
            token: Keychain.get(tokenAccount),
            signedOut: d.bool(forKey: signedOutKey)
        )
    }

    func save() {
        let d = Self.defaults
        d.set(lanURL?.absoluteString, forKey: Self.lanKey)
        d.set(remoteURL?.absoluteString, forKey: Self.remoteKey)
        d.set(signedOut, forKey: Self.signedOutKey)
        Keychain.set(token, for: Self.tokenAccount)
    }

    /// Normalize user input: trim, add a scheme, drop trailing slashes.
    static func parseURL(_ text: String, defaultScheme: String) -> URL? {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if !s.contains("://") { s = "\(defaultScheme)://\(s)" }
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s), let scheme = url.scheme, ["http", "https"].contains(scheme), url.host != nil else {
            return nil
        }
        return url
    }
}

extension String {
    /// nil for an empty string (optional fields from text inputs).
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
