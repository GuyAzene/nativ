import Foundation
import Observation
import NativCore

struct DepartureGroup: Identifiable {
    var id: String { line }
    let line: String
    let agencyId: String?
    let routeType: Int?
    let headsign: String?
    let routeLongName: String?
    /// A representative trip on this line, anchoring the line-detail screen to
    /// its direction. The soonest departure's trip.
    let tripId: String?
    let arrivals: [Arrival]
    struct Arrival: Identifiable {
        let id = UUID()
        let min: Int
        let live: Bool
        /// GTFS "HH:MM:SS" the ETA was computed from — lets a >60 min wait render
        /// as a clock time instead of a long minute count.
        let departureTime: String
    }
}

@MainActor
@Observable
final class HomeViewModel {
    enum DepState {
        case loading
        case loaded([UpcomingDeparture])
        case error
    }

    var stops: [NearbyStop]?
    var stopsError: String?
    var loadingStops = false
    var expandedStopId: String?
    var departures: [String: DepState] = [:]
    /// Cached grouped departures per stop. Recomputed only on load and on the
    /// ~15s tick — NOT on every render (avoids re-sorting during sheet drags).
    private(set) var groupsByStop: [String: [DepartureGroup]] = [:]

    private let api = AppConfig.api

    func loadNearby(lat: Double, lon: Double) async {
        loadingStops = true
        stopsError = nil
        do {
            let all = try await api.nearbyStops(lat: lat, lon: lon, radius: AppConfig.nearbyRadiusMeters)
            let top = Array(all.prefix(AppConfig.nearbyStopLimit))
            stops = top
            for st in top where departures[st.stopId] == nil {
                departures[st.stopId] = .loading
                Task { await self.loadUpcoming(st.stopId, silent: false) }
            }
        } catch is CancellationError {
            // ignore — view task was cancelled
        } catch {
            stopsError = "\(error)"
        }
        loadingStops = false
    }

    func toggle(_ stopId: String) {
        if expandedStopId == stopId {
            expandedStopId = nil
        } else {
            expandedStopId = stopId
            if departures[stopId] == nil {
                departures[stopId] = .loading
                Task { await loadUpcoming(stopId, silent: false) }
            }
        }
    }

    func loadUpcoming(_ stopId: String, silent: Bool) async {
        if !silent { departures[stopId] = .loading }
        do {
            let deps = try await api.upcoming(stopId: stopId).departures
            departures[stopId] = .loaded(deps)
            groupsByStop[stopId] = computeGroups(deps, now: Date())
        } catch is CancellationError {
            // ignore
        } catch {
            if !silent { departures[stopId] = .error }
        }
    }

    /// Cached grouped departures for a stop (recomputed on load + tick).
    func groups(for stopId: String) -> [DepartureGroup] { groupsByStop[stopId] ?? [] }

    /// Recompute all loaded stops' ETAs against the current time. Call ~every 15s.
    func tick() {
        let now = Date()
        for (stopId, state) in departures {
            if case let .loaded(deps) = state { groupsByStop[stopId] = computeGroups(deps, now: now) }
        }
    }

    /// Group departures by line (≤3 arrivals each), soonest first.
    private func computeGroups(_ deps: [UpcomingDeparture], now: Date) -> [DepartureGroup] {
        var order: [String] = []
        var meta: [String: UpcomingDeparture] = [:]
        var arrivalsByLine: [String: [DepartureGroup.Arrival]] = [:]
        for d in deps {
            let line = d.routeShortName ?? d.routeLongName ?? "?"
            if meta[line] == nil { meta[line] = d; order.append(line); arrivalsByLine[line] = [] }
            if (arrivalsByLine[line]?.count ?? 0) < 3 {
                arrivalsByLine[line]?.append(arrival(d, now: now))
            }
        }
        let groups = order.map { line in
            let m = meta[line]!
            return DepartureGroup(
                line: line, agencyId: m.agencyId, routeType: m.routeType,
                headsign: m.tripHeadsign, routeLongName: m.routeLongName,
                tripId: m.tripId,
                arrivals: arrivalsByLine[line] ?? []
            )
        }
        return groups.sorted { ($0.arrivals.first?.min ?? .max) < ($1.arrivals.first?.min ?? .max) }
    }

    private func arrival(_ d: UpcomingDeparture, now: Date) -> DepartureGroup.Arrival {
        if d.realtime == true, let p = d.predictedArrivalTime, let pd = JerusalemTime.parseISO(p) {
            return .init(min: max(0, Int((pd.timeIntervalSince(now) / 60).rounded())),
                         live: true, departureTime: d.departureTime)
        }
        return .init(min: JerusalemTime.minutesUntil(d.departureTime, now: now),
                     live: false, departureTime: d.departureTime)
    }
}
