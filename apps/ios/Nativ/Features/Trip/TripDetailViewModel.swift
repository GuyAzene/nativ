import Foundation
import Observation
import NativCore

/// Backs the redesigned trip detail. For the journey's boarding leg it loads the
/// LIVE next arrivals across the folded group's lines (e.g. 24/25/125/126), merged
/// and sorted soonest-first, and refreshes them on an interval so "miss it -> the
/// next one is on top". Selecting an arrival fetches that line's stop-by-stop path.
/// Off SIRI the arrivals are schedule-only (no live dots). All best-effort: a
/// transient error keeps the last good data rather than blanking the sheet.
///
/// Mirrors the existing live patterns: the ETA math is `HomeViewModel.arrival`, the
/// poll/refresh shape is `LineDetailViewModel`. The view owns the poll loop (a
/// `Task.sleep` cadence + a per-tick ETA recompute) and gates it on visibility.
@MainActor
@Observable
final class TripDetailViewModel {
    /// One boardable departure in the group, flat (NOT grouped by line) so the rider
    /// sees every option in time order and picks the bus they'll actually catch.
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

    let card: TripCard
    private let api = AppConfig.api

    private(set) var arrivals: [BoardingArrival] = []
    /// The trip the rider picked. Defaults to the representative (what OTP chose),
    /// then falls to the soonest live arrival. Drives the stop-by-stop reveal.
    private(set) var selectedTripId: String?
    private(set) var selectedPath: LinePath?
    private(set) var loadingPath = false
    /// True after the first boarding-options fetch returns, so the UI shows a spinner
    /// only on first load, not on silent refreshes.
    private(set) var loadedOnce = false

    init(card: TripCard) {
        self.card = card
        self.selectedTripId = card.boardingLegIndex.flatMap { card.representative.legs[$0].tripId }
    }

    /// Whether this journey has a boarding group to live-track (false for walk-only).
    var hasBoardingGroup: Bool {
        card.boardingStopId != nil && !card.boardingRouteIds.isEmpty
    }

    /// Fetch the live next-arrivals across the boarding group, merged + sorted.
    /// `silent` skips nothing visible — it just never blanks on error.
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
            // If the selection isn't (or is no longer) in the live set — e.g. that bus
            // already left — fall to the soonest so the reveal always shows a real
            // upcoming run.
            if let sel = selectedTripId, arrivals.contains(where: { $0.id == sel }) {
                if selectedPath == nil { await select(tripId: sel) }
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

    /// Pin a specific bus and load its stop-by-stop path (board -> alight highlighted
    /// by the view). Keeps the last path on error.
    func select(tripId: String) async {
        selectedTripId = tripId
        loadingPath = true
        defer { loadingPath = false }
        do {
            selectedPath = try await api.linePath(tripId: tripId)
        } catch is CancellationError {
        } catch {
            // keep last path
        }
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
