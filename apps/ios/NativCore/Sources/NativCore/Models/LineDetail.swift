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
    /// Live overlay (line detail): the soonest live bus's arrival at this stop,
    /// derived from vehicle position + scheduled travel. Present only when a
    /// vehicle is behind this stop; nil => show the scheduled time.
    public let predictedArrivalTime: String?   // ISO
    public let realtime: Bool?
    enum CodingKeys: String, CodingKey {
        case stopSequence = "stop_sequence"
        case arrivalTime = "arrival_time", departureTime = "departure_time"
        case stopId = "stop_id", stopCode = "stop_code", stopName = "stop_name"
        case stopLat = "stop_lat", stopLon = "stop_lon"
        case predictedArrivalTime = "predicted_arrival_time", realtime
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

    /// Index of the stop nearest a coordinate. Used to bracket the ridden segment
    /// by LOCATION, not stop_id: when the rider picks a line that isn't the leg's
    /// representative (e.g. 425 in a 25/125/425 group), that line boards/alights at
    /// its own poles, so the rep leg's stop_ids aren't on its path — matching by
    /// position is what keeps "from origin to dest" instead of the whole route.
    public func nearestStopIndex(lat: Double, lon: Double) -> Int? {
        guard !stops.isEmpty else { return nil }
        var best = 0
        var bestD = Double.greatestFiniteMagnitude
        for (i, s) in stops.enumerated() {
            let d = Geo.haversineMeters(lat, lon, s.stopLat, s.stopLon)
            if d < bestD { bestD = d; best = i }
        }
        return best
    }

    /// The stops actually ridden — the slice between the stops nearest the board
    /// and alight coordinates (inclusive). Falls back to the full list if it can't
    /// bracket them.
    public func riddenStops(fromLat: Double, fromLon: Double, toLat: Double, toLon: Double) -> [LineStop] {
        guard let bi = nearestStopIndex(lat: fromLat, lon: fromLon),
              let ai = nearestStopIndex(lat: toLat, lon: toLon), bi <= ai else { return stops }
        return Array(stops[bi...ai])
    }

    /// The ridden path coordinates — `pathCoordinates` clipped to the board->alight
    /// segment by nearest path point. For drawing the SELECTED line's shape (just
    /// the ridden portion) on the map.
    public func riddenCoordinates(fromLat: Double, fromLon: Double, toLat: Double, toLon: Double) -> [(lat: Double, lon: Double)] {
        let coords = pathCoordinates
        guard coords.count >= 2 else { return coords }
        func nearest(_ lat: Double, _ lon: Double) -> Int {
            var best = 0
            var bestD = Double.greatestFiniteMagnitude
            for (i, c) in coords.enumerated() {
                let d = Geo.haversineMeters(lat, lon, c.lat, c.lon)
                if d < bestD { bestD = d; best = i }
            }
            return best
        }
        let lo = min(nearest(fromLat, fromLon), nearest(toLat, toLon))
        let hi = max(nearest(fromLat, fromLon), nearest(toLat, toLon))
        guard hi > lo else { return coords }
        return Array(coords[lo...hi])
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
