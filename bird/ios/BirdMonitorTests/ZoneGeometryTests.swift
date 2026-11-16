import XCTest
@testable import BirdMonitor

final class ZoneGeometryTests: XCTestCase {
    func testRawAndDisplayAreInverses() {
        for r in [0, 90, 180, 270] {
            for (x, y) in [(0.1, 0.2), (0.9, 0.05), (0.5, 0.5)] {
                let d = ZoneGeometry.toDisplay(x, y, r)
                let back = ZoneGeometry.toRaw(d, r)
                XCTAssertEqual(back.x, x, accuracy: 1e-9)
                XCTAssertEqual(back.y, y, accuracy: 1e-9)
            }
        }
    }

    /// Must match the web (CSS rotate is clockwise) so zones line up on both.
    func testClockwiseLikeTheWeb() {
        XCTAssertEqual(ZoneGeometry.toDisplay(0, 0, 90), CGPoint(x: 1, y: 0))
        XCTAssertEqual(ZoneGeometry.toDisplay(0, 0, 180), CGPoint(x: 1, y: 1))
        XCTAssertEqual(ZoneGeometry.toDisplay(0, 0, 270), CGPoint(x: 0, y: 1))
    }

    func testDisplayRectOfAZone() {
        let z = Zone(id: "f", name: "Cốc ăn", kind: "food", x: 0.1, y: 0.2, w: 0.2, h: 0.1)
        let r = ZoneGeometry.displayRect(z, 180)
        XCTAssertEqual(r.minX, 0.7, accuracy: 1e-9)
        XCTAssertEqual(r.minY, 0.7, accuracy: 1e-9)
        XCTAssertEqual(r.width, 0.2, accuracy: 1e-9)
    }
}
