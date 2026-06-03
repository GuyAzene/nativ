import Foundation

/// Generalized-cost itinerary scoring, ported 1:1 from `lib/api.ts`
/// `scoreItinerary` / `SCORE_WEIGHTS` / `MODE_FACTOR` (calibrated to HSL/Entur/
/// Trimet OTP2 deployments). Lower is better. Used for the "Best" sort fallback
/// (the v2 server already provides `card.score`; this matches it / fills gaps).
public enum ItineraryScoring {
    public struct Weights: Sendable {
        public let inVehicle: Double
        public let walk: Double
        public let initialWait: Double
        public let transferWait: Double
        public let transferPenalty: Double
    }
    public static let weights = Weights(
        inVehicle: 1.0, walk: 1.75, initialWait: 1.0, transferWait: 0.7, transferPenalty: 0.0
    )

    static let modeFactor: [String: Double] = [
        "RAIL": 0.85, "REGIONAL_RAIL": 0.85, "TRAIN": 0.85, "SUBWAY": 0.85,
        "TRAM": 0.95, "LIGHT_RAIL": 0.95, "BUS": 1.0,
    ]

    /// Seconds-equivalent generalized cost. `now` reflects the initial-wait
    /// penalty ("time to kill before the first leg leaves").
    public static func score(_ it: Itinerary, now: Date = Date()) -> Double {
        var score = 0.0

        if let start = JerusalemTime.parseISO(it.startTime) {
            let initialWait = max(0, start.timeIntervalSince(now))
            score += initialWait * weights.initialWait
        }

        for (i, leg) in it.legs.enumerated() {
            let mode = leg.mode.uppercased()
            if mode == "WALK" {
                score += Double(leg.durationSeconds) * weights.walk
            } else {
                score += Double(leg.durationSeconds) * weights.inVehicle * (modeFactor[mode] ?? 1.0)
            }
            // mid-trip transfer dwell
            if i + 1 < it.legs.count,
               let end = JerusalemTime.parseISO(leg.endTime),
               let nextStart = JerusalemTime.parseISO(it.legs[i + 1].startTime) {
                let gap = nextStart.timeIntervalSince(end)
                if gap > 0 { score += gap * weights.transferWait }
            }
        }

        score += Double(it.transfers) * weights.transferPenalty
        return score
    }
}
