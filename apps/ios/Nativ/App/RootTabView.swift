import SwiftUI

/// Root tab bar (Travel / Lines / You). The system tab bar adopts Liquid Glass
/// automatically on iOS 26. Travel is a single map with a flow-driven bottom
/// sheet (no pushed screens), so it needs no NavigationStack.
struct RootTabView: View {
    var body: some View {
        TabView {
            Tab("Travel", systemImage: "map.fill") {
                TravelView()
            }
            Tab("Lines", systemImage: "point.3.connected.trianglepath.dotted") {
                LinesView()
            }
            Tab("You", systemImage: "person.crop.circle") {
                ProfileView()
            }
        }
        .tint(Theme.accent)
        .preferredColorScheme(.dark)
    }
}

extension ResultsParams {
    /// Reference ODs for screenshot verification. "2" = Ramat Gan → Jerusalem.
    static func debug(_ key: String) -> ResultsParams {
        switch key {
        case "2":
            return ResultsParams(fromLat: 32.066688, fromLon: 34.825312, fromLabel: "Ramat Gan",
                                 toLat: 31.788187, toLon: 35.202562, toLabel: "Jerusalem", timeISO: nil)
        default:
            return ResultsParams(fromLat: 32.0853, fromLon: 34.7818, fromLabel: "TLV center",
                                 toLat: 32.1133, toLon: 34.8044, toLabel: "TLV north", timeISO: nil)
        }
    }
}
