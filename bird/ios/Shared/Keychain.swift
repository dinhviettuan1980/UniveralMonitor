import Foundation
import Security

/// Minimal Keychain wrapper for the API token, shared with the widget and the
/// notification service extension through a keychain access group.
enum Keychain {
    private static let service = "birdmonitor.api"

    /// Access group from Info.plist; nil when signing did not provide a team prefix
    /// (simulator builds without a team), in which case the default group is used.
    private static var accessGroup: String? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "BirdMonitorKeychainGroup") as? String,
              !g.isEmpty, !g.hasPrefix("$"), g.contains(".") , g.split(separator: ".").first?.count == 10
        else { return nil }
        return g
    }

    private static func query(_ account: String, group: String?) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    static func set(_ value: String?, for account: String) {
        for group in [accessGroup, nil] {
            let q = query(account, group: group)
            SecItemDelete(q as CFDictionary)
            guard let value else { continue }
            var add = q
            add[kSecValueData as String] = Data(value.utf8)
            // Readable by the widget/extension while the phone is locked (after first unlock).
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
            if SecItemAdd(add as CFDictionary, nil) == errSecSuccess { return }
        }
    }

    static func get(_ account: String) -> String? {
        for group in [accessGroup, nil] {
            var q = query(account, group: group)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            if SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data {
                return String(data: data, encoding: .utf8)
            }
        }
        return nil
    }
}
