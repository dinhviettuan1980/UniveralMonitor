import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        Group {
            if model.isConfigured {
                TabView(selection: $model.selectedTab) {
                    NavigationStack { LiveView() }
                        .tabItem { Label("Trực tiếp", systemImage: "bird") }
                        .tag(AppModel.Tab.live)
                    NavigationStack { HistoryView() }
                        .tabItem { Label("Lịch sử", systemImage: "film.stack") }
                        .tag(AppModel.Tab.history)
                    NavigationStack { SettingsView() }
                        .tabItem { Label("Cài đặt", systemImage: "gearshape") }
                        .tag(AppModel.Tab.settings)
                    NavigationStack { LogView() }
                        .tabItem { Label("Nhật ký", systemImage: "list.bullet.rectangle") }
                        .tag(AppModel.Tab.log)
                }
            } else {
                LoginView()
            }
        }
        .overlay(alignment: .bottom) {
            if let toast = model.toast {
                Text(toast.text)
                    .font(.subheadline)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(toast.isError ? Color.red : Color(white: 0.22), in: Capsule())
                    .foregroundStyle(.white)
                    .padding(.bottom, 90)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .id(toast.id)
            }
        }
        .animation(.spring(duration: 0.3), value: model.toast)
        // Connect as soon as the UI exists; scenePhase can stay .inactive behind
        // a system alert (e.g. the notification permission prompt).
        .task { model.activate() }
    }
}

struct LoginView: View {
    @Environment(AppModel.self) private var model
    @State private var remote = ServerSettings.load().remoteURL?.absoluteString ?? ""
    @State private var lan = ServerSettings.load().lanURL?.absoluteString ?? ""
    @State private var token = ""
    @State private var checking = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: 6) {
                        Text("🐦").font(.system(size: 56))
                        Text("BirdMonitor").font(.title2.bold())
                        Text("Kết nối tới server BirdMonitor").foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
                Section("Server") {
                    TextField("https://birdapi.tuandv.id.vn", text: $remote)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    TextField("LAN (tuỳ chọn), vd 192.168.1.10:8787", text: $lan)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                }
                Section {
                    SecureField("API token (tuỳ chọn)", text: $token)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text("Token")
                } footer: {
                    Text("Để trống nếu server không đặt API_TOKEN. Nếu có, token được lưu trong Keychain.")
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Button {
                        Task { await connect() }
                    } label: {
                        HStack {
                            Spacer()
                            if checking { ProgressView() } else { Text("Kết nối").bold() }
                            Spacer()
                        }
                    }
                    .disabled(checking || (remote.isEmpty && lan.isEmpty))
                }
            }
            .navigationTitle("Đăng nhập")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    private func connect() async {
        checking = true
        defer { checking = false }
        error = nil
        let candidate = ServerSettings(
            lanURL: ServerSettings.parseURL(lan, defaultScheme: "http"),
            remoteURL: ServerSettings.parseURL(remote, defaultScheme: "https"),
            token: token.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        )
        guard candidate.lanURL != nil || candidate.remoteURL != nil else {
            error = "Nhập ít nhất một địa chỉ server"
            return
        }
        let probe = APIClient(settings: candidate)
        do {
            _ = try await probe.status()
            await model.save(settings: candidate)
            AppDelegate.requestPushAuthorization()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
