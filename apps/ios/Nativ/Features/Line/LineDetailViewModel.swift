import Foundation
import Observation
import NativCore

/// Backs the live-line screen: loads the line's path + stops once, then polls
/// live vehicle positions on an interval. Vehicle errors are swallowed (keep
/// the last good positions) so a transient realtime blip never blanks the map.
@MainActor
@Observable
final class LineDetailViewModel {
    enum LoadState: Equatable {
        case loading
        case loaded(LinePath)
        case error(String)
        static func == (a: LoadState, b: LoadState) -> Bool {
            switch (a, b) {
            case (.loading, .loading): return true
            case let (.loaded(x), .loaded(y)): return x.tripId == y.tripId
            case let (.error(x), .error(y)): return x == y
            default: return false
            }
        }
    }

    var state: LoadState = .loading
    var vehicles: [LineVehicle] = []
    var vehiclesRealtime = false

    private let api = AppConfig.api
    private(set) var path: LinePath?

    var routeId: String? { path?.routeId }

    func load(tripId: String) async {
        state = .loading
        do {
            let p = try await api.linePath(tripId: tripId)
            path = p
            state = .loaded(p)
            await refreshVehicles()   // first positions right away
        } catch is CancellationError {
            // view task cancelled; leave state as-is
        } catch {
            state = .error("\(error)")
        }
    }

    /// Silently re-fetch the path so its live per-stop overlay tracks the moving
    /// vehicle (no loading flicker; keeps the last good list on error).
    func refreshPath() async {
        guard let tid = path?.tripId else { return }
        do {
            let p = try await api.linePath(tripId: tid)
            path = p
            state = .loaded(p)
        } catch is CancellationError {
        } catch {
        }
    }

    func refreshVehicles() async {
        guard let routeId else { return }
        do {
            let resp = try await api.lineVehicles(routeIds: [routeId])
            vehicles = resp.vehicles
            vehiclesRealtime = resp.realtime
        } catch is CancellationError {
            // ignore
        } catch {
            // keep the last vehicles; transient realtime error
        }
    }
}
