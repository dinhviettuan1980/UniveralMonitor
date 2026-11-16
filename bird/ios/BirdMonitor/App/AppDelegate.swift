import UIKit
import UserNotifications

/// Notification categories and actions. Identifiers must match the server's
/// AlertInput.category (server/src/notify/types.ts).
enum NotificationIDs {
    static let contactCall = "CONTACT_CALL"
    static let nightFright = "NIGHT_FRIGHT"
    static let generic = "GENERIC"
    static let whistle = "WHISTLE"
    static let lightOn = "LIGHT_ON"
    static let view = "VIEW"
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        registerCategories(center)
        return true
    }

    private func registerCategories(_ center: UNUserNotificationCenter) {
        // No .foreground option: the action runs in the background, straight from
        // the lock screen, without opening the app.
        let whistle = UNNotificationAction(identifier: NotificationIDs.whistle, title: "🎵 Phát tiếng huýt sáo", options: [])
        let lightOn = UNNotificationAction(identifier: NotificationIDs.lightOn, title: "💡 Bật đèn ngủ", options: [])
        let view = UNNotificationAction(identifier: NotificationIDs.view, title: "Xem", options: [.foreground])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: NotificationIDs.contactCall, actions: [whistle, view], intentIdentifiers: []),
            UNNotificationCategory(identifier: NotificationIDs.nightFright, actions: [lightOn, view], intentIdentifiers: []),
            UNNotificationCategory(identifier: NotificationIDs.generic, actions: [view], intentIdentifiers: []),
        ])
    }

    /// Ask for permission (including time-sensitive delivery) and register with APNs.
    static func requestPushAuthorization() {
        Task {
            let granted = (try? await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound, .badge, .timeSensitive])) ?? false
            guard granted else { return }
            await MainActor.run { UIApplication.shared.registerForRemoteNotifications() }
        }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        #if DEBUG
        let sandbox = true
        #else
        let sandbox = false
        #endif
        Task {
            do {
                try await AppModel.shared.client.registerDevice(token: token, name: UIDevice.current.name, sandbox: sandbox)
            } catch {
                await MainActor.run { AppModel.shared.show("Không đăng ký được thông báo: \(error.localizedDescription)", error: true) }
            }
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // Simulator without APNs or missing entitlement; not fatal.
        print("APNs registration failed: \(error)")
    }

    // Show banners even when the app is open.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async
        -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let client = await AppModel.shared.client
        switch response.actionIdentifier {
        case NotificationIDs.whistle:
            _ = try? await client.whistle()
        case NotificationIDs.lightOn:
            _ = try? await client.setLight(true)
        default:
            await MainActor.run { AppModel.shared.selectedTab = .live }
        }
    }
}
