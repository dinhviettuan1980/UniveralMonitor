import SwiftUI

struct LiveView: View {
    @Environment(AppModel.self) private var model
    @State private var clipBusy = false
    @State private var calling = false
    @State private var importing = false

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBarView(status: model.status, connected: model.connected)
                BannersView(banners: model.status?.banners ?? [])
                LiveVideoCard()
                VStack(spacing: 10) {
                    VUMeterView(rmsDb: model.level?.rms, peakDb: model.level?.peak,
                                thresholdDb: model.runtime?.detection.contactCall.thresholdDb)
                    PlaybackIndicator(playback: model.playback)
                }
                .padding(14)
                .background(Color.card, in: RoundedRectangle(cornerRadius: 16))

                MicButton()
                    .padding(.vertical, 6)

                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("Thư viện âm thanh").font(.subheadline.bold())
                        Spacer()
                        Button { importing = true } label: {
                            Label("Thêm từ YouTube", systemImage: "plus.circle").font(.caption)
                        }
                    }
                    SoundGrid()
                }
                .padding(14)
                .background(Color.card, in: RoundedRectangle(cornerRadius: 16))

                quickActions

                NavigationLink {
                    ZoneEditorView()
                } label: {
                    Label("Vừa dọn chuồng? Sửa vị trí cốc ăn, cốc nước", systemImage: "square.dashed")
                        .font(.footnote)
                }
            }
            .padding(.horizontal)
            .padding(.bottom, 24)
        }
        .background(Color.ink)
        .navigationTitle("BirdMonitor")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.refresh() }
        .fullScreenCover(isPresented: $calling) { CallView() }
        .sheet(isPresented: $importing) { YouTubeImportView() }
    }

    private var quickActions: some View {
        LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
            ActionButton(title: model.status?.call?.active == true ? "Đang gọi…" : "Gọi video cho bé", icon: "video.fill") {
                if model.status?.speaker?.canCall == true {
                    calling = true
                } else {
                    model.show(model.status?.speaker?.connected == true
                               ? "Loa trên điện thoại (app BirdMonitor) là bản cũ: cập nhật app BirdMonitor"
                               : "Trang Loa trên điện thoại chưa mở", error: true)
                }
            }
            let playing = model.status?.screen?.playing == true
            ActionButton(title: playing ? "Tắt video" : "Bật video cho vẹt xem", icon: "tv") {
                model.perform {
                    let r = try await model.client.setScreen(!playing)
                    await MainActor.run {
                        if playing { model.show("Đã tắt video") }
                        else { model.show(r.started ? "Đã bật video cho bé, 15 phút sẽ tự tắt" : (r.reason ?? "Không bật được"), error: !r.started) }
                    }
                    await model.refresh()
                }
            }
            ActionButton(title: clipBusy ? "Đang quay…" : "Quay clip 15s", icon: "video") {
                clipBusy = true
                model.perform({
                    defer { Task { @MainActor in clipBusy = false } }
                    _ = try await model.client.clip(seconds: 15)
                }, success: "Đã lưu clip — xem trong tab Lịch sử")
            }
            .disabled(clipBusy)
            if model.status?.light.available == true {
                let on = model.status?.light.on == true
                ActionButton(title: on ? "Tắt đèn" : "Bật đèn", icon: on ? "lightbulb.fill" : "lightbulb") {
                    model.perform { _ = try await model.client.setLight(!on) }
                }
            }
            if model.status?.trainingRunning == true {
                ActionButton(title: "Dừng học nói", icon: "graduationcap") {
                    model.perform({ try await model.client.stopTraining() }, success: "Đã dừng buổi học")
                }
            }
            if let facing = model.status?.device.camera.facing {
                let next = facing == "front" ? "back" : "front"
                ActionButton(title: facing == "front" ? "Camera trước" : "Camera sau",
                             icon: "arrow.triangle.2.circlepath.camera") {
                    model.perform({
                        try await model.client.setCameraFacing(next)
                        await model.refresh()
                    }, success: next == "front" ? "Đã chuyển sang camera trước" : "Đã chuyển sang camera sau")
                }
            }
            if let ambient = model.status?.ambient {
                ActionButton(title: ambient.enabled ? "Tắt nhạc nền" : "Bật nhạc nền",
                             icon: ambient.enabled ? "music.note" : "music.note.list") {
                    model.perform {
                        let r = try await model.client.setAmbient(!ambient.enabled)
                        await MainActor.run {
                            model.show(!r.enabled ? "Đã tắt nhạc nền"
                                       : r.playing ? "Đã bật nhạc nền"
                                       : "Đã bật nhạc nền. \(r.reason ?? "")")
                        }
                        await model.refresh()
                    }
                }
            }
            ActionButton(title: "Im lặng", icon: "speaker.slash", role: .destructive) {
                model.perform({ try await model.client.stopPlayback() }, success: "Đã dừng phát")
            }
        }
    }
}

struct ActionButton: View {
    var title: String
    var icon: String
    var role: ButtonRole?
    var action: () -> Void

    var body: some View {
        Button(role: role, action: action) {
            Label(title, systemImage: icon)
                .font(.subheadline.weight(.medium))
                .frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.bordered)
        .tint(role == .destructive ? .red : .gray)
    }
}

/// Status pills; tapping one opens its details with the matching actions.
struct StatusBarView: View {
    var status: StatusResponse?
    var connected: Bool
    @State private var topic: StatusTopic?

    /// The charger was cut on purpose: not charging is expected.
    private var chargerCut: Bool { status?.charger?.reachable == true && status?.charger?.on == false }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Pill(ok: connected, icon: "wifi", text: connected ? "Server" : "Mất kết nối") { topic = .server }
                Pill(ok: status?.device.camera.alive ?? false, icon: "camera",
                     text: status?.device.camera.alive == true ? "Camera" : "Camera lỗi") { topic = .camera }
                if let p = status?.device.phone {
                    Pill(ok: p.connected, icon: "iphone.gen1", text: "Điện thoại") { topic = .phone }
                }
                if let adb = status?.device.adb, !adb.target.isEmpty, status?.device.phone?.connected != true {
                    Pill(ok: adb.connected, icon: "cable.connector", text: "ADB") { topic = .adb }
                }
                if let route = status?.talkRoute {
                    Pill(ok: route != "none", warn: route == "adb" && status?.speaker?.connected != true,
                         icon: "speaker.wave.2", text: route == "none" ? "Loa tắt" : "Loa") { topic = .speaker }
                }
                if let b = status?.device.battery {
                    Pill(ok: b.level > 15, warn: !b.charging && !chargerCut, icon: b.charging ? "battery.100.bolt" : "battery.50",
                         text: "\(b.level)%") { topic = .battery }
                    Pill(ok: status?.device.thermal.state != "hot", warn: status?.device.thermal.state == "warm",
                         icon: "thermometer.medium", text: String(format: "%.1f°C", b.temperatureC)) { topic = .thermal }
                } else if let b = status?.speaker?.battery {
                    // No battery from the phone app: the speaker page still reports it.
                    Pill(ok: b.level > 15, warn: !b.charging && !chargerCut, icon: b.charging ? "battery.100.bolt" : "battery.50",
                         text: "\(b.level)%") { topic = .speaker }
                }
                if let c = status?.charger {
                    Pill(ok: !c.found || c.reachable, warn: !c.found || !c.auto, icon: "powerplug",
                         text: !c.found ? "Sạc: chưa thấy ổ" : !c.reachable ? "Sạc: mất kết nối"
                            : "Sạc \(c.on == true ? "bật" : "ngắt")\(c.auto ? "" : " (tay)")") { topic = .charger }
                }
            }
        }
        .sheet(item: $topic) { t in
            StatusDetailSheet(topic: t)
                .presentationDetents([.medium, .large])
        }
    }

    struct Pill: View {
        var ok: Bool
        var warn = false
        var icon: String
        var text: String
        var action: () -> Void
        var body: some View {
            let color: Color = !ok ? .red : warn ? .orange : .secondary
            Button(action: action) {
                HStack(spacing: 3) {
                    Label(text, systemImage: icon)
                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold)).opacity(0.6)
                }
                .font(.caption.weight(.medium))
                .padding(.horizontal, 9).padding(.vertical, 5)
                .foregroundStyle(color)
                .background(color.opacity(0.15), in: Capsule())
            }
            .buttonStyle(.plain)
        }
    }
}

enum StatusTopic: String, Identifiable {
    case server, camera, phone, adb, speaker, battery, charger, thermal
    var id: String { rawValue }
}

struct StatusDetailSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var topic: StatusTopic
    @State private var busy = false

    private static let plugged = ["ac": "sạc tường", "usb": "sạc USB", "wireless": "sạc không dây",
                                  "dock": "dock", "none": "không cắm sạc"]

    var body: some View {
        let d = model.status?.device
        NavigationStack {
            List {
                switch topic {
                case .server:
                    Section {
                        LabeledContent("Trạng thái", value: model.connected ? "🟢 Đang kết nối" : "🔴 Mất kết nối")
                        if let up = model.status?.uptimeSec {
                            LabeledContent("Server chạy được", value: Duration.seconds(up).formatted(.units(allowed: [.days, .hours, .minutes], width: .abbreviated)))
                        }
                    } footer: { Text("Mất kết nối thường do mạng của bạn. App tự nối lại; bấm nút dưới nếu lâu không thấy.") }
                    Button("Kết nối lại") { model.reconnect(); dismiss() }
                case .camera:
                    if let d {
                        Section {
                            LabeledContent("Trạng thái", value: d.camera.alive ? "🟢 Đang chạy"
                                           : d.thermal.streamPausedUntil != nil ? "⏸ Tạm dừng vì nóng" : "🔴 Không phản hồi")
                            LabeledContent("Đang dùng", value: d.camera.facing == "front" ? "Camera trước" : "Camera sau")
                            if let ok = d.camera.lastOkAt { LabeledContent("Lần chạy tốt gần nhất", value: Formatters.dateTime(ok)) }
                            if d.camera.consecutiveFailures > 0 { LabeledContent("Lỗi liên tiếp", value: "\(d.camera.consecutiveFailures) lần") }
                            if let e = d.phone?.cameraError { LabeledContent("Lỗi camera") { Text(e).font(.caption) } }
                        } footer: {
                            if !d.camera.alive && d.thermal.streamPausedUntil == nil {
                                if d.source == "app" {
                                    Text(d.phone?.connected == true
                                         ? "App đang kết nối nhưng không mở được camera: kiểm tra không có app nào khác (IP Webcam) đang dùng camera."
                                         : "App BirdMonitor trên điện thoại chưa kết nối: điện thoại tắt, mất Wi‑Fi hoặc app bị tắt. Xem màn hình điện thoại từ xa tại RemoteDesk (tab Điện thoại).")
                                } else {
                                    Text("Trên điện thoại: mở IP Webcam → cuộn xuống cuối → bấm Start server. Kiểm tra \"Run in background\" đang bật.")
                                }
                            }
                        }
                        Section {
                            Button(d.camera.facing == "front" ? "Đổi sang camera sau" : "Đổi sang camera trước") {
                                let next = d.camera.facing == "front" ? "back" : "front"
                                model.perform({ try await model.client.setCameraFacing(next); await model.refresh() },
                                              success: "Đã đổi camera")
                            }
                            .disabled(!d.camera.alive)
                            Button("Lấy nét") { model.perform({ try await model.client.focus() }, success: "Đã lấy nét") }
                                .disabled(!d.camera.alive)
                        }
                    }
                case .phone:
                    let p = d?.phone
                    Section {
                        LabeledContent("Trạng thái", value: p?.connected == true ? "🟢 Đã kết nối" : "🔴 Mất kết nối")
                        if let m = p?.model { LabeledContent("Máy", value: m + (p?.android.map { " · Android \($0)" } ?? "")) }
                        if let a = p?.app { LabeledContent("Phiên bản app", value: a) }
                        if let s = p?.since { LabeledContent("Kết nối từ", value: Formatters.dateTime(s)) }
                    } footer: {
                        Text("Một app duy nhất trên điện thoại lo camera, micro, loa và báo pin; tự nối ra Internet nên không cần Tailscale hay ADB, và tự bật lại khi điện thoại khởi động lại. Xem và điều khiển màn hình điện thoại từ xa: RemoteDesk → tab Điện thoại.")
                    }
                case .adb:
                    if let d {
                        Section {
                            LabeledContent("Trạng thái", value: d.adb.connected ? "🟢 Đã kết nối" : "🔴 Mất kết nối")
                            LabeledContent("Địa chỉ", value: d.adb.target)
                            if let e = d.adb.lastError { LabeledContent("Lỗi gần nhất") { Text(e).font(.caption) } }
                        } footer: {
                            Text("ADB dùng để phát âm thanh, chỉnh âm lượng, đọc pin. Mất kết nối thì: bật lại Tailscale trên điện thoại; nếu máy hỏi \"Cho phép gỡ lỗi USB?\" thì tick Luôn cho phép rồi OK; nếu điện thoại vừa khởi động lại thì cần cắm USB vào máy Mac.")
                        }
                    }
                case .speaker:
                    Section {
                        LabeledContent("Đang dùng", value: {
                            switch model.status?.talkRoute {
                            case "speaker": "🟢 Trang Loa trên điện thoại"
                            case "adb": "🟢 ADB + trình phát nhạc"
                            case "audioin": "IP Webcam /audioin"
                            default: "🔴 Không có đường phát"
                            }
                        }())
                        LabeledContent("Trang Loa", value: model.status?.speaker?.connected != true ? "⚪ chưa mở"
                                       : model.status?.speaker?.canCall == true ? "🟢 đang mở (có hình, gọi video)" : "🟠 bản cũ, chỉ tiếng")
                        if let screen = model.status?.screen {
                            LabeledContent("Video cho bé", value: (screen.playing ? "📺 đang chiếu · " : "")
                                           + "hôm nay \(Int(screen.usedTodaySec / 60))/\(Int(screen.limitSec / 60)) phút")
                        }
                        if let adb = d?.adb, !adb.target.isEmpty {
                            LabeledContent("ADB", value: adb.connected ? "🟢 kết nối" : "🔴 mất")
                        }
                        if let b = model.status?.speaker?.battery {
                            LabeledContent("Pin (trang Loa báo)", value: "\(b.level)% · \(b.charging ? "đang sạc" : "KHÔNG sạc")")
                        }
                    } footer: {
                        Text("Trên điện thoại cạnh lồng: mở Chrome tới birdmonitor.tuandv.id.vn/speaker rồi bấm Bật loa. Nên \"Thêm vào màn hình chính\" để mở lại nhanh sau khi điện thoại khởi động lại.")
                    }
                case .battery:
                    if let b = d?.battery {
                        Section {
                            LabeledContent("Mức pin", value: "\(b.level)%")
                            LabeledContent("Sạc", value: b.charging ? "Đang sạc (\(Self.plugged[b.plugged] ?? b.plugged))" : (Self.plugged[b.plugged] ?? b.plugged))
                            LabeledContent("Sức khoẻ pin", value: b.health)
                            LabeledContent("Nhiệt độ pin", value: String(format: "%.1f°C", b.temperatureC))
                            LabeledContent("Cập nhật", value: Formatters.dateTime(b.updatedAt))
                        }
                    }
                case .charger:
                    if let c = model.status?.charger {
                        Section {
                            LabeledContent("Ổ cắm", value: !c.found ? "🟠 Chưa tìm thấy" : !c.reachable ? "🔴 Mất kết nối"
                                           : c.on == nil ? "Chưa rõ" : c.on == true ? "🟢 Đang bật" : "⚪ Đang ngắt")
                            if let ip = c.ip { LabeledContent("Địa chỉ", value: ip) }
                            Toggle("Tự động: bật ≤ \(c.min)%, ngắt ≥ \(c.max)%", isOn: Binding(
                                get: { c.auto },
                                set: { auto in
                                    model.perform({ _ = try await model.client.patchSettings(["charging": ["auto": auto]]); await model.refresh() },
                                                  success: auto ? "Đã bật sạc tự động" : "Đã chuyển sang chế độ tay")
                                }))
                            if c.auto, let until = c.holdUntil { LabeledContent("Giữ lệnh tay tới", value: Formatters.dateTime(until)) }
                        } footer: {
                            Text(c.auto
                                 ? "Bật/ngắt bằng tay được giữ 2 giờ rồi tự động chạy lại. Pin xuống ngưỡng thấp thì server vẫn bật sạc."
                                 : "Chế độ tay: server không tự bật/ngắt, chỉ báo động khi pin yếu.")
                        }
                        Section {
                            Button("Bật sạc") {
                                model.perform({ try await model.client.charger(on: true); await model.refresh() }, success: "Đã bật ổ sạc")
                            }
                            Button("Ngắt sạc") {
                                model.perform({ try await model.client.charger(on: false); await model.refresh() }, success: "Đã ngắt ổ sạc")
                            }
                        }
                        .disabled(!c.found)
                    }
                case .thermal:
                    if let d, let b = d.battery {
                        Section {
                            LabeledContent("Hiện tại", value: String(format: "%.1f°C", b.temperatureC) + " · "
                                           + (["warm": "🟠 Nóng", "hot": "🔴 Quá nóng"][d.thermal.state] ?? "🟢 Bình thường"))
                            LabeledContent("Từ 40°C", value: d.thermal.degradedResolution ? "hạ video 640×480 (đang áp dụng)" : "hạ video 640×480")
                            LabeledContent("Từ 45°C", value: "dừng camera 10 phút")
                            if let until = d.thermal.streamPausedUntil { LabeledContent("Camera chạy lại lúc", value: Formatters.dateTime(until)) }
                        } footer: { Text("Tháo ốp lưng, tránh nắng, để chỗ thoáng.") }
                    }
                }
                if topic != .server {
                    Button {
                        busy = true
                        Task { await model.checkDevice(); busy = false }
                    } label: {
                        HStack { Text(busy ? "Đang kiểm tra…" : "Kiểm tra lại ngay"); if busy { Spacer(); ProgressView() } }
                    }
                    .disabled(busy)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Đóng") { dismiss() } } }
        }
    }

    private var title: String {
        switch topic {
        case .server: "Kết nối tới server"
        case .camera: model.status?.device.source == "app" ? "Camera (app trên điện thoại)" : "Camera (IP Webcam)"
        case .phone: "Điện thoại cạnh lồng (app BirdMonitor)"
        case .adb: "Điều khiển điện thoại (ADB)"
        case .speaker: "Loa (đường phát tiếng)"
        case .battery: "Pin điện thoại"
        case .charger: model.status?.charger?.nickname.map { "Ổ sạc \"\($0)\"" } ?? "Ổ sạc Tapo"
        case .thermal: "Nhiệt độ điện thoại"
        }
    }
}

struct BannersView: View {
    var banners: [Banner]
    var body: some View {
        ForEach(banners) { b in
            Text((b.severity == "critical" ? "🚨 " : "⚠️ ") + b.message)
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .foregroundStyle(b.severity == "critical" ? .white : .orange)
                .background(b.severity == "critical" ? Color.red : Color.orange.opacity(0.18), in: RoundedRectangle(cornerRadius: 12))
        }
    }
}

struct VUMeterView: View {
    var rmsDb: Double?
    var peakDb: Double?
    var thresholdDb: Double?

    private func unit(_ db: Double?) -> Double {
        guard let db else { return 0 }
        return min(1, max(0, (db + 70) / 70))
    }

    var body: some View {
        let rms = unit(rmsDb)
        let threshold = thresholdDb.map { unit($0) }
        let loud = threshold.map { rms >= $0 } ?? false
        HStack(spacing: 10) {
            Text(loud ? "Đang kêu" : "Yên").font(.caption).foregroundStyle(.secondary).frame(width: 58, alignment: .leading)
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.08))
                    Capsule()
                        .fill(LinearGradient(colors: loud ? [.orange, .red] : [.green, .crest], startPoint: .leading, endPoint: .trailing))
                        .frame(width: geo.size.width * rms)
                        .animation(.linear(duration: 0.15), value: rms)
                    Rectangle().fill(.white.opacity(0.8)).frame(width: 2)
                        .offset(x: geo.size.width * unit(peakDb))
                    if let threshold {
                        Rectangle().fill(.red).frame(width: 1).offset(x: geo.size.width * threshold)
                    }
                }
            }
            .frame(height: 12)
            Text(rmsDb.map { String(format: "%.0f dB", $0) } ?? "—")
                .font(.caption.monospacedDigit()).foregroundStyle(.secondary).frame(width: 52, alignment: .trailing)
        }
    }
}

struct PlaybackIndicator: View {
    @Environment(AppModel.self) private var model
    var playback: PlaybackState?

    var body: some View {
        if let p = playback, p.current != nil || !p.queue.isEmpty {
            HStack {
                Text("\(p.current?.status == "preparing" ? "⏳" : "🔊") \(p.current?.label ?? "")")
                    + Text(p.queue.isEmpty ? "" : " · \(p.queue.count) chờ").foregroundColor(.secondary)
                Spacer()
                Button("Dừng") { model.perform { try await model.client.stopPlayback() } }
                    .font(.caption.bold())
                    .buttonStyle(.bordered)
            }
            .font(.subheadline)
            .foregroundStyle(Color.crest)
        }
    }
}
