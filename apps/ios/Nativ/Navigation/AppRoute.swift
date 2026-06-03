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
