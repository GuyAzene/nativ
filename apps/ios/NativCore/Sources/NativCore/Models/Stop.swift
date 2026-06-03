import Foundation

public struct NearbyStop: Codable, Sendable, Identifiable, Hashable {
    public var id: String { stopId }
    public let stopId: String
    public let stopCode: String?
    public let stopName: String
    public let stopLat: Double
    public let stopLon: Double
    public let parentStation: String
    public let distanceM: String        // server sends numeric-as-string
    public var distanceMeters: Double? { Double(distanceM) }
    enum CodingKeys: String, CodingKey {
        case stopId = "stop_id", stopCode = "stop_code", stopName = "stop_name"
        case stopLat = "stop_lat", stopLon = "stop_lon"
        case parentStation = "parent_station", distanceM = "distance_m"
    }
}

public struct NearbyStopsResponse: Codable, Sendable {
    public let realtime: Bool
    public let count: Int
    public let stops: [NearbyStop]
}

public struct UpcomingDeparture: Codable, Sendable, Hashable {
    public let tripId: String
    public let departureTime: String     // GTFS "HH:MM:SS" Jerusalem, may exceed 24h
    public let routeShortName: String?
    public let routeLongName: String?
    public let routeType: Int?
    public let agencyId: String?
    public let tripHeadsign: String?
    public let directionId: Int?
    public let realtime: Bool?
    public let predictedArrivalTime: String?   // ISO
    enum CodingKeys: String, CodingKey {
        case tripId = "trip_id", departureTime = "departure_time"
        case routeShortName = "route_short_name", routeLongName = "route_long_name"
        case routeType = "route_type", agencyId = "agency_id"
        case tripHeadsign = "trip_headsign", directionId = "direction_id"
        case realtime
        case predictedArrivalTime = "predicted_arrival_time"
    }
}

public struct UpcomingResponse: Codable, Sendable {
    public let realtime: Bool
    public let stopId: String
    public let windowMinutes: Int
    public let count: Int
    public let departures: [UpcomingDeparture]
    enum CodingKeys: String, CodingKey {
        case realtime, count, departures
        case stopId = "stop_id", windowMinutes = "window_minutes"
    }
}
