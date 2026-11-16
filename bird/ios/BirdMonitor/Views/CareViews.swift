import AVKit
import Charts
import SwiftUI

// MARK: - Zone coordinates

/// Raw camera coordinates (0...1) ↔ displayed coordinates for a picture
/// rotated clockwise by `degrees` (same as the live video's rotate button).
enum ZoneGeometry {
    static func toDisplay(_ x: Double, _ y: Double, _ r: Int) -> CGPoint {
        switch r {
        case 90: CGPoint(x: 1 - y, y: x)
        case 180: CGPoint(x: 1 - x, y: 1 - y)
        case 270: CGPoint(x: y, y: 1 - x)
        default: CGPoint(x: x, y: y)
        }
    }

    static func toRaw(_ p: CGPoint, _ r: Int) -> CGPoint {
        switch r {
        case 90: CGPoint(x: p.y, y: 1 - p.x)
        case 180: CGPoint(x: 1 - p.x, y: 1 - p.y)
        case 270: CGPoint(x: 1 - p.y, y: p.x)
        default: p
        }
    }

    /// Rectangle between two displayed points, as a raw-image rectangle.
    static func rawRect(_ a: CGPoint, _ b: CGPoint, _ r: Int) -> CGRect {
        let p = toRaw(a, r), q = toRaw(b, r)
        return CGRect(x: min(p.x, q.x), y: min(p.y, q.y), width: abs(p.x - q.x), height: abs(p.y - q.y))
    }

    /// Displayed (rotated) rectangle of a raw zone, in 0...1 units.
    static func displayRect(_ z: Zone, _ r: Int) -> CGRect {
        let a = toDisplay(z.x, z.y, r), b = toDisplay(z.x + z.w, z.y + z.h, r)
        return CGRect(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(a.x - b.x), height: abs(a.y - b.y))
    }

    static func rotated(_ image: UIImage, _ degrees: Int) -> UIImage {
        guard degrees % 360 != 0 else { return image }
        let sideways = degrees % 180 != 0
        let size = sideways ? CGSize(width: image.size.height, height: image.size.width) : image.size
        return UIGraphicsImageRenderer(size: size).image { ctx in
            ctx.cgContext.translateBy(x: size.width / 2, y: size.height / 2)
            ctx.cgContext.rotate(by: CGFloat(degrees) * .pi / 180)
            image.draw(in: CGRect(x: -image.size.width / 2, y: -image.size.height / 2,
                                  width: image.size.width, height: image.size.height))
        }
    }
}

enum ZoneKind: String, CaseIterable, Identifiable {
    case food, water, perch, other
    var id: String { rawValue }
    var label: String {
        switch self {
        case .food: "🍽 Cốc ăn"
        case .water: "💧 Cốc nước"
        case .perch: "🪵 Cầu đậu"
        case .other: "📍 Khác"
        }
    }
    var name: String { String(label.dropFirst(2)) }
    var color: Color {
        switch self {
        case .food: .yellow
        case .water: .cyan
        case .perch: .green
        case .other: .red
        }
    }
}

// MARK: - Zone editor

/// Draw the food cup, water cup… with a finger on a fresh snapshot. "Vẽ lại"
/// moves a zone (cups move whenever the cage is cleaned) and keeps its history.
struct ZoneEditorView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(VideoRotation.key) private var rotation = 0
    @State private var image: UIImage?
    @State private var kind: ZoneKind = .food
    @State private var redrawId: String?
    @State private var drag: (CGPoint, CGPoint)?
    @State private var saving = false

    private var zones: [Zone] { model.runtime?.zones ?? [] }

    var body: some View {
        List {
            Section {
                Picker("Loại vùng", selection: $kind) {
                    ForEach(ZoneKind.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                .disabled(redrawId != nil)
                if let redrawId, let z = zones.first(where: { $0.id == redrawId }) {
                    Text("Kéo khung mới quanh \"\(z.name)\" ở vị trí hiện tại.")
                        .font(.footnote).foregroundStyle(.orange)
                }
                canvas
                    .listRowInsets(EdgeInsets())
                Button("Chụp lại ảnh") { Task { await loadSnapshot() } }
            } footer: {
                Text("Kéo một khung vừa khít quanh cốc ăn, cốc nước… Server đếm số lần bé tới mỗi vùng; tới trưa chưa thấy bé ở cốc ăn (trong khi thường ăn đều) sẽ báo. Sau mỗi lần dọn chuồng, bấm \"Vẽ lại\" ở vùng bị dời.")
            }
            if !zones.isEmpty {
                Section("Các vùng") {
                    ForEach(zones) { z in
                        HStack {
                            Text("■").foregroundStyle((ZoneKind(rawValue: z.kind) ?? .other).color)
                            Text(z.name)
                            Spacer()
                            Button(redrawId == z.id ? "Huỷ" : "Vẽ lại") {
                                redrawId = redrawId == z.id ? nil : z.id
                            }
                            .buttonStyle(.borderless)
                        }
                        .swipeActions {
                            Button("Xoá", role: .destructive) { save(zones.filter { $0.id != z.id }) }
                        }
                    }
                }
            }
        }
        .navigationTitle("Vùng quan sát")
        .navigationBarTitleDisplayMode(.inline)
        .task { await loadSnapshot() }
    }

    private var canvas: some View {
        Group {
            if let image {
                let shown = ZoneGeometry.rotated(image, rotation)
                Image(uiImage: shown)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .overlay {
                        GeometryReader { geo in
                            ZStack(alignment: .topLeading) {
                                ForEach(zones) { z in
                                    zoneBox(ZoneGeometry.displayRect(z, rotation), in: geo.size,
                                            color: (ZoneKind(rawValue: z.kind) ?? .other).color, label: z.name)
                                }
                                if let drag {
                                    let r = CGRect(x: min(drag.0.x, drag.1.x), y: min(drag.0.y, drag.1.y),
                                                   width: abs(drag.0.x - drag.1.x), height: abs(drag.0.y - drag.1.y))
                                    zoneBox(r, in: geo.size, color: .white, label: nil)
                                }
                            }
                            .contentShape(Rectangle())
                            .gesture(
                                DragGesture(minimumDistance: 4)
                                    .onChanged { v in
                                        let a = norm(v.startLocation, geo.size), b = norm(v.location, geo.size)
                                        drag = (a, b)
                                    }
                                    .onEnded { _ in finish() }
                            )
                        }
                    }
            } else {
                ProgressView("Đang chụp ảnh từ camera…")
                    .frame(maxWidth: .infinity, minHeight: 180)
            }
        }
    }

    private func zoneBox(_ r: CGRect, in size: CGSize, color: Color, label: String?) -> some View {
        Rectangle()
            .stroke(color, lineWidth: 2.5)
            .frame(width: r.width * size.width, height: r.height * size.height)
            .overlay(alignment: .topLeading) {
                if let label { Text(label).font(.caption2.bold()).foregroundStyle(color).padding(3) }
            }
            .offset(x: r.minX * size.width, y: r.minY * size.height)
    }

    private func norm(_ p: CGPoint, _ size: CGSize) -> CGPoint {
        CGPoint(x: min(1, max(0, p.x / size.width)), y: min(1, max(0, p.y / size.height)))
    }

    private func finish() {
        guard let d = drag else { return }
        drag = nil
        let r = ZoneGeometry.rawRect(d.0, d.1, rotation)
        guard r.width >= 0.02, r.height >= 0.02 else { model.show("Vùng quá nhỏ, kéo rộng hơn", error: true); return }
        if let id = redrawId {
            redrawId = nil
            save(zones.map { z in
                guard z.id == id else { return z }
                var n = z
                n.x = r.minX; n.y = r.minY; n.w = max(0.01, r.width); n.h = max(0.01, r.height)
                return n
            }, done: "Đã cập nhật vị trí")
            return
        }
        guard zones.count < 6 else { model.show("Tối đa 6 vùng", error: true); return }
        let same = zones.filter { $0.kind == kind.rawValue }.count
        let zone = Zone(id: "\(kind.rawValue)-\(Int(Date().timeIntervalSince1970))",
                        name: same > 0 ? "\(kind.name) \(same + 1)" : kind.name,
                        kind: kind.rawValue, x: r.minX, y: r.minY,
                        w: max(0.01, r.width), h: max(0.01, r.height))
        save(zones + [zone], done: "Đã thêm \(zone.name)")
    }

    private func save(_ list: [Zone], done: String? = nil) {
        saving = true
        Task {
            defer { saving = false }
            do {
                model.runtime = try await model.client.patchSettings(["zones": list.map(\.asJSON)])
                if let done { model.show(done) }
            } catch {
                model.show(error.localizedDescription, error: true)
            }
        }
    }

    private func loadSnapshot() async {
        image = nil
        if model.runtime == nil { model.runtime = try? await model.client.settingsDoc() }
        do {
            image = UIImage(data: try await model.client.snapshot())
        } catch {
            model.show("Không chụp được ảnh từ camera", error: true)
        }
    }
}

// MARK: - Settings section

/// Khoảnh khắc + cảnh báo sức khoẻ + link to the zone editor.
struct CareSettingsSection: View {
    @Environment(AppModel.self) private var model
    let runtime: RuntimeSettings
    let patch: ([String: Any]) -> Void

    var body: some View {
        Section {
            NavigationLink {
                ZoneEditorView()
            } label: {
                LabeledContent("Vùng quan sát (ăn, uống…)", value: "\(runtime.zones?.count ?? 0) vùng")
            }
            Toggle("Tự quay khoảnh khắc 10 giây", isOn: Binding(
                get: { runtime.highlights?.enabled ?? true },
                set: { patch(["highlights": ["enabled": $0]]) }))
            Stepper("Tối đa \(runtime.highlights?.maxPerDay ?? 12) clip mỗi ngày", value: Binding(
                get: { runtime.highlights?.maxPerDay ?? 12 },
                set: { patch(["highlights": ["maxPerDay": $0]]) }), in: 1...30)
            Toggle("Cảnh báo ít hoạt động / chưa ăn", isOn: Binding(
                get: { runtime.health?.alerts ?? true },
                set: { patch(["health": ["alerts": $0]]) }))
        } header: {
            Text("Ăn uống, khoảnh khắc, sức khoẻ")
        } footer: {
            Text("Cảnh báo lúc 13:00 và 18:00, so với trung bình 7 ngày trước cùng khung giờ (cần ít nhất 3 ngày dữ liệu).")
        }
    }
}

// MARK: - History sections

struct HighlightsSection: View {
    let items: [Highlight]
    let open: (String) -> Void

    var body: some View {
        Section("Khoảnh khắc") {
            if items.isEmpty { Text("Chưa có khoảnh khắc nào trong 3 ngày qua").foregroundStyle(.secondary) }
            ForEach(items) { h in
                Button { open(h.path) } label: {
                    HStack {
                        Text(h.reason == "call" ? "🗣" : "🐾")
                        VStack(alignment: .leading) {
                            Text(Formatters.dateTime(h.at))
                            Text(h.reason == "call" ? "Bé gọi bạn" : "Cử động mạnh")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: "play.circle")
                    }
                }
            }
        }
    }
}

/// Today per hour (06–20h): vocal seconds and movement, plus the daily summary text.
struct TodaySection: View {
    let activity: ActivityDay
    let report: String?

    private let hours = Array(6...19)

    /// Hour arrays can be short (older server data): missing hours count as zero.
    private func at(_ values: [Double]?, _ h: Int) -> Double {
        guard let values, values.indices.contains(h) else { return 0 }
        return values[h]
    }
    private func loud(_ h: Int) -> Double { at(activity.loudSecByHour, h) }
    private func calls(_ h: Int) -> Int { Int(at(activity.contactCallsByHour, h)) }
    private func movePercent(_ h: Int) -> Double? {
        let n = at(activity.motionSamplesByHour, h)
        return n > 0 ? at(activity.movingByHour, h) / n * 100 : nil
    }

    var body: some View {
        Section("Hôm nay của vẹt") {
            VStack(alignment: .leading, spacing: 4) {
                Text("Kêu / hót (giây mỗi giờ)").font(.caption).foregroundStyle(.secondary)
                Chart(hours, id: \.self) { h in
                    BarMark(x: .value("Giờ", h), y: .value("Giây", loud(h)))
                        .foregroundStyle(Color.orange.gradient)
                        .accessibilityLabel("\(h) giờ")
                        .accessibilityValue("kêu \(Int(loud(h))) giây, gọi \(calls(h)) lần")
                }
                .chartXScale(domain: 5.5...19.5)
                .chartXAxis { hourAxis }
                .frame(height: 80)
            }
            .padding(.vertical, 2)
            VStack(alignment: .leading, spacing: 4) {
                Text("Cử động (% thời gian, đo mỗi 15 giây)").font(.caption).foregroundStyle(.secondary)
                Chart(hours, id: \.self) { h in
                    BarMark(x: .value("Giờ", h), y: .value("%", movePercent(h) ?? 0))
                        .foregroundStyle(Color.cyan.gradient)
                        .accessibilityLabel("\(h) giờ")
                        .accessibilityValue(movePercent(h).map { "cử động \(Int($0))% thời gian" } ?? "chưa đo")
                }
                .chartXScale(domain: 5.5...19.5)
                .chartYScale(domain: 0...100)
                .chartXAxis { hourAxis }
                .frame(height: 80)
            }
            .padding(.vertical, 2)
            if let report {
                Text(report).font(.footnote).textSelection(.enabled)
            }
        }
    }

    private var hourAxis: some AxisContent {
        AxisMarks(values: [6, 9, 12, 15, 18]) { v in
            AxisValueLabel { if let h = v.as(Int.self) { Text("\(h)h") } }
        }
    }
}

/// Last days side by side: calls, movement, zone visits, lesson answers.
struct TrendSection: View {
    let days: [DaySummary]

    private struct Metric: Identifiable {
        let id: String
        let title: String
        let color: Color
        let value: (DaySummary) -> Double
    }

    private let metrics: [Metric] = [
        Metric(id: "loud", title: "Kêu / hót (phút)", color: .orange) { $0.activity.loudMinutes },
        Metric(id: "move", title: "Cử động (% thời gian)", color: .cyan) { $0.activity.movingPercent },
        Metric(id: "zones", title: "Tới vùng ăn/uống (lần)", color: .green) { $0.activity.zoneVisitTotal },
        Metric(id: "answers", title: "Bé đáp khi học (lần)", color: .pink) { Double($0.answers) },
    ]

    var body: some View {
        let list = days.reversed()
        Section("Xu hướng \(days.count) ngày") {
            ForEach(metrics) { m in
                VStack(alignment: .leading, spacing: 4) {
                    Text(m.title).font(.caption).foregroundStyle(.secondary)
                    Chart(Array(list)) { d in
                        BarMark(x: .value("Ngày", String(d.day.suffix(5))), y: .value(m.title, m.value(d)))
                            .foregroundStyle(m.color.gradient)
                    }
                    .chartXAxis(.hidden)
                    .frame(height: 70)
                }
                .padding(.vertical, 2)
            }
        }
    }
}
