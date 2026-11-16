import UserNotifications

/// Downloads the alert snapshot (payload key `imagePath`, set when the server
/// sends `mutable-content: 1`) and attaches it to the notification.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttempt: UNMutableNotificationContent?
    private var task: Task<Void, Never>?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        self.contentHandler = contentHandler
        let content = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        bestAttempt = content
        guard let path = request.content.userInfo["imagePath"] as? String else {
            contentHandler(content)
            return
        }
        task = Task {
            let settings = ServerSettings.load()
            if settings.isConfigured,
               let data = try? await APIClient(settings: settings, clientName: "ios-notification").data(path, timeout: 20) {
                let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).jpg")
                if (try? data.write(to: url)) != nil,
                   let attachment = try? UNNotificationAttachment(identifier: "snapshot", url: url) {
                    content.attachments = [attachment]
                }
            }
            contentHandler(content)
        }
    }

    /// Called just before the extension's ~30 s budget runs out: deliver what we have.
    override func serviceExtensionTimeWillExpire() {
        task?.cancel()
        if let contentHandler, let bestAttempt { contentHandler(bestAttempt) }
    }
}
