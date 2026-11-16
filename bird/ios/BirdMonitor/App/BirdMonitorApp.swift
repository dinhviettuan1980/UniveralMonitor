import SwiftUI

@main
struct BirdMonitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = AppModel.shared

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(.crest)
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            switch phase {
            case .active:
                model.activate()
                if model.isConfigured { AppDelegate.requestPushAuthorization() }
            case .background:
                model.deactivate()
            default:
                break
            }
        }
    }
}

extension Color {
    static let crest = Color(red: 0.98, green: 0.80, blue: 0.08)
    static let ink = Color(red: 0.07, green: 0.09, blue: 0.12)
    static let card = Color(red: 0.09, green: 0.13, blue: 0.17)
}
