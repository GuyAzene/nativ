import Foundation

/// Render-side shape for a result card. Ports `AggregatedItinerary` from
/// results.tsx. On the v2 path the server has already aggregated, so this is
/// purely a projection of one `PlanCard` onto its representative itinerary's
/// per-leg index (walk legs contribute empty arrays).
public struct TripCard: Sendable, Identifiable {
    /// Representative with transit legs augmented so `alternateLines` carries
    /// the card's full slot-line union (trip detail reads it off the leg).
    public let representative: Itinerary
    public let linesByLeg: [[String]]                 // capped, for the list glyph
    public let lineInfosByLeg: [[PlanCardLineInfo]]
    public let fullLinesByLeg: [[String]]             // uncapped, for trip detail
    public let enrichedLinesByLeg: [[String]]
    public let lineAgencyByLeg: [[String: String]]
    public let lineRouteTypeByLeg: [[String: Int]]
    public let lineHeadsignByLeg: [[String: String?]] // key present w/ nil ≠ key absent
    public let truncatedByLeg: [Int]
    public let score: Double?
    /// Server-assigned card key — unique per card (the API dedups on the displayed
    /// chain, so two cards never share a group_key). Used for list identity.
    public let groupKey: String

    /// Stable identity. MUST be the server group_key, not the itinerary signature:
    /// distinct bundle cards (e.g. "47→25" and "47→125") can be synthesized from
    /// the SAME exemplar itinerary, so they share `itinerarySignature` and would
    /// collide as a SwiftUI ForEach id — rendering one card twice (the duplicate
    /// "47→25" bug). The group_key is distinct per card. Fall back to the signature
    /// only if a card somehow arrives without a key.
    public var id: String {
        groupKey.isEmpty ? TripPresentation.itinerarySignature(representative) : groupKey
    }
}

public enum SortMode: String, Sendable, CaseIterable {
    case best
    case fastest
    case fewestTransfers = "fewest_transfers"
    case leastWalking = "least_walking"
}

public enum CardLabel: String, Sendable {
    case recommended = "RECOMMENDED"
    case fastest = "FASTEST"
    case fewestTransfers = "FEWEST_XFERS"
    case leastWalk = "LEAST_WALK"
    case earliest = "EARLIEST"
}

public enum TripPresentation {

    // ── Adapter: PlanCard → TripCard (ports cardToAggregated) ──────────────
    public static func cardToTripCard(_ card: PlanCard, itineraries: [Itinerary]) -> TripCard {
        guard card.representativeIdx >= 0, card.representativeIdx < itineraries.count else {
            return TripCard(
                representative: Itinerary(durationSeconds: 0, startTime: "", endTime: "", transfers: 0, legs: []),
                linesByLeg: [], lineInfosByLeg: [], fullLinesByLeg: [], enrichedLinesByLeg: [],
                lineAgencyByLeg: [], lineRouteTypeByLeg: [], lineHeadsignByLeg: [], truncatedByLeg: [],
                score: card.score, groupKey: card.groupKey
            )
        }
        let rep = itineraries[card.representativeIdx]
        let fullByTransitSlot: [[String]] = card.transitSlots.map { $0.lines.map(\.routeShortName) }
        let enrichedByTransitSlot: [Set<String>] = card.transitSlots.map {
            Set($0.lines.filter(\.isEnriched).map(\.routeShortName))
        }

        var slotIdx = 0
        var linesByLeg: [[String]] = []
        var lineInfosByLeg: [[PlanCardLineInfo]] = []
        var fullLinesByLeg: [[String]] = []
        var enrichedLinesByLeg: [[String]] = []
        var lineAgencyByLeg: [[String: String]] = []
        var lineRouteTypeByLeg: [[String: Int]] = []
        var lineHeadsignByLeg: [[String: String?]] = []
        var truncatedByLeg: [Int] = []
        var augmentedLegs: [PlanLeg] = []

        for leg in rep.legs {
            if leg.isWalk {
                linesByLeg.append([]); lineInfosByLeg.append([]); fullLinesByLeg.append([])
                enrichedLinesByLeg.append([]); lineAgencyByLeg.append([:]); lineRouteTypeByLeg.append([:])
                lineHeadsignByLeg.append([:]); truncatedByLeg.append(0); augmentedLegs.append(leg)
                continue
            }
            let slot = slotIdx < card.transitSlots.count ? card.transitSlots[slotIdx] : nil
            let fullLines = slotIdx < fullByTransitSlot.count ? fullByTransitSlot[slotIdx] : []
            let enrichedSet = slotIdx < enrichedByTransitSlot.count ? enrichedByTransitSlot[slotIdx] : []
            slotIdx += 1

            guard let slot else {
                linesByLeg.append([]); lineInfosByLeg.append([]); fullLinesByLeg.append(fullLines)
                enrichedLinesByLeg.append(Array(enrichedSet)); lineAgencyByLeg.append([:])
                lineRouteTypeByLeg.append([:]); lineHeadsignByLeg.append([:]); truncatedByLeg.append(0)
                augmentedLegs.append(leg)
                continue
            }
            linesByLeg.append(slot.lines.map(\.routeShortName))
            lineInfosByLeg.append(slot.lines)
            fullLinesByLeg.append(fullLines)
            enrichedLinesByLeg.append(Array(enrichedSet))

            var agencyMap: [String: String] = [:]
            var routeTypeMap: [String: Int] = [:]
            var headsignMap: [String: String?] = [:]
            for li in slot.lines {
                if !li.agencyId.isEmpty { agencyMap[li.routeShortName] = li.agencyId }
                routeTypeMap[li.routeShortName] = li.routeType
                // updateValue keeps the key present even when headsign is nil
                // (distinguishes "explicitly null" from "missing").
                headsignMap.updateValue(li.headsign, forKey: li.routeShortName)
            }
            lineAgencyByLeg.append(agencyMap)
            lineRouteTypeByLeg.append(routeTypeMap)
            lineHeadsignByLeg.append(headsignMap)
            truncatedByLeg.append(slot.truncatedCount)
            augmentedLegs.append(leg.withAlternateLines(fullLines))
        }

        let augmentedRep = Itinerary(
            durationSeconds: rep.durationSeconds, startTime: rep.startTime,
            endTime: rep.endTime, transfers: rep.transfers, legs: augmentedLegs
        )
        return TripCard(
            representative: augmentedRep,
            linesByLeg: linesByLeg, lineInfosByLeg: lineInfosByLeg,
            fullLinesByLeg: fullLinesByLeg, enrichedLinesByLeg: enrichedLinesByLeg,
            lineAgencyByLeg: lineAgencyByLeg, lineRouteTypeByLeg: lineRouteTypeByLeg,
            lineHeadsignByLeg: lineHeadsignByLeg, truncatedByLeg: truncatedByLeg,
            score: card.score, groupKey: card.groupKey
        )
    }

    // ── Signatures (identity / grouping) ───────────────────────────────────
    static func legSignature(_ l: PlanLeg) -> String {
        let fromKey = l.from.stopId ?? String(format: "%.4f,%.4f", l.from.lat, l.from.lon)
        let toKey = l.to.stopId ?? String(format: "%.4f,%.4f", l.to.lat, l.to.lon)
        return "\(l.mode.uppercased())|\(fromKey)|\(toKey)"
    }

    public static func itinerarySignature(_ it: Itinerary) -> String {
        it.legs.filter { !$0.isWalk }.map(legSignature).joined(separator: "::")
    }

    // ── Helpers ─────────────────────────────────────────────────────────────
    static func totalWalkSec(_ it: Itinerary) -> Int {
        it.legs.reduce(0) { $0 + ($1.isWalk ? $1.durationSeconds : 0) }
    }

    static func bestScore(_ c: TripCard, now: Date) -> Double {
        c.score ?? ItineraryScoring.score(c.representative, now: now)
    }

    private static func arrivalMs(_ it: Itinerary) -> Double {
        JerusalemTime.parseISO(it.endTime)?.timeIntervalSince1970 ?? .greatestFiniteMagnitude
    }

    /// Natural line sort: numeric ascending, then non-numeric lexical.
    public static func sortLines(_ lines: [String]) -> [String] {
        lines.sorted { a, b in
            let na = Int(a), nb = Int(b)
            switch (na, nb) {
            case let (.some(x), .some(y)): return x < y
            case (.some, .none): return true
            case (.none, .some): return false
            default: return a < b
            }
        }
    }

    // ── Sort ────────────────────────────────────────────────────────────────
    public static func sortByMode(_ items: [TripCard], _ mode: SortMode, now: Date = Date()) -> [TripCard] {
        switch mode {
        case .best:
            return items.sorted { bestScore($0, now: now) < bestScore($1, now: now) }
        case .fastest:
            return items.sorted { $0.representative.durationSeconds < $1.representative.durationSeconds }
        case .fewestTransfers:
            return items.sorted {
                if $0.representative.transfers != $1.representative.transfers {
                    return $0.representative.transfers < $1.representative.transfers
                }
                return $0.representative.durationSeconds < $1.representative.durationSeconds
            }
        case .leastWalking:
            return items.sorted { totalWalkSec($0.representative) < totalWalkSec($1.representative) }
        }
    }

    // ── Labels (ports computeLabels) ─────────────────────────────────────────
    // Priority: RECOMMENDED, FASTEST(≥8%), FEWEST_XFERS(unique & < rec),
    // LEAST_WALK(≤70% rec & unique), EARLIEST(≥5min). One label per card.
    public static func computeLabels(_ visible: [TripCard], now: Date = Date()) -> [String: CardLabel] {
        var labels: [String: CardLabel] = [:]
        guard !visible.isEmpty else { return labels }

        let rec = visible.min { bestScore($0, now: now) < bestScore($1, now: now) }!
        labels[rec.id] = .recommended

        // Fastest: ≥8% faster than recommended.
        let fastest = visible.min { $0.representative.durationSeconds < $1.representative.durationSeconds }!
        if fastest.id != rec.id {
            let recDur = Double(rec.representative.durationSeconds)
            let speedup = recDur > 0 ? (recDur - Double(fastest.representative.durationSeconds)) / recDur : 0
            if speedup >= 0.08, labels[fastest.id] == nil { labels[fastest.id] = .fastest }
        }

        // Fewest transfers: uniquely fewest AND fewer than recommended.
        let minX = visible.map { $0.representative.transfers }.min()!
        let fewest = visible.filter { $0.representative.transfers == minX }
        if fewest.count == 1, minX < rec.representative.transfers, labels[fewest[0].id] == nil {
            labels[fewest[0].id] = .fewestTransfers
        }

        // Least walking: ≤70% of recommended's walk and uniquely so.
        let recWalk = totalWalkSec(rec.representative)
        if recWalk > 0 {
            let least = visible.min { totalWalkSec($0.representative) < totalWalkSec($1.representative) }!
            let leastSec = totalWalkSec(least.representative)
            let tied = visible.filter { totalWalkSec($0.representative) == leastSec }
            if least.id != rec.id, tied.count == 1,
               Double(leastSec) <= 0.7 * Double(recWalk), labels[least.id] == nil {
                labels[least.id] = .leastWalk
            }
        }

        // Earliest arrival: ≥5 min earlier than recommended.
        let earliest = visible.min { arrivalMs($0.representative) < arrivalMs($1.representative) }!
        if earliest.id != rec.id,
           arrivalMs(rec.representative) - arrivalMs(earliest.representative) >= 5 * 60,
           labels[earliest.id] == nil {
            labels[earliest.id] = .earliest
        }

        return labels
    }
}

// MARK: - Boarding group (trip-detail live arrivals)

public extension TripCard {
    /// Index of the first transit (non-walk) leg of the representative — the leg the
    /// rider boards. nil for a walk-only journey.
    var boardingLegIndex: Int? {
        representative.legs.firstIndex { $0.mode.uppercased() != "WALK" }
    }

    /// The boarding pole `stop_id` where the rider catches the group's lines.
    var boardingStopId: String? {
        boardingLegIndex.flatMap { representative.legs[$0].from.stopId }
    }

    /// Union of GTFS `route_id`s for the boarding group — ALL lines of the boarding
    /// slot and ALL their variant ids (a `short_name` can map to several, e.g. line
    /// 24 = 22825 + 2362). Pass to `APIClient.upcoming(routes:)` so the live board
    /// shows the next arrival across the whole folded group, soonest first.
    var boardingRouteIds: [String] { routeIds(forLeg: boardingLegIndex ?? -1) }

    /// Indices of every transit (non-walk) leg of the representative. Each unfolds
    /// into its own group of options in the trip detail (not just the boarding leg
    /// — the onward "24/25/125/126" group must show all four, not only its rep).
    var transitLegIndices: [Int] {
        representative.legs.enumerated()
            .filter { $0.element.mode.uppercased() != "WALK" }
            .map(\.offset)
    }

    /// Union of GTFS `route_id`s for the group serving a given leg index — the
    /// onward leg's folded lines too, so `/upcoming?routes=` returns the whole
    /// group's departures, not just the representative.
    func routeIds(forLeg i: Int) -> [String] {
        guard i >= 0, i < lineInfosByLeg.count else { return [] }
        var seen = Set<String>()
        var out: [String] = []
        for info in lineInfosByLeg[i] {
            for id in info.routeIds where seen.insert(id).inserted { out.append(id) }
        }
        return out
    }

    /// The board `stop_id` for a given transit leg (where the rider boards it).
    func boardStopId(forLeg i: Int) -> String? {
        guard i >= 0, i < representative.legs.count else { return nil }
        return representative.legs[i].from.stopId
    }
}
