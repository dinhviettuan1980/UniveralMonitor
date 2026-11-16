import SwiftUI
import UIKit

/// Live MJPEG view backed by UIImageView (cheaper than re-rendering SwiftUI Images
/// at 15 fps). Starts streaming when it appears in the foreground and stops when
/// it disappears or the app goes to the background — iOS does not allow streaming
/// in the background, alerts arrive through push notifications instead.
struct MJPEGView: UIViewRepresentable {
    let client: APIClient
    var paused: Bool = false
    @Binding var state: MJPEGStream.State

    func makeCoordinator() -> Coordinator { Coordinator(client: client) }

    func makeUIView(context: Context) -> UIImageView {
        let view = FrameImageView()
        view.contentMode = .scaleAspectFit
        view.backgroundColor = .black
        view.clipsToBounds = true
        context.coordinator.attach(view, onState: { state = $0 })
        return view
    }

    func updateUIView(_ view: UIImageView, context: Context) {
        context.coordinator.setPaused(paused)
    }

    static func dismantleUIView(_ view: UIImageView, coordinator: Coordinator) {
        coordinator.teardown()
    }

    final class Coordinator {
        private let stream: MJPEGStream
        private var paused = false
        private var observers: [NSObjectProtocol] = []

        init(client: APIClient) {
            stream = MJPEGStream(client: client)
        }

        func attach(_ view: UIImageView, onState: @escaping (MJPEGStream.State) -> Void) {
            stream.onFrame = { [weak view] image in view?.image = image }
            stream.onState = onState
            let nc = NotificationCenter.default
            observers = [
                nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                    self?.stream.stop()
                },
                nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
                    guard let self, !self.paused else { return }
                    self.stream.start()
                },
            ]
            stream.start()
        }

        func setPaused(_ value: Bool) {
            guard value != paused else { return }
            paused = value
            if value { stream.stop() } else { stream.start() }
        }

        func teardown() {
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            stream.stop()
        }
    }
}

/// UIImageView without an intrinsic size: otherwise every frame (e.g. 1280 px
/// wide) would push the SwiftUI layout wider than the screen.
final class FrameImageView: UIImageView {
    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.noIntrinsicMetric, height: UIView.noIntrinsicMetric)
    }
}

/// Video card with status overlay and full-screen toggle.
/// Rotation of the live picture (phone mounted sideways/upside down), per device.
enum VideoRotation {
    static let key = "video.rotationDegrees"
    /// Rotation plus the scale that keeps a sideways 16:9 picture inside a 16:9 frame.
    static func transform(_ degrees: Int) -> (angle: Angle, scale: CGFloat) {
        (.degrees(Double(degrees)), degrees % 180 == 0 ? 1 : 9.0 / 16.0)
    }
}

struct LiveVideoCard: View {
    @Environment(AppModel.self) private var model
    @AppStorage(VideoRotation.key) private var rotation = 0
    @State private var state: MJPEGStream.State = .idle
    @State private var fullscreen = false

    var body: some View {
        let paused = model.status?.device.thermal.streamPausedUntil != nil
        ZStack {
            MJPEGView(client: model.client, paused: paused || fullscreen, state: $state)
                .rotationEffect(VideoRotation.transform(rotation).angle)
                .scaleEffect(VideoRotation.transform(rotation).scale)
                .animation(.easeInOut(duration: 0.2), value: rotation)
            overlay(paused: paused)
            VStack {
                HStack {
                    Spacer()
                    ZoomControl()
                }
                Spacer()
                HStack(spacing: 8) {
                    Spacer()
                    Button {
                        rotation = (rotation + 90) % 360
                    } label: {
                        Label("\(rotation)°", systemImage: "rotate.right")
                            .font(.caption.bold())
                            .padding(.horizontal, 10).padding(.vertical, 7)
                            .foregroundStyle(.white)
                            .background(Color.black.opacity(0.55), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Xoay hình, đang \(rotation) độ")
                    ListenButton()
                }
            }
            .padding(8)
        }
        .aspectRatio(16 / 9, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .onTapGesture { fullscreen = true }
        .fullScreenCover(isPresented: $fullscreen) {
            FullscreenVideo(isPresented: $fullscreen)
        }
    }

    @ViewBuilder private func overlay(paused: Bool) -> some View {
        switch state {
        case .streaming:
            VStack {
                HStack {
                    Label("TRỰC TIẾP", systemImage: "circle.fill")
                        .font(.caption2.bold())
                        .foregroundStyle(.white)
                        .symbolRenderingMode(.multicolor)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(.black.opacity(0.5), in: RoundedRectangle(cornerRadius: 6))
                    Spacer()
                }
                Spacer()
            }
            .padding(8)
        default:
            Text(paused ? "Camera đang tạm dừng (máy nóng)" : state == .connecting || state == .idle ? "Đang kết nối camera…" : "Mất hình, đang kết nối lại…")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }
}

private struct FullscreenVideo: View {
    @Environment(AppModel.self) private var model
    @Binding var isPresented: Bool
    @AppStorage(VideoRotation.key) private var rotation = 0
    @State private var state: MJPEGStream.State = .idle

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            MJPEGView(client: model.client, state: $state)
                .rotationEffect(VideoRotation.transform(rotation).angle)
                .scaleEffect(VideoRotation.transform(rotation).scale)
                .ignoresSafeArea()
            Button {
                isPresented = false
            } label: {
                Image(systemName: "xmark.circle.fill").font(.title).foregroundStyle(.white.opacity(0.8))
            }
            .padding()
        }
        .statusBarHidden()
    }
}

/// Speaker toggle on the live video: hear the bird through the phone's microphone.
struct ListenButton: View {
    @Environment(AppModel.self) private var model
    private var audio = LiveAudio.shared

    var body: some View {
        Button {
            audio.toggle(client: model.client)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: audio.isListening ? "speaker.wave.2.fill" : "speaker.slash.fill")
                Text(label)
            }
            .font(.caption.bold())
            .padding(.horizontal, 10).padding(.vertical, 7)
            .foregroundStyle(audio.isListening ? Color.black : Color.white)
            .background(audio.isListening ? Color.orange : Color.black.opacity(0.55), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(audio.isListening ? "Tắt tiếng" : "Nghe tiếng trực tiếp")
    }

    private var label: String {
        switch audio.state {
        case .off: "Nghe"
        case .loading: "Đang mở tiếng…"
        case .playing: "Đang nghe"
        case .error: "Lỗi, bấm lại"
        }
    }
}

/// − 1.0x + on the live video: zoom on the phone camera itself (sharper than
/// zooming the picture), remembered by the server.
struct ZoomControl: View {
    @Environment(AppModel.self) private var model
    @State private var busy = false
    private static let steps = [100, 149, 198, 247, 296, 401, 499, 604, 800]

    private var zoom: Int { Int(model.status?.device.camera.zoom ?? 100) }

    var body: some View {
        HStack(spacing: 2) {
            Button { step(-1) } label: { Image(systemName: "minus").frame(width: 30, height: 30) }
                .disabled(busy || zoom <= 100)
            Text(label(zoom)).font(.caption.bold().monospacedDigit()).frame(width: 40)
            Button { step(1) } label: { Image(systemName: "plus").frame(width: 30, height: 30) }
                .disabled(busy || zoom >= 800)
        }
        .buttonStyle(.plain)
        .foregroundStyle(.white)
        .padding(3)
        .background(Color.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 10))
        .padding(8)
    }

    private func label(_ z: Int) -> String {
        z % 100 == 0 ? "\(z / 100)x" : String(format: "%.1fx", Double(z) / 100)
    }

    private func step(_ dir: Int) {
        let i = Self.steps.firstIndex { $0 >= zoom - 3 } ?? 0
        let next = Self.steps[max(0, min(Self.steps.count - 1, i + dir))]
        guard next != zoom else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let r = try await model.client.setZoom(next)
                model.show(r.zonesNeedRedraw ? "Zoom \(label(r.zoom)): nhớ \"Vẽ lại\" vùng ăn uống" : "Zoom \(label(r.zoom))")
                await model.refresh()
            } catch {
                model.show(error.localizedDescription, error: true)
            }
        }
    }
}
