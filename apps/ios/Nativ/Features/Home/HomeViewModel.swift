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
    let arrivals: [Arrival]
    struct Arrival: Identifiable {
        let id = UUID()
        let min: Int
        let live: Bool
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
    var clockTick = 0   // bumped by the ticker to recompute ETAs each render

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
            let deps = try await api.upcoming(stopId: stopId)
            departures[stopId] = .loaded(deps)
        } catch is CancellationError {
            // ignore
        } catch {
            if !silent { departures[stopId] = .error }
        }
    }

    /// Departures grouped by line (≤3 arrivals each), soonest first. Recomputed
    /// every render (clockTick) so ETAs count down.
    func groups(for stopId: String, now: Date = Date()) -> [DepartureGroup] {
        guard case let .loaded(deps)? = departures[stopId] else { return [] }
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
                arrivals: arrivalsByLine[line] ?? []
            )
        }
        return groups.sorted { ($0.arrivals.first?.min ?? .max) < ($1.arrivals.first?.min ?? .max) }
    }

    private func arrival(_ d: UpcomingDeparture, now: Date) -> DepartureGroup.Arrival {
        if d.realtime == true, let p = d.predictedArrivalTime, let pd = JerusalemTime.parseISO(p) {
            return .init(min: max(0, Int((pd.timeIntervalSince(now) / 60).rounded())), live: true)
        }
        return .init(min: JerusalemTime.minutesUntil(d.departureTime, now: now), live: false)
    }
}
