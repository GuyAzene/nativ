import Foundation
import Observation
import NativCore

/// Backs the redesigned trip detail. EVERY transit leg (not just the boarding one)
/// unfolds its folded line group into a slim POOL OF LINE OPTIONS, anchored at that
/// leg's planned departure: a "leave 08:00 tomorrow" journey shows the scheduled
/// departures around 08:00 (clock times, no live dots), while a depart-now journey's
/// boarding leg shows the LIVE next arrivals (green, "N min"). The server decides
/// live-vs-scheduled from the `at` anchor; the client just renders what it gets.
/// Selecting a line reveals that trip's stop-by-stop path. All best-effort: a
/// transient error keeps the last good data rather than blanking the sheet.
///
/// Mirrors the existing live patterns: ETA math = `HomeViewModel.arrival`, line
/// grouping = `HomeViewModel.computeGroups`, poll shape = `LineDetailViewModel`.
@MainActor
@Observable
final class TripDetailViewModel {
    /// One boardable departure, flat (the "see all arrivals" list). `live` means
    /// this specific run is live-tracked (only near real now); otherwise it's a
    /// scheduled departure and renders as a clock time, never a "N min" countdown.
    struct BoardingArrival: Identifiable, Equatable {
        let id: String            // tripId
        let line: String
        let agencyId: String?
        let routeType: Int?
        let headsign: String?
        let departureTime: String // GTFS "HH:MM:SS"
        let predictedISO: String?
        let live: Bool
        var min: Int              // minutes until departure (live rows only)
    }

    /// A distinct LINE in a leg's group — the pool the rider picks from. Collapses
    /// repeats (the "two 25s" become one 25 row carrying both times).
    struct LineOption: Identifiable, Equatable {
        let id: String            // "line|agency"
        let line: String
        let agencyId: String?
        let routeType: Int?
        let headsign: String?
        let tripId: String        // soonest trip (select + stops anchor)
        let arrivals: [BoardingArrival]
        var soonest: BoardingArrival? { arrivals.first }
        var live: Bool { arrivals.first?.live ?? false }
        var laterArrivals: ArraySlice<BoardingArrival> { arrivals.dropFirst() }
    }

    /// One transit leg's board: its group's departures around the planned time.
    struct LegBoard: Equatable {
        var arrivals: [BoardingArrival]
        var live: Bool            // server realtime for this leg (anchor ~now)
        var selectedTripId: String?
        var loadedOnce: Bool
        /// Distinct lines, soonest-first. Insertion order == soonest order because
        /// `arrivals` arrives server-sorted (and stays sorted on live ticks).
        var lineOptions: [LineOption] {
            var order: [String] = []
            var byKey: [String: [BoardingArrival]] = [:]
            for a in arrivals {
                let key = "\(a.line)|\(a.agencyId ?? "")"
                if byKey[key] == nil { byKey[key] = []; order.append(key) }
                byKey[key]?.append(a)
            }
            return order.compactMap { key -> LineOption? in
                guard let arr = byKey[key], let f = arr.first else { return nil }
                return LineOption(id: key, line: f.line, agencyId: f.agencyId,
                                  routeType: f.routeType, headsign: f.headsign,
                                  tripId: f.id, arrivals: arr)
            }
        }
    }

    let card: TripCard
    private let api = AppConfig.api

    /// Per-transit-leg boards, keyed by the representative's leg index.
    private(set) var boards: [Int: LegBoard] = [:]
    /// Stop-list paths keyed by trip_id, shared by every leg's stops disclosure.
    private(set) var pathByTrip: [String: LinePath] = [:]
    private(set) var loadingPaths: Set<String> = []

    init(card: TripCard) { self.card = card }

    var transitLegIndices: [Int] { card.transitLegIndices }
    func board(forLeg i: Int) -> LegBoard? { boards[i] }

    /// Load every transit leg's group board concurrently, each anchored at its own
    /// planned departure time.
    func loadAll() async {
        await withTaskGroup(of: Void.self) { group in
            for i in card.transitLegIndices { group.addTask { await self.loadLeg(i) } }
        }
    }

    private func loadLeg(_ i: Int) async {
        guard let stop = card.boardStopId(forLeg: i) else { return }
        let routeIds = card.routeIds(forLeg: i)
        guard !routeIds.isEmpty, i < card.representative.legs.count else { return }
        let leg = card.representative.legs[i]
        do {
            let resp = try await api.upcoming(
                stopId: stop, minutes: 90, limit: 30, routes: routeIds, at: leg.startTime
            )
            let now = Date()
            let arrivals = resp.departures.map { d -> BoardingArrival in
                let live = resp.realtime && d.realtime == true
                let (m, _) = eta(d, now: now)
                return BoardingArrival(
                    id: d.tripId,
                    line: d.routeShortName ?? d.routeLongName ?? "?",
                    agencyId: d.agencyId, routeType: d.routeType,
                    headsign: d.tripHeadsign, departureTime: d.departureTime,
                    predictedISO: d.predictedArrivalTime, live: live, min: m
                )
            }
            var b = boards[i] ?? LegBoard(arrivals: [], live: false,
                                          selectedTripId: leg.tripId, loadedOnce: false)
            b.arrivals = arrivals
            b.live = resp.realtime
            b.loadedOnce = true
            // Keep the selection if still boardable; else pin the soonest (falling
            // to the planned rep trip when the board is empty).
            if let sel = b.selectedTripId, arrivals.contains(where: { $0.id == sel }) {
            } else {
                b.selectedTripId = arrivals.first?.id ?? leg.tripId
            }
            boards[i] = b
            // Prefetch the selected + rep paths so the stops count is correct
            // immediately (no "Direct" flash before the path loads) and the map can
            // draw the ridden segment.
            if let sel = b.selectedTripId { await ensurePath(sel) }
            if let t = leg.tripId, t != b.selectedTripId { await ensurePath(t) }
        } catch is CancellationError {
        } catch {
            // keep last good board
        }
    }

    /// Recompute ETAs for LIVE boards (scheduled boards are clock times, no tick).
    func tick(now: Date = Date()) {
        for i in Array(boards.keys) {
            guard var b = boards[i], b.live else { continue }
            for j in b.arrivals.indices { b.arrivals[j].min = recompute(b.arrivals[j], now: now) }
            b.arrivals.sort { $0.min < $1.min }
            boards[i] = b
        }
    }

    /// Pin a specific trip on a leg and ensure its path is cached.
    func select(legIndex i: Int, tripId: String) async {
        guard var b = boards[i] else { return }
        b.selectedTripId = tripId
        boards[i] = b
        await ensurePath(tripId)
    }

    /// Fetch + cache a trip's stop path (idempotent). Shared by every leg.
    func ensurePath(_ tripId: String) async {
        if pathByTrip[tripId] != nil || loadingPaths.contains(tripId) { return }
        loadingPaths.insert(tripId)
        defer { loadingPaths.remove(tripId) }
        do {
            pathByTrip[tripId] = try await api.linePath(tripId: tripId)
        } catch is CancellationError {
        } catch {
        }
    }

    func path(for tripId: String?) -> LinePath? { tripId.flatMap { pathByTrip[$0] } }
    func isLoadingPath(_ tripId: String?) -> Bool {
        tripId.map { loadingPaths.contains($0) } ?? false
    }

    // MARK: - ETA (mirrors HomeViewModel.arrival)
    private func eta(_ d: UpcomingDeparture, now: Date) -> (Int, Bool) {
        if d.realtime == true, let p = d.predictedArrivalTime, let pd = JerusalemTime.parseISO(p) {
            return (max(0, Int((pd.timeIntervalSince(now) / 60).rounded())), true)
        }
        return (JerusalemTime.minutesUntil(d.departureTime, now: now), false)
    }
    private func recompute(_ a: BoardingArrival, now: Date) -> Int {
        if a.live, let p = a.predictedISO, let pd = JerusalemTime.parseISO(p) {
            return max(0, Int((pd.timeIntervalSince(now) / 60).rounded()))
        }
        return JerusalemTime.minutesUntil(a.departureTime, now: now)
    }
}
