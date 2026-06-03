import Foundation
import Observation
import NativCore

@MainActor
@Observable
final class ResultsViewModel {
    enum LoadState {
        case loading
        case loaded([TripCard])   // selection set (server-aggregated, top-N)
        case empty
        case error(String)
    }

    var state: LoadState = .loading
    var sortMode: SortMode = .best

    private let api = AppConfig.api

    func load(_ p: ResultsParams) async {
        state = .loading
        do {
            let req = PlanRequest(
                from: .init(lat: p.fromLat, lon: p.fromLon),
                to: .init(lat: p.toLat, lon: p.toLon),
                time: p.timeISO,
                arriveBy: p.arriveBy ? true : nil
            )
            let resp = try await api.planV2(req)
            let cards = resp.cards.prefix(TripPresentation.maxVisibleCards)
                .map { TripPresentation.cardToTripCard($0, itineraries: resp.itineraries) }
            state = cards.isEmpty ? .empty : .loaded(Array(cards))
        } catch is CancellationError {
            // superseded
        } catch {
            state = .error("\(error)")
        }
    }

    /// Selection set re-ordered by the active sort (never refetches).
    var visibleCards: [TripCard] {
        guard case let .loaded(cards) = state else { return [] }
        return TripPresentation.sortByMode(cards, sortMode)
    }
}
