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
    /// Sorting re-derives the cached arrays (cheap), not the whole plan.
    var sortMode: SortMode = .best { didSet { if sortMode != oldValue { resort() } } }

    // Cached so the view never sorts / computes labels during a drag render.
    private(set) var visibleCards: [TripCard] = []
    private(set) var labels: [String: CardLabel] = [:]
    private var rawCards: [TripCard] = []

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
            rawCards = resp.cards.prefix(TripPresentation.maxVisibleCards)
                .map { TripPresentation.cardToTripCard($0, itineraries: resp.itineraries) }
            if rawCards.isEmpty {
                visibleCards = []; labels = [:]; state = .empty
            } else {
                resort()
                state = .loaded
            }
        } catch is CancellationError {
            // superseded
        } catch {
            rawCards = []; visibleCards = []; labels = [:]
            state = .error("\(error)")
        }
    }

    private func resort() {
        visibleCards = TripPresentation.sortByMode(rawCards, sortMode)
        labels = TripPresentation.computeLabels(visibleCards)
    }
}
