import Testing
import Foundation
@testable import NativCore

@Suite struct JerusalemTimeTests {
    @Test func formatDuration() {
        #expect(JerusalemTime.formatDuration(30) == "<1 min")
        #expect(JerusalemTime.formatDuration(45 * 60) == "45 min")
        #expect(JerusalemTime.formatDuration(3600) == "1h")
        #expect(JerusalemTime.formatDuration(105 * 60) == "1h 45m")
    }

    @Test func gtfsSecondsAndFormat() {
        #expect(JerusalemTime.gtfsSeconds("25:30:00") == 25 * 3600 + 30 * 60)
        #expect(JerusalemTime.formatGtfsHms("25:30:00") == "01:30") // service-day overflow
        #expect(JerusalemTime.formatGtfsHms("08:05:00") == "08:05")
    }

    @Test func formatDelay() {
        #expect(JerusalemTime.formatDelay(0) == "On time")
        #expect(JerusalemTime.formatDelay(5) == "5 min late")
        #expect(JerusalemTime.formatDelay(-2) == "2 min early")
        #expect(JerusalemTime.formatDelay(200) == nil) // stale RT artifact
        #expect(JerusalemTime.formatDelay(nil) == nil)
    }

    @Test func formatTimeISO() {
        // 2026-06-04T06:00:00Z == 09:00 Jerusalem (IDT, UTC+3)
        #expect(JerusalemTime.formatTime("2026-06-04T06:00:00Z") == "09:00")
        #expect(JerusalemTime.formatTime("2026-06-04T09:04:06.000+03:00") == "09:04")
    }

    @Test func minutesUntil() {
        var c = DateComponents()
        c.year = 2026; c.month = 6; c.day = 4; c.hour = 8; c.minute = 0; c.second = 0
        c.timeZone = JerusalemTime.zone
        let now = Calendar(identifier: .gregorian).date(from: c)!
        #expect(JerusalemTime.minutesUntil("08:10:00", now: now) == 10)
        #expect(JerusalemTime.minutesUntil("07:50:00", now: now) == 0) // clamped
    }
}
