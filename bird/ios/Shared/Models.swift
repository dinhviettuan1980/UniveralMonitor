import Foundation

// Swift mirror of shared/src/protocol.ts. Fields the app does not use are omitted;
// optionals keep decoding tolerant of server-side additions.

struct BatteryInfo: Codable, Hashable {
    var level: Int
    var temperatureC: Double
    var charging: Bool
    var plugged: String
    var health: String
    var updatedAt: String
}

struct DeviceStatus: Codable, Hashable {
    struct Adb: Codable, Hashable {
        var connected: Bool
        var target: String
        var lastError: String?
    }
    struct Camera: Codable, Hashable {
        var alive: Bool
        var consecutiveFailures: Int
        var lastOkAt: String?
        var restarting: Bool
        /// "front" | "back"; nil on older servers.
        var facing: String?
        /// 100 = 1x … 800 = 8x.
        var zoom: Double?
    }
    struct Thermal: Codable, Hashable {
        var state: String
        var streamPausedUntil: String?
        var degradedResolution: Bool
    }
    /// The BirdMonitor Android app on the phone (camera, microphone, battery over the Internet).
    struct Phone: Codable, Hashable {
        var connected: Bool
        var model: String?
        var android: String?
        var app: String?
        var since: String?
        var cameraError: String?
    }
    /// target "" = ADB not configured (phone app only).
    var adb: Adb
    var phone: Phone?
    /// "app" | "ipwebcam": where video/audio come from.
    var source: String?
    var camera: Camera
    var battery: BatteryInfo?
    var thermal: Thermal
    var screenOn: Bool?
}

struct Banner: Codable, Hashable, Identifiable {
    var id: String
    var severity: String
    var message: String
    var since: String
}

struct PlaybackItem: Codable, Hashable, Identifiable {
    var id: String
    var kind: String
    var label: String
    var status: String
    var source: String
    var createdAt: String
    var startedAt: String?
    var finishedAt: String?
    var durationSec: Double?
    var error: String?
}

struct PlaybackState: Codable, Hashable {
    var current: PlaybackItem?
    var queue: [PlaybackItem]
    var maxQueue: Int
}

struct MediaBudget: Codable, Hashable {
    var usedTodaySec: Double
    var dailyLimitSec: Double
    var continuousSec: Double
    var continuousLimitSec: Double
}

struct LightStatus: Codable, Hashable {
    var available: Bool
    var on: Bool?
    var autoOffAt: String?
}

/// Phone charger on a Tapo plug (smart charging); absent when not configured.
struct ChargerStatus: Codable, Hashable {
    var found: Bool
    var reachable: Bool
    var on: Bool?
    var auto: Bool
    var holdUntil: String?
    var min: Int
    var max: Int
    var nickname: String?
    var ip: String?
}

struct StatusResponse: Codable, Hashable {
    struct Triggers: Codable, Hashable {
        var contactCall: String?
        var nightFright: String?
    }
    struct Streams: Codable, Hashable {
        var videoClients: Int
        var audioClients: Int
        var videoUpstream: Bool
    }
    struct Disk: Codable, Hashable {
        var totalBytes: Double
        var freeBytes: Double
        var recordingsBytes: Double
        var recordingsCapBytes: Double
    }
    var ok: Bool
    var serverTime: String
    var uptimeSec: Double
    var device: DeviceStatus
    var disk: Disk
    var light: LightStatus
    var charger: ChargerStatus?
    var playback: PlaybackState
    var mediaBudget: MediaBudget
    var ambient: AmbientStatus?
    /// How sound reaches the phone: "speaker" page, "adb", "audioin" or "none".
    var talkRoute: String?
    var speaker: SpeakerStatus?
    var call: CallStatus?
    var screen: ScreenStatus?
    var trainingRunning: Bool?
    var lastTriggers: Triggers
    var streams: Streams
    var banners: [Banner]
}

struct TrainingSession: Codable, Hashable, Identifiable {
    struct Response: Codable, Hashable {
        var path: String
        var at: String
        var loudSec: Double
        /// Phrase played just before the bird answered.
        var phrase: String?
        /// Whistled seconds and which library whistle it sounded like.
        var whistleSec: Double?
        var melody: String?
        /// The answer imitated the phrase being taught.
        var imitated: Bool?
    }
    var id: String
    var startedAt: String
    var endedAt: String?
    var soundName: String
    var plays: Int
    var responses: [Response]
    /// Answers that imitated the phrase being taught.
    var imitations: Int?
    var note: String?
}

/// Sustained whistling outside lessons, recorded and compared with the library whistles.
struct WhistleBout: Codable, Hashable, Identifiable {
    var id: String
    var startedAt: String
    var durationSec: Double
    var whistleSec: Double
    var path: String
    var phrases: Int
    var summary: String
    var duringAmbient: Bool
    var matched: Bool { !(matches ?? []).isEmpty }
    var matches: [Match]?

    struct Match: Codable, Hashable {
        var name: String
        var count: Int
        var partial: Int
    }
}

struct WhistlesOverview: Codable {
    var recording: Bool
    var bouts: [WhistleBout]
}

struct TrainingOverview: Codable {
    var phrase: String?
    var sessions: [TrainingSession]
}

struct SpeakerStatus: Codable, Hashable {
    struct Battery: Codable, Hashable {
        var level: Int
        var charging: Bool
        var at: String
    }
    var connected: Bool
    var battery: Battery?
    /// "video", "picture", "call" on pages that can show things; empty/nil = old page.
    var caps: [String]?
    var canCall: Bool { caps?.contains("call") == true }
}

struct CallStatus: Codable, Hashable {
    var active: Bool
    var since: String?
    var video: Bool
}

struct ScreenStatus: Codable, Hashable {
    var playing: Bool
    var soundName: String?
    var usedTodaySec: Double
    var limitSec: Double
}

/// How the bird behaved during music, a nature video or a call, vs. just before.
struct ReactionSession: Codable, Hashable, Identifiable {
    var id: String
    var kind: String // ambient | screen | call
    var soundId: String?
    var name: String
    var startedAt: String
    var endedAt: String
    var durationSec: Double
    var summary: String
    var verdict: Int
}

struct ReactionsOverview: Codable {
    var sessions: [ReactionSession]
}

/// A YouTube link being added to the library.
struct SoundImport: Codable, Hashable, Identifiable {
    var id: String
    var url: String
    var name: String
    var status: String // downloading | converting | done | failed
    var startedAt: String
    var soundId: String?
    var error: String?
}

struct AmbientStatus: Codable, Hashable {
    var enabled: Bool
    var playing: Bool
    var soundName: String?
    var blockUsedSec: Double
    var blockLimitSec: Double
    /// Only in POST /api/ambient responses: why music did not start.
    var reason: String?
}

struct Sound: Codable, Hashable, Identifiable {
    var id: String
    var name: String
    var category: String
    var durationSec: Double
    var sizeBytes: Double
    var createdAt: String
    var containsBirdVideo: Bool
    var isVideo: Bool?
    var picture: String?
    var paused: Bool?

    var emoji: String {
        if let picture { return picture }
        if containsBirdVideo || isVideo == true { return "🎞" }
        switch category {
        case "whistle": return "🎵"
        case "voice": return "🗣"
        case "ambient": return "🌿"
        default: return "🔊"
        }
    }
}

struct LogEntry: Codable, Hashable, Identifiable {
    var id: String
    var at: String
    var level: String
    var category: String
    var message: String
}

struct AlertEvent: Codable, Hashable, Identifiable {
    var id: String
    var type: String
    var severity: String
    var title: String
    var body: String
    var at: String
    var snapshotPath: String?
    var audioPath: String?
}

struct MediaFile: Codable, Hashable, Identifiable {
    var name: String
    var path: String
    var sizeBytes: Double
    var createdAt: String
    var durationSec: Double?
    var id: String { path }
}

struct TimelapseDay: Codable, Hashable, Identifiable {
    var date: String
    var frames: Int
    var video: MediaFile?
    var id: String { date }
}

struct RecordingsResponse: Codable {
    var clips: [MediaFile]
    var recordings: [MediaFile]
}

struct MediaToken: Codable {
    var token: String
    var expiresAt: String
}

struct PlaybackAccepted: Codable {
    var item: PlaybackItem
}

struct ScheduleEntry: Codable, Hashable, Identifiable {
    var id: String
    var time: String
    var action: String
    var enabled: Bool
}

/// Area of the raw camera image (0...1): food cup, water cup…
struct Zone: Codable, Hashable, Identifiable {
    var id: String
    var name: String
    var kind: String // food | water | perch | other
    var x: Double
    var y: Double
    var w: Double
    var h: Double

    var asJSON: [String: Any] { ["id": id, "name": name, "kind": kind, "x": x, "y": y, "w": w, "h": h] }
}

struct Highlight: Codable, Hashable, Identifiable {
    var id: String
    var at: String
    var reason: String // call | motion
    var path: String
    var durationSec: Double
}

struct ActivityDay: Codable, Hashable {
    var day: String
    var loudSecByHour: [Double]
    var contactCallsByHour: [Double]
    var motionSamplesByHour: [Double]?
    var movingByHour: [Double]?
    var zoneVisits: [String: Double]?

    var loudMinutes: Double { loudSecByHour.reduce(0, +) / 60 }
    var movingPercent: Double {
        let n = (motionSamplesByHour ?? []).reduce(0, +)
        return n > 0 ? (movingByHour ?? []).reduce(0, +) / n * 100 : 0
    }
    var zoneVisitTotal: Double { (zoneVisits ?? [:]).values.reduce(0, +) }
}

struct DaySummary: Codable, Hashable, Identifiable {
    var day: String
    var activity: ActivityDay
    var lessons: Int
    var answers: Int
    var id: String { day }
}

struct RuntimeSettings: Codable, Hashable {
    struct Highlights: Codable, Hashable {
        var enabled: Bool
        var maxPerDay: Int
    }
    struct Health: Codable, Hashable {
        var alerts: Bool
    }
    struct Schedule: Codable, Hashable {
        var enabled: Bool
        var entries: [ScheduleEntry]
    }
    struct Audio: Codable, Hashable {
        var talkVolumePercent: Int
        /// Nil on servers older than the ambient switch (treated as on).
        var ambientEnabled: Bool?
        var ambientVolumePercent: Int
        var ambientSoundId: String?
        var whistleSoundId: String?
        var ambientSessionMin: Int
        var ambientBreakMin: Int
    }
    struct ContactCall: Codable, Hashable {
        var enabled: Bool
        var thresholdDb: Double
        var windowSec: Int
        var minLoudSec: Int
        var cooldownMin: Int
        var autoReplyEnabled: Bool?
        var autoReplyAfterMin: Int?
    }
    struct Training: Codable, Hashable {
        var enabled: Bool
        var soundId: String?
        var curriculum: [String]?
        var stage: Int?
        var times: [String]
        var sessionMin: Int
        var gapSec: Int
    }
    struct NightFright: Codable, Hashable {
        var enabled: Bool
        var start: String
        var end: String
        var audioThresholdDb: Double
        var motionThreshold: Double
        var lightAutoOffMin: Int
        var cooldownMin: Int
    }
    struct Detection: Codable, Hashable {
        var contactCall: ContactCall
        var nightFright: NightFright
    }
    var schedule: Schedule
    var audio: Audio
    var detection: Detection
    var training: Training?
    var zones: [Zone]?
    var highlights: Highlights?
    var health: Health?
    var birdVideoWarningAcknowledged: Bool
}

struct APIErrorBody: Codable {
    struct Inner: Codable {
        var code: String
        var message: String
    }
    var error: Inner
}

/// Server → client WebSocket messages.
enum LiveMessage {
    case status(StatusResponse)
    case audioLevel(rmsDb: Double, peakDb: Double)
    case playback(PlaybackState)
    case alert(AlertEvent)
    case log(LogEntry)
    case unknown

    private struct Envelope: Decodable { var type: String }
    private struct StatusMsg: Decodable { var status: StatusResponse }
    private struct LevelMsg: Decodable { var rmsDb: Double; var peakDb: Double }
    private struct PlaybackMsg: Decodable { var playback: PlaybackState }
    private struct AlertMsg: Decodable { var alert: AlertEvent }
    private struct LogMsg: Decodable { var entry: LogEntry }

    static func decode(_ data: Data) throws -> LiveMessage {
        let d = JSONDecoder()
        switch try d.decode(Envelope.self, from: data).type {
        case "hello", "status": return .status(try d.decode(StatusMsg.self, from: data).status)
        case "audio_level":
            let m = try d.decode(LevelMsg.self, from: data)
            return .audioLevel(rmsDb: m.rmsDb, peakDb: m.peakDb)
        case "playback": return .playback(try d.decode(PlaybackMsg.self, from: data).playback)
        case "alert": return .alert(try d.decode(AlertMsg.self, from: data).alert)
        case "log": return .log(try d.decode(LogMsg.self, from: data).entry)
        default: return .unknown
        }
    }
}
