import SwiftUI

/// Big hold-to-talk button: records while pressed, uploads on release, the
/// server plays it on the phone at home.
struct MicButton: View {
    @Environment(AppModel.self) private var model
    @State private var recorder = TalkRecorder()
    @State private var phase: Phase = .idle
    @State private var level: Float = 0
    @State private var meterTask: Task<Void, Never>?

    enum Phase { case idle, recording, sending }

    var body: some View {
        VStack(spacing: 8) {
            ZStack {
                if phase == .recording {
                    Circle().fill(Color.crest.opacity(0.25))
                        .scaleEffect(1 + CGFloat(level) * 0.7)
                        .animation(.easeOut(duration: 0.08), value: level)
                    RippleRing()
                }
                Circle()
                    .fill(phase == .recording ? Color.red : Color.crest)
                    .shadow(color: .black.opacity(0.4), radius: 10, y: 4)
                Image(systemName: phase == .sending ? "arrow.up" : "mic.fill")
                    .font(.system(size: 38, weight: .semibold))
                    .foregroundStyle(phase == .recording ? .white : Color.ink)
            }
            .frame(width: 104, height: 104)
            .scaleEffect(phase == .recording ? 0.94 : 1)
            .animation(.spring(duration: 0.2), value: phase)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in if phase == .idle { begin() } }
                    .onEnded { _ in end() }
            )
            .accessibilityLabel("Nhấn giữ để nói")
            .accessibilityAddTraits(.isButton)
            Text(phase == .recording ? "Đang ghi… thả tay để gửi" : phase == .sending ? "Đang gửi…" : "Nhấn giữ để nói")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .sensoryFeedback(.impact(weight: .medium), trigger: phase == .recording)
        .sensoryFeedback(.success, trigger: phase == .sending)
    }

    private func begin() {
        phase = .recording
        Task {
            guard await TalkRecorder.requestPermission() else {
                phase = .idle
                model.show(TalkRecorder.RecorderError.permissionDenied.localizedDescription, error: true)
                return
            }
            do {
                // Released before permission/engine was ready.
                guard phase == .recording else { return }
                try recorder.start()
                meterTask = Task {
                    while !Task.isCancelled {
                        level = recorder.level
                        try? await Task.sleep(for: .milliseconds(50))
                    }
                }
            } catch {
                phase = .idle
                model.show("Không mở được micro: \(error.localizedDescription)", error: true)
            }
        }
    }

    private func end() {
        guard phase == .recording else { return }
        meterTask?.cancel()
        level = 0
        let url: URL
        do {
            url = try recorder.stop(keepSession: LiveAudio.shared.isListening)
        } catch {
            phase = .idle
            model.show(error.localizedDescription)
            return
        }
        phase = .sending
        Task {
            defer {
                try? FileManager.default.removeItem(at: url)
                phase = .idle
            }
            do {
                let data = try Data(contentsOf: url)
                let item = try await model.client.talk(audio: data)
                model.show(item.status == "queued" ? "Đã xếp hàng phát" : "Đang phát cho vẹt nghe…")
            } catch {
                model.show(error.localizedDescription, error: true)
            }
        }
    }
}

private struct RippleRing: View {
    @State private var animate = false
    var body: some View {
        Circle()
            .stroke(Color.crest.opacity(0.6), lineWidth: 3)
            .scaleEffect(animate ? 1.8 : 1)
            .opacity(animate ? 0 : 0.8)
            .onAppear {
                withAnimation(.easeOut(duration: 1.3).repeatForever(autoreverses: false)) { animate = true }
            }
    }
}

/// One tap = play. Kept flat and big because it is the most used control.
struct SoundGrid: View {
    @Environment(AppModel.self) private var model
    @State private var pendingVideo: (Sound, String)?

    var body: some View {
        if model.sounds.isEmpty {
            Button {
                model.selectedTab = .settings
            } label: {
                Label("Thêm âm thanh trên web (tab Cài đặt)", systemImage: "square.and.arrow.up")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
        } else {
            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
                ForEach(model.sounds) { sound in
                    Button {
                        Task {
                            if let warning = await model.play(sound) {
                                pendingVideo = (sound, warning.localizedDescription)
                            }
                        }
                    } label: {
                        HStack {
                            Text(sound.emoji)
                            Text(sound.name).lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .font(.subheadline)
                        .padding(.vertical, 12)
                        .padding(.horizontal, 12)
                        .frame(maxWidth: .infinity)
                        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)
                }
            }
            .alert("Phát video?", isPresented: Binding(get: { pendingVideo != nil }, set: { if !$0 { pendingVideo = nil } })) {
                Button("Huỷ", role: .cancel) { pendingVideo = nil }
                Button("Vẫn phát") {
                    if let (sound, _) = pendingVideo {
                        Task { _ = await model.play(sound, confirmBirdVideo: true) }
                    }
                    pendingVideo = nil
                }
            } message: {
                Text(pendingVideo?.1 ?? "")
            }
        }
    }
}
