import XCTest
@testable import BirdMonitor

final class MJPEGParserTests: XCTestCase {
    private func jpeg(_ size: Int, fill: UInt8 = 7) -> Data {
        Data([0xFF, 0xD8]) + Data(repeating: fill, count: size) + Data([0xFF, 0xD9])
    }

    private func part(_ body: Data, boundary: String) -> Data {
        Data("--\(boundary)\r\nContent-Type: image/jpeg\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body + Data("\r\n".utf8)
    }

    func testBoundaryExtraction() {
        XCTAssertEqual(MJPEGParser.boundary(fromContentType: "multipart/x-mixed-replace; boundary=birdmonitorframe"), "birdmonitorframe")
        XCTAssertEqual(MJPEGParser.boundary(fromContentType: "multipart/x-mixed-replace;boundary=\"abc\""), "abc")
        XCTAssertNil(MJPEGParser.boundary(fromContentType: "image/jpeg"))
        XCTAssertNil(MJPEGParser.boundary(fromContentType: nil))
    }

    func testSplitsFramesAcrossArbitraryChunks() {
        var parser = MJPEGParser(boundary: "frame")
        let stream = part(jpeg(10), boundary: "frame") + part(jpeg(20), boundary: "frame") + part(jpeg(30), boundary: "frame") + Data("--frame".utf8)
        var frames: [Data] = []
        var i = 0
        while i < stream.count {
            let end = min(stream.count, i + 7)
            frames += parser.append(stream.subdata(in: i..<end))
            i = end
        }
        XCTAssertEqual(frames.map(\.count), [14, 24, 34])
        XCTAssertEqual(frames.first?.prefix(2), Data([0xFF, 0xD8]))
        XCTAssertEqual(frames.last?.suffix(2), Data([0xFF, 0xD9]))
    }

    func testBoundaryWithLeadingDashes() {
        var parser = MJPEGParser(boundary: "--frame")
        let frames = parser.append(part(jpeg(5), boundary: "frame") + Data("--frame".utf8))
        XCTAssertEqual(frames.count, 1)
    }

    func testMarkerFallbackWithoutBoundary() {
        var parser = MJPEGParser(boundary: nil)
        let frames = parser.append(Data("junk".utf8) + jpeg(5) + Data("xx".utf8) + jpeg(6))
        XCTAssertEqual(frames.map(\.count), [9, 10])
    }

    func testBufferIsBoundedWhenNoFrameCompletes() {
        var parser = MJPEGParser(boundary: "frame", maxBufferBytes: 1024)
        for _ in 0..<100 {
            XCTAssertTrue(parser.append(Data(repeating: 1, count: 100)).isEmpty)
        }
        XCTAssertLessThanOrEqual(parser.bufferedBytes, 1024)
    }

    func testRecoversAfterGarbage() {
        var parser = MJPEGParser(boundary: "frame", maxBufferBytes: 512)
        _ = parser.append(Data(repeating: 0xAA, count: 600))
        let frames = parser.append(part(jpeg(8), boundary: "frame") + Data("--frame".utf8))
        XCTAssertEqual(frames.count, 1)
    }
}
