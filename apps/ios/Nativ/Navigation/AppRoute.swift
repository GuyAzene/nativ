import Foundation

/// Plan parameters for a journey query. Carried in TravelView's flow state
/// (the Travel tab overlays everything on one map, so there are no pushed
/// routes). Scalars only.
struct ResultsParams: Hashable {
    let fromLat: Double
    let fromLon: Double
    let fromLabel: String
    let toLat: Double
    let toLon: Double
    let toLabel: String
    let timeISO: String?   // nil → depart now
    var arriveBy: Bool = false
}

/// Identifies a line opened in the live-line screen. Anchored to a concrete
/// trip (its direction); the display fields seed the header before the path
/// loads. Identifiable by trip so `.fullScreenCover(item:)` drives it.
struct SelectedLine: Identifiable, Hashable {
    let tripId: String
    let line: String
    let agencyId: String?
    let routeType: Int?
    var id: String { tripId }
}
