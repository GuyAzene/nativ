import Foundation

// DTOs for the routing endpoints, decoded verbatim from the unchanged server
// (POST /plan/otp2, fallback /plan?pipeline=v2). Only fields the UI reads are
// decoded; envelope extras (diagnostics/tier/variants/score_breakdown) are
// intentionally omitted so a backend addition can't break decoding.

public struct PlanRequest: Codable, Sendable {
    public struct Point: Codable, Sendable {
        public let lat: Double
        public let lon: Double
        public init(lat: Double, lon: Double) { self.lat = lat; self.lon = lon }
    }
    public let from: Point
    public let to: Point
    public let time: String?       // ISO; omitted when nil → "now"
    public let arriveBy: Bool?
    public init(from: Point, to: Point, time: String? = nil, arriveBy: Bool? = nil) {
        self.from = from; self.to = to; self.time = time; self.arriveBy = arriveBy
    }
}

public struct IntermediateStop: Codable, Sendable, Hashable {
    public let stopId: String
    public let stopName: String
    public let arrivalTime: String       // GTFS "HH:MM:SS"
    public let departureTime: String
    enum CodingKeys: String, CodingKey {
        case stopId = "stop_id", stopName = "stop_name"
        case arrivalTime = "arrival_time", departureTime = "departure_time"
    }
}

public struct PlanLegEndpoint: Codable, Sendable, Hashable {
    public let name: String
    public let lat: Double
    public let lon: Double
    public let stopId: String?
    public let parentStation: String?
    public let stopCode: String?
    enum CodingKeys: String, CodingKey {
        case name, lat, lon
        case stopId = "stop_id", parentStation = "parent_station", stopCode = "stop_code"
    }
}

public struct PlanLeg: Codable, Sendable, Hashable {
    public let mode: String
    public let from: PlanLegEndpoint
    public let to: PlanLegEndpoint
    public let startTime: String         // ISO
    public let endTime: String
    public let durationSeconds: Int
    public let distanceM: Double?
    public let routeShortName: String?
    public let routeLongName: String?
    public let routeId: String?          // GTFS route_id (this run's variant)
    public let tripId: String?           // GTFS trip_id — matches live data + /lines/path
    public let headsign: String?
    public let agencyId: String?
    public let routeType: Int?
    public let alternateLines: [String]?
    public let intermediateStops: [IntermediateStop]?
    public let realtime: Bool?
    public let scheduledStartTime: String?
    public let scheduledEndTime: String?
    /// Encoded polyline (precision 5) of the leg's true path: GTFS shape for
    /// transit, OSM street route for walk. Decode with `Polyline.decode`.
    public let geometry: String?
    enum CodingKeys: String, CodingKey {
        case mode, from, to, headsign, realtime, geometry
        case startTime = "start_time", endTime = "end_time"
        case durationSeconds = "duration_seconds", distanceM = "distance_m"
        case routeShortName = "route_short_name", routeLongName = "route_long_name"
        case routeId = "route_id", tripId = "trip_id"
        case agencyId = "agency_id", routeType = "route_type"
        case alternateLines = "alternate_lines", intermediateStops = "intermediate_stops"
        case scheduledStartTime = "scheduled_start_time", scheduledEndTime = "scheduled_end_time"
    }
    public var isWalk: Bool { mode.uppercased() == "WALK" }

    /// Returns a copy with `alternateLines` replaced. The adapter injects the
    /// card's full slot-line union so trip detail's ALSO picker reads it off
    /// `leg.alternate_lines` directly.
    public func withAlternateLines(_ lines: [String]) -> PlanLeg {
        PlanLeg(
            mode: mode, from: from, to: to, startTime: startTime, endTime: endTime,
            durationSeconds: durationSeconds, distanceM: distanceM,
            routeShortName: routeShortName, routeLongName: routeLongName,
            routeId: routeId, tripId: tripId,
            headsign: headsign, agencyId: agencyId, routeType: routeType,
            alternateLines: lines, intermediateStops: intermediateStops, realtime: realtime,
            scheduledStartTime: scheduledStartTime, scheduledEndTime: scheduledEndTime,
            geometry: geometry
        )
    }
}

public struct Itinerary: Codable, Sendable, Hashable {
    public let durationSeconds: Int
    public let startTime: String         // ISO
    public let endTime: String
    public let transfers: Int
    public let legs: [PlanLeg]
    enum CodingKeys: String, CodingKey {
        case durationSeconds = "duration_seconds"
        case startTime = "start_time", endTime = "end_time"
        case transfers, legs
    }
}

public struct PlanCardLineInfo: Codable, Sendable, Hashable {
    public let routeShortName: String
    public let routeIds: [String]
    public let headwaySeconds: Int?
    public let agencyId: String
    public let routeType: Int
    public let headsign: String?
    public let source: String?           // "enriched" | nil
    public var isEnriched: Bool { source == "enriched" }
    enum CodingKeys: String, CodingKey {
        case routeShortName = "route_short_name", routeIds = "route_ids"
        case headwaySeconds = "headway_seconds", agencyId = "agency_id"
        case routeType = "route_type", headsign, source
    }
}

public struct PlanCardSlot: Codable, Sendable, Hashable {
    public let mode: String
    public let lines: [PlanCardLineInfo]
    public let truncatedCount: Int
    enum CodingKeys: String, CodingKey {
        case mode, lines
        case truncatedCount = "truncated_count"
    }
}

public struct PlanCard: Codable, Sendable, Hashable {
    public let groupKey: String
    public let modePattern: String
    public let representativeIdx: Int
    public let transitSlots: [PlanCardSlot]
    public let score: Double
    enum CodingKeys: String, CodingKey {
        case groupKey = "group_key", modePattern = "mode_pattern"
        case representativeIdx = "representative_idx", transitSlots = "transit_slots"
        case score
    }
}

public struct PlanV2Response: Codable, Sendable {
    public let realtime: Bool
    public let pipeline: String
    public let count: Int
    public let cards: [PlanCard]
    public let itineraries: [Itinerary]
}
