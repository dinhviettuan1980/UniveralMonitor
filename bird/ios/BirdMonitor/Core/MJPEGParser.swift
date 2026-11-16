import Foundation

/// Incremental parser for multipart/x-mixed-replace MJPEG streams.
///
/// Splits on the multipart boundary when known and falls back to JPEG SOI/EOI
/// markers otherwise. The internal buffer is bounded: if no complete frame shows
/// up within `maxBufferBytes`, the buffer is dropped and the parser resyncs, so a
/// corrupt stream can never grow memory without limit.
struct MJPEGParser {
    private var buffer = Data()
    private let delimiter: Data?
    let maxBufferBytes: Int

    private static let soi = Data([0xFF, 0xD8])
    private static let eoi = Data([0xFF, 0xD9])

    init(boundary: String?, maxBufferBytes: Int = 8 * 1024 * 1024) {
        if let b = boundary, !b.isEmpty {
            let trimmed = b.hasPrefix("--") ? String(b.dropFirst(2)) : b
            delimiter = Data("--\(trimmed)".utf8)
        } else {
            delimiter = nil
        }
        self.maxBufferBytes = maxBufferBytes
    }

    /// Extract the boundary parameter from a Content-Type header value.
    static func boundary(fromContentType contentType: String?) -> String? {
        guard let ct = contentType, let range = ct.range(of: "boundary=", options: .caseInsensitive) else { return nil }
        var value = ct[range.upperBound...].split(separator: ";").first.map(String.init) ?? ""
        value = value.trimmingCharacters(in: CharacterSet(charactersIn: "\" "))
        return value.isEmpty ? nil : value
    }

    var bufferedBytes: Int { buffer.count }

    /// Feed bytes; returns complete JPEG frames found so far (oldest first).
    mutating func append(_ chunk: Data) -> [Data] {
        buffer.append(chunk)
        var frames: [Data] = []
        if let delimiter {
            drainByBoundary(delimiter, into: &frames)
        } else {
            drainByMarkers(into: &frames)
        }
        if buffer.count > maxBufferBytes { buffer.removeAll(keepingCapacity: false) }
        return frames
    }

    private mutating func drainByBoundary(_ delim: Data, into frames: inout [Data]) {
        while let start = buffer.range(of: delim) {
            guard let next = buffer.range(of: delim, in: start.upperBound..<buffer.endIndex) else {
                if start.lowerBound > buffer.startIndex { buffer = Data(buffer[start.lowerBound...]) }
                return
            }
            if let jpeg = Self.jpeg(in: buffer[start.upperBound..<next.lowerBound]) { frames.append(jpeg) }
            buffer = Data(buffer[next.lowerBound...])
        }
    }

    private mutating func drainByMarkers(into frames: inout [Data]) {
        while true {
            guard let soi = buffer.range(of: Self.soi) else {
                buffer.removeAll(keepingCapacity: true)
                return
            }
            guard let eoi = buffer.range(of: Self.eoi, in: soi.upperBound..<buffer.endIndex) else {
                if soi.lowerBound > buffer.startIndex { buffer = Data(buffer[soi.lowerBound...]) }
                return
            }
            frames.append(Data(buffer[soi.lowerBound..<eoi.upperBound]))
            buffer = Data(buffer[eoi.upperBound...])
        }
    }

    /// The JPEG inside one multipart part (headers stripped).
    private static func jpeg(in part: Data) -> Data? {
        guard let soi = part.range(of: soi), let eoi = part.range(of: eoi, options: .backwards),
              eoi.lowerBound > soi.lowerBound else { return nil }
        return Data(part[soi.lowerBound..<eoi.upperBound])
    }
}
