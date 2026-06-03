import Foundation
import Observation
import NativCore

@MainActor
@Observable
final class ResultsViewModel {
    enum LoadState: Equatable {
        case loading
        case loaded
        case empty
        case error(String)
    }

    var state: LoadState = .loading
    /// Server-ranked top-N, ordered by best (score). No client sort modes.
    private(set) var visibleCards: [TripCard] = []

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
            visibleCards = TripPresentation.sortByMode(Array(cards), .best)
            state = visibleCards.isEmpty ? .empty : .loaded
        } catch is CancellationError {
            // superseded
        } catch {
            visibleCards = []
            state = .error("\(error)")
        }
    }
}
