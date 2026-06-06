import Foundation
import Observation
import NativCore

/// Backs the redesigned trip detail. For the journey's boarding leg it loads the
/// LIVE next arrivals across the folded group's lines (e.g. 24/25/125/126), then
/// presents them two ways: as a slim POOL OF LINE OPTIONS (distinct lines, soonest
/// first — the rider picks the bus they'll catch, not a wall of individual
/// arrivals) and, on demand, as the full chronological arrival list ("see all").
/// Selecting a line fetches that trip's stop-by-stop path; every transit leg can
/// reveal its own stops from a shared per-trip path cache. Off SIRI the arrivals
/// are schedule-only (no live dots). All best-effort: a transient error keeps the
/// last good data rather than blanking the sheet.
///
/// Mirrors the existing live patterns: the ETA math is `HomeViewModel.arrival`,
/// the line grouping is `HomeViewModel.computeGroups`, the poll/refresh shape is
/// `LineDetailViewModel`. The view owns the poll loop and gates it on visibility.
@MainActor
@Observable
final class TripDetailViewModel {
    /// One boardable departure in the group, flat (NOT grouped). The "see all
    /// arrivals" list shows these directly; the line-options pool groups them.
    struct BoardingArrival: Identifiable, Equatable {
        let id: String            // tripId — unique per physical run
        let line: String          // route_short_name
        let agencyId: String?
        let routeType: Int?
        let headsign: String?
        let departureTime: String // GTFS "HH:MM:SS"
        let predictedISO: String? // live predicted arrival, if any
        let live: Bool
        var min: Int              // minutes until departure (recomputed on tick)
    }

    /// A distinct LINE in the boarding group — the "pool of options" the rider
    /// picks from. Collapses repeats (the "two 25s" the dupe report flagged become
    /// one 25 row showing its next times). Soonest arrival drives selection.
    struct LineOption: Identifiable, Equatable {
        let id: String            // "line|agency" — stable across refreshes
        let line: String
        let agencyId: String?
        let routeType: Int?
        let headsign: String?
        let tripId: String        // soonest trip of this line (select + stops anchor)
        let arrivals: [BoardingArrival]   // this line's upcoming, soonest first
        var soonestMin: Int { arrivals.first?.min ?? .max }
        var live: Bool { arrivals.first?.live ?? false }
        /// The next departures after the soonest, for the "+ then …" subline.
        var laterArrivals: ArraySlice<BoardingArrival> { arrivals.dropFirst() }
    }

    let card: TripCard
    private let api = AppConfig.api

    /// Flat live arrivals across the whole boarding group, soonest-first.
    private(set) var arrivals: [BoardingArrival] = []
    /// The boarding trip the rider picked. Defaults to the representative (what OTP
    /// chose) then falls to the soonest live arrival. Drives the stop-by-stop reveal.
    private(set) var selectedTripId: String?
    /// Stop-list paths keyed by trip_id. The boarding selection AND every transit
    /// leg's stops disclosure share this cache — a leg fetches once, then it's
    /// instant. Bundle legs now carry a representative trip_id (server-side), so
    /// every transit leg can resolve a path, not just the boarding one.
    private(set) var pathByTrip: [String: LinePath] = [:]
    /// trip_ids with an in-flight path fetch (per-leg spinner without blocking).
    private(set) var loadingPaths: Set<String> = []
    /// True after the first boarding-options fetch returns, so the UI shows a
    /// spinner only on first load, not on silent refreshes.
    private(set) var loadedOnce = false

    init(card: TripCard) {
        self.card = card
        self.selectedTripId = card.boardingLegIndex.flatMap { card.representative.legs[$0].tripId }
    }

    /// Whether this journey has a boarding group to live-track (false for walk-only).
    var hasBoardingGroup: Bool {
        card.boardingStopId != nil && !card.boardingRouteIds.isEmpty
    }

    /// The boarding group's distinct lines (the pool of options), soonest-first.
    /// Grouping kills the duplicate-arrival visual: two runs of line 25 collapse
    /// into one 25 option carrying both times.
    var lineOptions: [LineOption] {
        var order: [String] = []
        var byKey: [String: [BoardingArrival]] = [:]
        for a in arrivals {
            // Group by line + operator: the "32 problem" means one short_name can
            // be two unrelated lines across agencies; don't merge those.
            let key = "\(a.line)|\(a.agencyId ?? "")"
            if byKey[key] == nil { byKey[key] = []; order.append(key) }
            byKey[key]?.append(a)
        }
        return order.compactMap { key -> LineOption? in
            guard let arr = byKey[key], let f = arr.first else { return nil }
            return LineOption(
                id: key, line: f.line, agencyId: f.agencyId, routeType: f.routeType,
                headsign: f.headsign, tripId: f.id, arrivals: arr
            )
        }
        .sorted { $0.soonestMin < $1.soonestMin }
    }

    /// Path for the currently-selected boarding trip (drives the stop reveal + map).
    var selectedPath: LinePath? { selectedTripId.flatMap { pathByTrip[$0] } }

    /// Fetch the live next-arrivals across the boarding group, merged + sorted.
    /// Never blanks on error (keeps the last good set).
    func loadArrivals() async {
        guard let stop = card.boardingStopId, !card.boardingRouteIds.isEmpty else { return }
        do {
            let deps = try await api.upcoming(
                stopId: stop, minutes: 120, limit: 30, routes: card.boardingRouteIds
            )
            let now = Date()
            arrivals = deps
                .map { d in
                    let (m, live) = eta(d, now: now)
                    return BoardingArrival(
                        id: d.tripId,
                        line: d.routeShortName ?? d.routeLongName ?? "?",
                        agencyId: d.agencyId, routeType: d.routeType,
                        headsign: d.tripHeadsign, departureTime: d.departureTime,
                        predictedISO: d.predictedArrivalTime, live: live, min: m
                    )
                }
                .sorted { $0.min < $1.min }
            loadedOnce = true
            // Keep the selection if it's still boardable; otherwise pin the soonest
            // so the reveal always shows a real upcoming run.
            if let sel = selectedTripId, arrivals.contains(where: { $0.id == sel }) {
                await ensurePath(sel)
            } else if let first = arrivals.first {
                await select(tripId: first.id)
            }
        } catch is CancellationError {
        } catch {
            // keep the last good arrivals
        }
    }

    /// Recompute ETAs against the current time (cheap; called by the view's tick).
    /// Re-sorts so a bus whose time has passed drops below the next one.
    func tick(now: Date = Date()) {
        guard !arrivals.isEmpty else { return }
        for i in arrivals.indices { arrivals[i].min = recompute(arrivals[i], now: now) }
        arrivals.sort { $0.min < $1.min }
    }

    /// Pin a specific boarding trip (line option) and ensure its path is cached.
    func select(tripId: String) async {
        selectedTripId = tripId
        await ensurePath(tripId)
    }

    /// Fetch + cache a trip's stop-by-stop path (idempotent). Shared by boarding
    /// selection and any transit leg's stops disclosure. Keeps last on error.
    func ensurePath(_ tripId: String) async {
        if pathByTrip[tripId] != nil || loadingPaths.contains(tripId) { return }
        loadingPaths.insert(tripId)
        defer { loadingPaths.remove(tripId) }
        do {
            pathByTrip[tripId] = try await api.linePath(tripId: tripId)
        } catch is CancellationError {
        } catch {
            // keep whatever we had
        }
    }

    /// Cached path for a leg's trip, if loaded (nil triggers an `ensurePath`).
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
