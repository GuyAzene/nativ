import Foundation

extension Date {
    /// ISO-8601 with milliseconds in UTC, e.g. "2026-06-04T09:00:00.000Z" —
    /// the shape the server's /plan `time` parameter expects.
    var iso8601: String { Self.isoFormatter.string(from: self) }

    nonisolated(unsafe) private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}
