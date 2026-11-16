import SwiftUI
import UIKit
import WidgetKit

/// Home-screen widget: latest snapshot + time; medium adds battery/temperature.
/// iOS budgets widget refreshes; 15 minutes is the realistic cadence — asking
/// for more is ignored and only burns the budget.
struct SnapshotEntry: TimelineEntry {
    var date: Date
    var image: UIImage?
    var battery: Int?
    var charging: Bool
    var temperature: Double?
    var cameraOK: Bool
    var error: String?
}

struct SnapshotProvider: TimelineProvider {
    func placeholder(in context: Context) -> SnapshotEntry {
        SnapshotEntry(date: .now, image: nil, battery: 80, charging: true, temperature: 33.5, cameraOK: true)
    }

    func getSnapshot(in context: Context, completion: @escaping (SnapshotEntry) -> Void) {
        if context.isPreview {
            completion(placeholder(in: context))
            return
        }
        Task { completion(await fetch()) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SnapshotEntry>) -> Void) {
        Task {
            let entry = await fetch()
            completion(Timeline(entries: [entry], policy: .after(.now.addingTimeInterval(15 * 60))))
        }
    }

    private func fetch() async -> SnapshotEntry {
        let settings = ServerSettings.load()
        guard settings.isConfigured else {
            return SnapshotEntry(date: .now, image: nil, battery: nil, charging: false, temperature: nil, cameraOK: false,
                                 error: "Mở app để đăng nhập")
        }
        let client = APIClient(settings: settings, clientName: "ios-widget")
        async let statusTask = try? client.status()
        async let imageTask = try? client.snapshot()
        let status = await statusTask
        let data = await imageTask
        // Widgets have a tight memory limit: downscale before handing to SwiftUI.
        let image = data.flatMap { UIImage(data: $0) }.flatMap { $0.preparingThumbnail(of: CGSize(width: 640, height: 360)) }
        return SnapshotEntry(
            date: .now,
            image: image,
            battery: status?.device.battery?.level,
            charging: status?.device.battery?.charging ?? false,
            temperature: status?.device.battery?.temperatureC,
            cameraOK: status?.device.camera.alive ?? false,
            error: image == nil ? "Không lấy được ảnh" : nil
        )
    }
}

struct SnapshotWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: SnapshotEntry

    var body: some View {
        switch family {
        case .systemMedium:
            HStack(spacing: 10) {
                photo
                VStack(alignment: .leading, spacing: 6) {
                    Text("🐦 BirdMonitor").font(.caption.bold())
                    if let b = entry.battery {
                        Label("\(b)%\(entry.charging ? " ⚡" : "")", systemImage: "battery.75").font(.caption)
                    }
                    if let t = entry.temperature {
                        Label(String(format: "%.1f°C", t), systemImage: "thermometer.medium")
                            .font(.caption).foregroundStyle(t >= 40 ? .red : .primary)
                    }
                    Label(entry.cameraOK ? "Camera OK" : "Camera lỗi", systemImage: "camera")
                        .font(.caption).foregroundStyle(entry.cameraOK ? Color.secondary : Color.red)
                    Spacer(minLength: 0)
                    Text(entry.date, style: .time).font(.caption2).foregroundStyle(.secondary)
                }
                .frame(maxWidth: 110, alignment: .leading)
            }
        default:
            photo
        }
    }

    private var photo: some View {
        ZStack(alignment: .bottomLeading) {
            if let image = entry.image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Color.black
                Text(entry.error ?? "—").font(.caption2).foregroundStyle(.secondary).padding(6)
            }
            if family == .systemSmall, entry.image != nil {
                Text(entry.date, style: .time)
                    .font(.caption2.bold())
                    .padding(.horizontal, 5).padding(.vertical, 2)
                    .background(.black.opacity(0.55), in: Capsule())
                    .foregroundStyle(.white)
                    .padding(6)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}

@main
struct BirdMonitorWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "BirdMonitorSnapshot", provider: SnapshotProvider()) { entry in
            SnapshotWidgetView(entry: entry)
                .containerBackground(.black, for: .widget)
        }
        .configurationDisplayName("Vẹt nhà mình")
        .description("Ảnh mới nhất từ camera, cập nhật khoảng 15 phút một lần.")
        .supportedFamilies([.systemSmall, .systemMedium])
        .contentMarginsDisabled()
    }
}
