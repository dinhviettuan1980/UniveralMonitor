import AVFoundation
import SwiftUI

/// Full-screen video call: the bird's live picture, your own camera small in a
/// corner, mute / listen / hang up.
struct CallView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var call = VideoCall()
    private var listen: LiveAudio { LiveAudio.shared }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            VStack(spacing: 12) {
                LiveVideoCard()
                    .frame(maxHeight: .infinity)
                status
                controls
            }
            .padding()
            if call.phase == .live && call.videoOn {
                VStack {
                    HStack {
                        Spacer()
                        CallPreview(session: call.media.session)
                            .frame(width: 96, height: 128)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                            .overlay(RoundedRectangle(cornerRadius: 12).stroke(.white.opacity(0.4)))
                    }
                    Spacer()
                }
                .padding(28)
            }
        }
        .onAppear {
            call.start(client: model.client)
            // Hear the bird during the call.
            if !listen.isListening { listen.start(client: model.client) }
            UIApplication.shared.isIdleTimerDisabled = true
        }
        .onDisappear {
            call.stop()
            UIApplication.shared.isIdleTimerDisabled = false
        }
        .preferredColorScheme(.dark)
    }

    private var status: some View {
        VStack(spacing: 4) {
            Text(call.phase == .connecting ? "Đang gọi…"
                 : call.phase == .live ? (call.videoOn ? "📞 Bé đang nhìn thấy bạn" : "📞 Bé đang nghe bạn")
                 : "Đã kết thúc")
                .font(.headline)
            if let m = call.message {
                Text(m).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            if call.phase == .live {
                Text("Tiếng của bé về chậm vài giây. Nói chậm, gọi tên bé; cuối buổi chào tạm biệt giống nhau mỗi lần.")
                    .font(.caption2).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
        }
    }

    private var controls: some View {
        HStack(spacing: 28) {
            CallButton(icon: call.muted ? "mic.slash.fill" : "mic.fill", label: call.muted ? "Bật micro" : "Tắt micro",
                       tint: call.muted ? .orange : .gray) { call.muted.toggle() }
                .disabled(call.phase != .live)
            CallButton(icon: listen.isListening ? "speaker.wave.2.fill" : "speaker.slash.fill",
                       label: listen.isListening ? "Đang nghe bé" : "Nghe bé", tint: .gray) {
                listen.toggle(client: model.client)
            }
            CallButton(icon: "phone.down.fill", label: call.phase == .ended ? "Đóng" : "Kết thúc", tint: .red) {
                call.stop()
                dismiss()
            }
        }
        .padding(.bottom, 8)
    }
}

private struct CallButton: View {
    var icon: String
    var label: String
    var tint: Color
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 24, weight: .semibold))
                    .frame(width: 64, height: 64)
                    .background(tint.opacity(tint == .gray ? 0.35 : 0.9), in: Circle())
                    .foregroundStyle(.white)
                Text(label).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.plain)
    }
}

/// Add a sound (nature sounds for ambient music) or a nature video from a YouTube link.
struct YouTubeImportView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var url = ""
    @State private var name = ""
    @State private var video = false
    @State private var noBirds = false
    @State private var maxMin = 30
    @State private var jobs: [SoundImport] = []
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://www.youtube.com/watch?v=…", text: $url)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("Tên (để trống = tên video)", text: $name)
                    Picker("Lấy", selection: $video) {
                        Text("🌿 Chỉ tiếng (nhạc nền)").tag(false)
                        Text("📺 Cả hình (chiếu cho bé)").tag(true)
                    }
                    if video {
                        Toggle("Tôi đã xem: không có chim trong video", isOn: $noBirds)
                    }
                    Stepper("Lấy tối đa \(maxMin) phút", value: $maxMin, in: 5...120, step: 5)
                } footer: {
                    Text("Nên chọn âm thanh rừng/suối nhẹ, video cá bơi, rừng, suối. Tránh video có chim săn mồi (diều, cú) và video vẹt. Chỉ video đánh dấu \"không có chim\" mới được chiếu tự động (không tiếng, ≤ 30 phút/ngày).")
                }
                Section {
                    Button(busy ? "Đang gửi…" : "Tải về") { submit() }
                        .disabled(url.trimmingCharacters(in: .whitespaces).isEmpty || busy)
                }
                if !jobs.isEmpty {
                    Section("Gần đây") {
                        ForEach(jobs.prefix(5)) { j in
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(icon(j.status)) \(j.name)").font(.subheadline)
                                if let e = j.error { Text(e).font(.caption).foregroundStyle(.red) }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Thêm từ YouTube")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Đóng") { dismiss() } } }
            .task {
                // Poll while something downloads.
                while !Task.isCancelled {
                    if let list = try? await model.client.soundImports() {
                        let wasRunning = jobs.contains { $0.status == "downloading" || $0.status == "converting" }
                        jobs = list
                        let running = list.contains { $0.status == "downloading" || $0.status == "converting" }
                        if wasRunning && !running { await model.refresh() }
                    }
                    try? await Task.sleep(for: .seconds(4))
                }
            }
        }
    }

    private func icon(_ status: String) -> String {
        switch status {
        case "done": "✅"
        case "failed": "❌"
        case "converting": "⚙️"
        default: "⏬"
        }
    }

    private func submit() {
        busy = true
        Task {
            defer { busy = false }
            do {
                let job = try await model.client.importSound(url: url.trimmingCharacters(in: .whitespaces),
                                                             name: name, video: video, noBirds: noBirds, maxMin: maxMin)
                jobs.insert(job, at: 0)
                url = ""
                name = ""
                model.show("Đang tải, xong sẽ hiện trong thư viện")
            } catch {
                model.show(error.localizedDescription, error: true)
            }
        }
    }
}

/// How the bird reacted to music, nature videos and calls.
struct ReactionsSection: View {
    @Environment(AppModel.self) private var model
    @State private var sessions: [ReactionSession] = []

    var body: some View {
        Section {
            if sessions.isEmpty {
                Text("Chưa có buổi nào. Sau mỗi buổi nhạc nền, chiếu video hay gọi video, hệ thống so tiếng kêu gọi, độ ồn, cử động và huýt sáo của bé với lúc ngay trước đó.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(sessions.prefix(15)) { r in
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text("\(r.kind == "ambient" ? "🎵" : r.kind == "screen" ? "📺" : "📞") \(r.name)")
                            .font(.subheadline).lineLimit(1)
                        Spacer()
                        Text(Formatters.dateTime(r.startedAt)).font(.caption2).foregroundStyle(.secondary)
                    }
                    Text(r.summary)
                        .font(.caption)
                        .foregroundStyle(r.verdict == 1 ? Color.orange : r.verdict == -1 ? Color.green : Color.secondary)
                }
            }
        } header: {
            Text("Bé phản ứng thế nào")
        }
        .task { sessions = (try? await model.client.reactions().sessions) ?? [] }
    }
}

/// The caller's own camera, small in a corner.
struct CallPreview: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer.session = session
        view.previewLayer.videoGravity = .resizeAspectFill
        return view
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }
}
