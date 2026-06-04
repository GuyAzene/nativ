import Foundation

/// One stop along a line's path, in service order. `GET /lines/path`.
public struct LineStop: Codable, Sendable, Identifiable, Hashable {
    public var id: Int { stopSequence }
    public let stopSequence: Int
    public let arrivalTime: String?      // GTFS "HH:MM:SS" Jerusalem, may exceed 24h
    public let departureTime: String?
    public let stopId: String
    public let stopCode: String?
    public let stopName: String
    public let stopLat: Double
    public let stopLon: Double
    enum CodingKeys: String, CodingKey {
        case stopSequence = "stop_sequence"
        case arrivalTime = "arrival_time", departureTime = "departure_time"
        case stopId = "stop_id", stopCode = "stop_code", stopName = "stop_name"
        case stopLat = "stop_lat", stopLon = "stop_lon"
    }
}

/// The geographic path + stops of a line, anchored to a concrete trip and
/// direction. `geometry` is a precision-5 encoded polyline (decode with
/// `Polyline.decode`); null for shapeless trips (some rail) -> draw straight
/// segments between stop coordinates instead.
public struct LinePath: Codable, Sendable {
    public let realtime: Bool
    public let tripId: String
    public let routeId: String
    public let directionId: Int?
    public let routeShortName: String?
    public let routeLongName: String?
    public let routeType: Int?
    public let routeColor: String?
    public let agencyId: String?
    public let headsign: String?
    public let geometry: String?
    public let stops: [LineStop]
    enum CodingKeys: String, CodingKey {
        case realtime
        case tripId = "trip_id", routeId = "route_id", directionId = "direction_id"
        case routeShortName = "route_short_name", routeLongName = "route_long_name"
        case routeType = "route_type", routeColor = "route_color"
        case agencyId = "agency_id", headsign, geometry, stops
    }

    /// Decoded path coordinates. Falls back to the stop coordinates in order
    /// when the trip has no shape geometry.
    public var pathCoordinates: [(lat: Double, lon: Double)] {
        if let geometry, !geometry.isEmpty {
            return Polyline.decode(geometry)
        }
        return stops.map { ($0.stopLat, $0.stopLon) }
    }
}

/// One live vehicle currently running a line. `GET /lines/vehicles`.
public struct LineVehicle: Codable, Sendable, Identifiable, Hashable {
    public var id: String { vehicleRef }
    public let vehicleRef: String
    public let lat: Double
    public let lon: Double
    public let bearing: Double?
    public let originDeparture: String?
    enum CodingKeys: String, CodingKey {
        case vehicleRef = "vehicle_ref", lat, lon, bearing
        case originDeparture = "origin_departure"
    }
}

public struct LineVehiclesResponse: Codable, Sendable {
    public let realtime: Bool
    public let routeId: String
    public let ageSeconds: Int?
    public let vehicles: [LineVehicle]
    enum CodingKeys: String, CodingKey {
        case realtime, vehicles
        case routeId = "route_id", ageSeconds = "age_seconds"
    }
}
