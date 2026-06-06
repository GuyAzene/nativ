import Foundation

/// Asia/Jerusalem-aware time helpers, ported 1:1 from the RN app
/// (`lib/format.ts` + `lib/api.ts` minutesUntil). Two distinct time kinds:
///  - GTFS "HH:MM:SS" wall-clock strings (Jerusalem, may exceed 24h for the
///    rolling service day) — handled by `gtfsSeconds` / `minutesUntil` / `formatGtfsHms`.
///  - ISO 8601 instants (start_time, predicted_arrival_time) — parsed to `Date`
///    and formatted back through a Jerusalem-locked formatter.
public enum JerusalemTime {
    public static let zone = TimeZone(identifier: "Asia/Jerusalem")!

    private static let calendar: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = zone
        return c
    }()

    /// Seconds since Jerusalem midnight for `now`.
    public static func nowSecondsInJerusalem(_ now: Date = Date()) -> Int {
        let c = calendar.dateComponents([.hour, .minute, .second], from: now)
        return (c.hour ?? 0) * 3600 + (c.minute ?? 0) * 60 + (c.second ?? 0)
    }

    /// Parse a GTFS "HH:MM:SS" (HH may be ≥ 24) to seconds-since-service-midnight.
    public static func gtfsSeconds(_ t: String) -> Int {
        let p = t.split(separator: ":").map { Int($0) ?? 0 }
        let h = p.indices.contains(0) ? p[0] : 0
        let m = p.indices.contains(1) ? p[1] : 0
        let s = p.indices.contains(2) ? p[2] : 0
        return h * 3600 + m * 60 + s
    }

    /// Whole minutes until a "HH:MM:SS" departure in Jerusalem wall-clock,
    /// clamped to 0 (a slightly-stale "after now" row still renders sensibly).
    public static func minutesUntil(_ departureHHMMSS: String, now: Date = Date()) -> Int {
        let dep = gtfsSeconds(departureHHMMSS)
        let nowS = nowSecondsInJerusalem(now)
        return max(0, Int((Double(dep - nowS) / 60.0).rounded()))
    }

    /// "<1 min" / "45 min" / "1h" / "1h 45m".
    public static func formatDuration(_ seconds: Int) -> String {
        if seconds < 60 { return "<1 min" }
        let totalMin = Int((Double(seconds) / 60.0).rounded())
        if totalMin < 60 { return "\(totalMin) min" }
        let h = totalMin / 60
        let m = totalMin % 60
        return m == 0 ? "\(h)h" : "\(h)h \(m)m"
    }

    // ISO instant parsing (with and without fractional seconds). Foundation
    // formatters are thread-safe for formatting and these are read-only after
    // init, so `nonisolated(unsafe)` is correct under Swift 6 strict concurrency.
    nonisolated(unsafe) private static let isoParsers: [ISO8601DateFormatter] = {
        let withFrac = ISO8601DateFormatter()
        withFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return [withFrac, plain]
    }()

    public static func parseISO(_ s: String) -> Date? {
        for f in isoParsers { if let d = f.date(from: s) { return d } }
        return nil
    }

    private static let hhmm: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_GB")
        f.timeZone = zone
        f.dateFormat = "HH:mm"
        return f
    }()

    /// "HH:MM" (24h, Jerusalem) for an ISO instant. Empty if unparseable.
    public static func formatTime(_ iso: String) -> String {
        guard let d = parseISO(iso) else { return "" }
        return hhmm.string(from: d)
    }

    public static func formatTimeRange(_ startIso: String, _ endIso: String) -> String {
        "\(formatTime(startIso)) → \(formatTime(endIso))"
    }

    /// Compact ETA label for an upcoming departure/arrival: "Now" (≤0 min),
    /// "N min" (≤ `clockThreshold`, default 60), else the wall-clock time so a long
    /// wait reads as a time, not a big minute count (Guy's call — applies to the
    /// live boarding board and to future-departure trip planning). Pass the GTFS
    /// "HH:MM:SS" the minutes were computed from; the clock form is `formatGtfsHms`.
    public static func etaLabel(minutes: Int, gtfs: String, clockThreshold: Int = 60) -> String {
        if minutes <= 0 { return "Now" }
        if minutes <= clockThreshold { return "\(minutes) min" }
        return formatGtfsHms(gtfs)
    }

    /// Same as `etaLabel` but the source time is an ISO instant (start_time /
    /// predicted_arrival_time) — used where the minute count was derived from a
    /// `Date`, e.g. a journey card's departure or a live predicted arrival.
    public static func etaLabel(minutes: Int, iso: String, clockThreshold: Int = 60) -> String {
        if minutes <= 0 { return "Now" }
        if minutes <= clockThreshold { return "\(minutes) min" }
        return formatTime(iso)
    }

    /// "HH:MM" for a GTFS "HH:MM:SS" wall-clock string (mod 24h for overflow).
    public static func formatGtfsHms(_ t: String) -> String {
        let sec = gtfsSeconds(t) % 86400
        let h = (sec / 3600) % 24
        let m = (sec % 3600) / 60
        return String(format: "%02d:%02d", h, m)
    }

    /// Realtime delay (live − scheduled) in minutes; nil if either side missing.
    public static func delayMinutes(scheduledIso: String?, liveIso: String?) -> Int? {
        guard let s = scheduledIso, let l = liveIso,
              let sd = parseISO(s), let ld = parseISO(l) else { return nil }
        return Int((ld.timeIntervalSince(sd) / 60.0).rounded())
    }

    /// "On time" / "5 min late" / "2 min early". nil when nothing to say or the
    /// delta is implausibly large (>180 min = stale RT artifact → caller shows "Live").
    public static func formatDelay(_ minutes: Int?) -> String? {
        guard let m = minutes, abs(m) <= 180 else { return nil }
        if m == 0 { return "On time" }
        return m > 0 ? "\(m) min late" : "\(-m) min early"
    }
}
