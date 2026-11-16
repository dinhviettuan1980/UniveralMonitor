import AVKit
import SwiftUI

// MARK: - History

struct HistoryView: View {
    @Environment(AppModel.self) private var model
    @State private var days: [TimelapseDay] = []
    @State private var clips: [MediaFile] = []
    @State private var lessons: [TrainingSession] = []
    @State private var whistles: WhistlesOverview?
    @State private var highlights: [Highlight] = []
    @State private var trend: [DaySummary] = []
    @State private var today: ActivityDay?
    @State private var report: String?
    @State private var player: AVPlayer?
    @State private var error: String?

    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(.red) }
            if let today { TodaySection(activity: today, report: report) }
            HighlightsSection(items: highlights) { open($0) }
            if trend.count > 1 { TrendSection(days: trend) }
            WhistlesSection(overview: whistles) { open($0) }
            ReactionsSection()
            Section("Học nói") {
                if lessons.isEmpty { Text("Chưa có buổi học nào").foregroundStyle(.secondary) }
                ForEach(lessons) { lesson in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("🎓 \(lesson.soundName)").bold()
                            Spacer()
                            Text(Formatters.dateTime(lesson.startedAt)).font(.caption).foregroundStyle(.secondary)
                        }
                        Text("Phát \(lesson.plays) lần · vẹt đáp \(lesson.responses.count) lần"
                            + ((lesson.imitations ?? 0) > 0 ? " · huýt giống câu mẫu \(lesson.imitations!) lần" : ""))
                            .font(.subheadline)
                            .foregroundStyle(lesson.responses.isEmpty ? .secondary : Color.orange)
                        if let note = lesson.note { Text(note).font(.caption).foregroundStyle(.secondary) }
                        ForEach(Array(lesson.responses.enumerated()), id: \.offset) { i, r in
                            VStack(alignment: .leading, spacing: 2) {
                                Button { open(r.path) } label: {
                                    Label("Nghe vẹt đáp lần \(i + 1)", systemImage: "play.circle")
                                }
                                .buttonStyle(.borderless)
                                if let melody = r.melody {
                                    Text("\(r.imitated == true ? "✓ " : "")huýt \(Self.seconds(r.whistleSec ?? 0)): \(melody)")
                                        .font(.caption)
                                        .foregroundStyle(r.imitated == true ? Color.orange : .secondary)
                                }
                            }
                        }
                    }
                }
            }
            Section("Timelapse theo ngày") {
                if days.isEmpty { Text("Chưa có timelapse").foregroundStyle(.secondary) }
                ForEach(days) { day in
                    HStack {
                        Text(day.date)
                        Spacer()
                        if let video = day.video {
                            Button("Xem") { open(video.path) }
                        } else {
                            Text("\(day.frames) ảnh").foregroundStyle(.secondary).font(.caption)
                        }
                    }
                }
            }
            Section("Clip 24 giờ gần nhất") {
                if clips.isEmpty { Text("Chưa có clip").foregroundStyle(.secondary) }
                ForEach(clips) { clip in
                    Button {
                        open(clip.path)
                    } label: {
                        HStack {
                            Image(systemName: "play.rectangle")
                            Text(Formatters.dateTime(clip.createdAt))
                            Spacer()
                            Text(Formatters.bytes(clip.sizeBytes)).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .navigationTitle("Lịch sử")
        .task { await load() }
        .refreshable { await load() }
        .sheet(isPresented: Binding(get: { player != nil }, set: { if !$0 { player?.pause(); player = nil } })) {
            if let player {
                VideoPlayer(player: player).ignoresSafeArea().onAppear { player.play() }
            }
        }
    }

    private func load() async {
        do {
            async let d = model.client.timelapse()
            async let r = model.client.recordings()
            async let t = model.client.training()
            async let hl = model.client.highlights()
            async let tr = model.client.activityHistory(days: 30)
            async let act = model.client.activityToday()
            async let rep = model.client.report()
            days = try await d
            lessons = (try? await t)?.sessions ?? []
            whistles = try? await model.client.whistles()
            highlights = (try? await hl) ?? []
            trend = (try? await tr) ?? []
            today = try? await act
            report = try? await rep
            let rec = try await r
            clips = rec.clips + rec.recordings
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    static func seconds(_ sec: Double) -> String {
        let s = Int(sec.rounded())
        if s < 60 { return sec < 10 ? String(format: "%.1fs", sec) : "\(s) giây" }
        return s % 60 == 0 ? "\(s / 60) phút" : "\(s / 60) phút \(s % 60) giây"
    }

    private func open(_ path: String) {
        Task {
            do {
                player = AVPlayer(url: try await model.client.mediaURL(path))
            } catch {
                model.show(error.localizedDescription, error: true)
            }
        }
    }
}

/// Whistling the bird did on its own, recorded and matched to the library whistles.
struct WhistlesSection: View {
    let overview: WhistlesOverview?
    let open: (String) -> Void

    var body: some View {
        Section("Bé tự huýt sáo") {
            if overview?.recording == true {
                Label("Bé đang huýt sáo, đang ghi…", systemImage: "record.circle")
                    .foregroundStyle(.orange)
            }
            if let bouts = overview?.bouts, !bouts.isEmpty {
                ForEach(bouts) { b in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("🎶 \(Formatters.dateTime(b.startedAt))").bold()
                            Spacer()
                            Text("dài \(HistoryView.seconds(b.durationSec))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Text(b.summary)
                            .font(.subheadline)
                            .foregroundStyle(b.matched ? Color.orange : .secondary)
                        Text("huýt thật \(HistoryView.seconds(b.whistleSec))" + (b.duringAmbient ? " · lúc có nhạc nền" : ""))
                            .font(.caption).foregroundStyle(.secondary)
                        Button { open(b.path) } label: {
                            Label("Nghe lại", systemImage: "play.circle")
                        }
                        .buttonStyle(.borderless)
                    }
                }
            } else if overview != nil {
                Text("Chưa có lần nào. Khi bé huýt vài giây liền, hệ thống tự ghi đến lúc bé ngừng (tối đa 10 phút) và cho biết bé huýt giống câu mẫu nào.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}

// MARK: - Log

struct LogView: View {
    @Environment(AppModel.self) private var model
    @State private var initial: [LogEntry] = []
    @State private var warningsOnly = false

    var entries: [LogEntry] {
        var seen = Set<String>()
        return (model.logs + initial).filter { seen.insert($0.id).inserted && (!warningsOnly || $0.level != "info") }
    }

    var body: some View {
        List(entries) { e in
            VStack(alignment: .leading, spacing: 2) {
                Text(e.message)
                    .foregroundStyle(e.level == "error" ? .red : e.level == "warn" ? .orange : .primary)
                Text(Formatters.dateTime(e.at)).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .navigationTitle("Nhật ký")
        .toolbar {
            Toggle(isOn: $warningsOnly) { Image(systemName: "exclamationmark.triangle") }
        }
        .task { initial = (try? await model.client.logs(limit: 300)) ?? [] }
        .refreshable { initial = (try? await model.client.logs(limit: 300)) ?? [] }
    }
}

// MARK: - Settings

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var remote = ""
    @State private var lan = ""
    @State private var runtime: RuntimeSettings?
    @State private var calibrating = false
    @State private var calibration: [String: Double]?

    var body: some View {
        Form {
            Section {
                TextField("Từ xa (HTTPS)", text: $remote)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                TextField("Trong nhà (LAN, tuỳ chọn)", text: $lan)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                Button("Lưu địa chỉ") {
                    var s = model.settings
                    s.remoteURL = ServerSettings.parseURL(remote, defaultScheme: "https")
                    s.lanURL = ServerSettings.parseURL(lan, defaultScheme: "http")
                    Task { await model.save(settings: s); model.show("Đã lưu") }
                }
            } header: {
                Text("Server")
            } footer: {
                Text("App thử địa chỉ LAN trước (nhanh hơn khi ở nhà), không được thì dùng địa chỉ từ xa.")
            }

            if let rt = runtime {
                Section {
                    Toggle("Nhạc nền tự động theo lịch", isOn: Binding(
                        get: { rt.audio.ambientEnabled ?? true },
                        set: { on in
                            Task {
                                do {
                                    let r = try await model.client.setAmbient(on)
                                    runtime?.audio.ambientEnabled = r.enabled
                                    model.runtime = runtime
                                    model.show(!on ? "Đã tắt nhạc nền" : r.playing ? "Đã bật, đang phát" : "Đã bật. \(r.reason ?? "")")
                                } catch {
                                    model.show(error.localizedDescription, error: true)
                                }
                            }
                        }))
                } footer: {
                    Text("Sáng và chiều mỗi buổi tối đa 2 giờ. Tắt thì lịch không tự phát nhạc cho tới khi bật lại.")
                }
                Section("Âm thanh") {
                    PercentSlider(title: "Âm lượng nói / phát tay", value: rt.audio.talkVolumePercent) {
                        patch(["audio": ["talkVolumePercent": $0]])
                    }
                    PercentSlider(title: "Âm lượng nhạc nền", value: rt.audio.ambientVolumePercent) {
                        patch(["audio": ["ambientVolumePercent": $0]])
                    }
                    Picker("Tiếng huýt sáo (thông báo)", selection: Binding(
                        get: { rt.audio.whistleSoundId ?? "" },
                        set: { patch(["audio": ["whistleSoundId": $0.isEmpty ? NSNull() as Any : $0 as Any]]) })) {
                        Text("Tự chọn").tag("")
                        ForEach(model.sounds) { Text($0.name).tag($0.id) }
                    }
                    Picker("Nhạc nền theo lịch", selection: Binding(
                        get: { rt.audio.ambientSoundId ?? "" },
                        set: { patch(["audio": ["ambientSoundId": $0.isEmpty ? NSNull() as Any : $0 as Any]]) })) {
                        Text("Tự chọn loại Nhạc nền").tag("")
                        ForEach(model.sounds.filter { !$0.containsBirdVideo }) { Text($0.name).tag($0.id) }
                    }
                }

                if let tr = rt.training {
                    Section {
                        Toggle("Lớp học nói theo lịch", isOn: Binding(
                            get: { tr.enabled },
                            set: { patch(["training": ["enabled": $0]]) }))
                        if let list = tr.curriculum, !list.isEmpty {
                            let stage = min(tr.stage ?? 0, list.count - 1)
                            let name = model.sounds.first { $0.id == list[stage] }?.name ?? "?"
                            LabeledContent("Đang dạy", value: "\(name) (câu \(stage + 1)/\(list.count))")
                            if stage < list.count - 1 {
                                Button("🎉 Bé đã thuộc → câu tiếp") {
                                    model.perform({
                                        try await model.client.trainingAdvance(1)
                                        let doc = try await model.client.settingsDoc()
                                        await MainActor.run { runtime = doc; model.runtime = doc }
                                    }, success: "Chuyển sang câu tiếp")
                                }
                            }
                        } else {
                        Picker("Câu đang dạy", selection: Binding(
                            get: { tr.soundId ?? "" },
                            set: { patch(["training": ["soundId": $0.isEmpty ? NSNull() as Any : $0 as Any]]) })) {
                            Text("Tự chọn loại Giọng nói").tag("")
                            ForEach(model.sounds.filter { !$0.containsBirdVideo }) { Text($0.name).tag($0.id) }
                        }
                        }
                        Stepper("Mỗi buổi \(tr.sessionMin) phút", value: Binding(
                            get: { tr.sessionMin },
                            set: { patch(["training": ["sessionMin": $0]]) }), in: 1...20)
                        LabeledContent("Giờ học", value: tr.times.joined(separator: ", "))
                        Button("Học thử ngay") {
                            model.perform({ try await model.client.runTraining() }, success: "Bắt đầu buổi học")
                        }
                    } header: {
                        Text("Học nói")
                    } footer: {
                        Text("Ghi âm câu mẫu và đổi giờ học trên web (Cài đặt → Lớp học nói).")
                    }
                }

                Section {
                    Toggle("Phát hiện tiếng gọi bạn", isOn: Binding(
                        get: { rt.detection.contactCall.enabled },
                        set: { patch(["detection": ["contactCall": ["enabled": $0]]]) }))
                    Toggle("Tự huýt sáo đáp lại sau \(rt.detection.contactCall.autoReplyAfterMin ?? 2) phút", isOn: Binding(
                        get: { rt.detection.contactCall.autoReplyEnabled ?? false },
                        set: { patch(["detection": ["contactCall": ["autoReplyEnabled": $0]]]) }))
                    Stepper(value: Binding(
                        get: { rt.detection.contactCall.thresholdDb },
                        set: { patch(["detection": ["contactCall": ["thresholdDb": $0]]]) }), in: -90...0, step: 1) {
                        Text("Ngưỡng \(Int(rt.detection.contactCall.thresholdDb)) dBFS")
                    }
                    Button(calibrating ? "Đang nghe 60 giây…" : "Hiệu chỉnh tự động") { calibrate() }
                        .disabled(calibrating)
                    if let c = calibration, let s = c["suggestedThresholdDb"] {
                        Button("Áp dụng gợi ý \(Int(s)) dB (nền \(Int(c["noiseFloorDb"] ?? 0)) dB)") {
                            patch(["detection": ["contactCall": ["thresholdDb": s]]])
                        }
                    }
                    Toggle("Phát hiện hoảng sợ ban đêm", isOn: Binding(
                        get: { rt.detection.nightFright.enabled },
                        set: { patch(["detection": ["nightFright": ["enabled": $0]]]) }))
                } header: {
                    Text("Phát hiện")
                } footer: {
                    Text("Lịch hằng ngày và thư viện âm thanh chỉnh trên web. Giới hạn bảo vệ vẹt (≤ 4 giờ media/ngày, không bật màn hình 19:00–06:00) cố định trên server.")
                }
            }

            if let rt = runtime {
                CareSettingsSection(runtime: rt, patch: patch)
            }

            Section("Thông báo") {
                Button("Gửi thông báo thử") {
                    model.perform({
                        let n = try await model.client.testPush()
                        await MainActor.run { model.show(n > 0 ? "Đã gửi tới \(n) thiết bị" : "Chưa có thiết bị nào nhận") }
                    })
                }
                Button("Mở cài đặt thông báo của iPhone") {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
                }
            }

            Section {
                Button("Đăng xuất", role: .destructive) { Task { await model.logout() } }
            }
        }
        .navigationTitle("Cài đặt")
        .task {
            remote = model.settings.remoteURL?.absoluteString ?? ""
            lan = model.settings.lanURL?.absoluteString ?? ""
            runtime = try? await model.client.settingsDoc()
        }
    }

    private func patch(_ body: [String: Any]) {
        Task {
            do {
                runtime = try await model.client.patchSettings(body)
                model.runtime = runtime
            } catch {
                model.show(error.localizedDescription, error: true)
            }
        }
    }

    private func calibrate() {
        calibrating = true
        Task {
            defer { calibrating = false }
            do {
                calibration = try await model.client.calibrate()
            } catch {
                model.show(error.localizedDescription, error: true)
            }
        }
    }
}

private struct PercentSlider: View {
    var title: String
    @State var value: Int
    var commit: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading) {
            HStack {
                Text(title)
                Spacer()
                Text("\(value)%").foregroundStyle(.secondary).monospacedDigit()
            }
            Slider(value: Binding(get: { Double(value) }, set: { value = Int($0) }), in: 0...100, step: 5) { editing in
                if !editing { commit(value) }
            }
        }
    }
}

enum Formatters {
    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoPlain = ISO8601DateFormatter()
    private static let out: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "vi_VN")
        f.dateFormat = "HH:mm dd/MM"
        return f
    }()

    static func date(_ s: String) -> Date? { iso.date(from: s) ?? isoPlain.date(from: s) }

    static func dateTime(_ s: String) -> String {
        date(s).map { out.string(from: $0) } ?? s
    }

    static func bytes(_ b: Double) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(b), countStyle: .file)
    }
}
