import Foundation

public enum APIError: Error, Sendable, CustomStringConvertible {
    case badURL
    case http(status: Int, path: String)
    case decoding(String)
    case transport(String)
    public var description: String {
        switch self {
        case .badURL: return "bad URL"
        case let .http(s, p): return "HTTP \(s) for \(p)"
        case let .decoding(m): return "decoding: \(m)"
        case let .transport(m): return "transport: \(m)"
        }
    }
}

/// Async client for the Nativ server. Consumes the unchanged API; mirrors the
/// RN `lib/api.ts` (10s timeout, planV2 = /plan/otp2 with /plan?pipeline=v2
/// fallback). Cancellation is structured (URLSession throws on task cancel);
/// planV2 never falls back on cancellation, only on a real failure.
public struct APIClient: Sendable {
    public let baseURL: URL
    private let session: URLSession

    // 15s (was 10s): an intercity /plan on a COLD server — first query after an OTP
    // graph rebuild / API restart loads the graph + warms PG buffers — can take ~11s
    // before it settles to ~3s. 10s clipped those into timeouts; 15s clears the cold
    // spike while staying well under a "give up" feel. Fast endpoints never approach it.
    public init(baseURL: URL, timeout: TimeInterval = 15) {
        self.baseURL = baseURL
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = timeout
        cfg.waitsForConnectivity = false
        self.session = URLSession(configuration: cfg)
    }

    private static let decoder = JSONDecoder()

    private func makeURL(_ path: String, _ query: [URLQueryItem]) throws -> URL {
        guard var comps = URLComponents(
            url: baseURL.appending(path: path), resolvingAgainstBaseURL: false
        ) else { throw APIError.badURL }
        if !query.isEmpty { comps.queryItems = query }
        guard let url = comps.url else { throw APIError.badURL }
        return url
    }

    private func send<T: Decodable>(_ req: URLRequest, _ type: T.Type, path: String) async throws -> T {
        let data: Data
        let resp: URLResponse
        do {
            (data, resp) = try await session.data(for: req)
        } catch is CancellationError {
            throw CancellationError()
        } catch let e as URLError where e.code == .cancelled {
            throw CancellationError()
        } catch {
            throw APIError.transport(error.localizedDescription)
        }
        if let http = resp as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw APIError.http(status: http.statusCode, path: path)
        }
        do { return try Self.decoder.decode(T.self, from: data) }
        catch { throw APIError.decoding("\(path): \(error)") }
    }

    private func get<T: Decodable>(_ path: String, _ query: [URLQueryItem] = [], as type: T.Type) async throws -> T {
        var req = URLRequest(url: try makeURL(path, query))
        req.httpMethod = "GET"
        return try await send(req, type, path: path)
    }

    private func post<T: Decodable>(_ path: String, _ query: [URLQueryItem] = [], body: some Encodable, as type: T.Type) async throws -> T {
        var req = URLRequest(url: try makeURL(path, query))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(body)
        return try await send(req, type, path: path)
    }

    // ── Endpoints ──
    public func nearbyStops(lat: Double, lon: Double, radius: Int) async throws -> [NearbyStop] {
        try await get("/stops", [
            .init(name: "lat", value: String(lat)),
            .init(name: "lon", value: String(lon)),
            .init(name: "radius", value: String(radius)),
        ], as: NearbyStopsResponse.self).stops
    }

    /// Upcoming departures at a stop. Pass `routes` (GTFS route_ids) to scope the
    /// board to a journey's boarding group — the trip detail's "next arrival across
    /// the group, soonest first". Pass the UNION of all route_ids per line (a
    /// short_name can map to several), which the plan slot's lines carry.
    /// `at` (ISO instant) anchors the board at a planned time instead of "now" —
    /// the trip detail passes a leg's planned departure so a FUTURE-dated journey
    /// shows the scheduled departures around then (server returns realtime:false,
    /// no live dots) rather than the live "next from now" board.
    public func upcoming(
        stopId: String, minutes: Int = 60, limit: Int = 50, routes: [String] = [],
        at: String? = nil
    ) async throws -> UpcomingResponse {
        let encoded = stopId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? stopId
        var q: [URLQueryItem] = [
            .init(name: "minutes", value: String(minutes)),
            .init(name: "limit", value: String(limit)),
        ]
        if !routes.isEmpty {
            q.append(.init(name: "routes", value: routes.joined(separator: ",")))
        }
        if let at { q.append(.init(name: "at", value: at)) }
        return try await get("/stops/\(encoded)/upcoming", q, as: UpcomingResponse.self)
    }

    public func geocode(text: String, bias: (lat: Double, lon: Double)? = nil) async throws -> [GeocodeResult] {
        var q: [URLQueryItem] = [.init(name: "text", value: text)]
        if let b = bias {
            q.append(.init(name: "lat", value: String(b.lat)))
            q.append(.init(name: "lon", value: String(b.lon)))
        }
        return try await get("/geocode", q, as: GeocodeResponse.self).results
    }

    /// A line's path + ordered stops for the line-detail screen, anchored to
    /// the tapped trip's direction.
    public func linePath(tripId: String) async throws -> LinePath {
        try await get("/lines/path", [
            .init(name: "trip_id", value: tripId),
        ], as: LinePath.self)
    }

    /// Live vehicles currently running a line (route_id). One or more
    /// route_ids (comma-separated) when both directions are wanted. Returns
    /// an empty list off the SIRI host (realtime:false), never throws on a
    /// bridge outage.
    public func lineVehicles(routeIds: [String]) async throws -> LineVehiclesResponse {
        try await get("/lines/vehicles", [
            .init(name: "route_id", value: routeIds.joined(separator: ",")),
        ], as: LineVehiclesResponse.self)
    }

    /// OTP2 is THE router: POST /plan. There is NO MOTIS fallback — MOTIS is the
    /// deprecated comparison engine, not in the app path, and is usually down on the
    /// server (a "/plan/motis 502" is what the old fallback surfaced). A `/plan`
    /// failure is almost always transient (the API restarting mid-deploy returns a
    /// brief 502), so retry once after a short pause before surfacing the error.
    public func planV2(_ request: PlanRequest) async throws -> PlanV2Response {
        do {
            return try await post("/plan", body: request, as: PlanV2Response.self)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            // One quiet retry for a transient 5xx / network blip. If it fails again,
            // the real /plan error propagates (no confusing MOTIS reference).
            try await Task.sleep(for: .milliseconds(700))
            return try await post("/plan", body: request, as: PlanV2Response.self)
        }
    }
}
