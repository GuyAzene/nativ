import Foundation
import Observation
import MapKit
import NativCore

/// Journey planner view model. Endpoint state lives in the unit-tested
/// `JourneyForm` (NativCore); this adds Apple Maps autocomplete + a `navigate`
/// signal that fires whenever both endpoints resolve (so pick / My-location /
/// swap all re-run the search).
@MainActor
@Observable
final class SearchViewModel: NSObject, MKLocalSearchCompleterDelegate {
    typealias Field = JourneyForm.Field

    var form = JourneyForm()
    var activeField: Field = .to     // which field the search window edits
    var query = ""                   // transient text in the search window
    var completions: [MKLocalSearchCompletion] = []
    var searching = false
    var errorText: String?
    var hasSearched = false
    var departTime: Date?
    var arriveBy = false
    var enabledModes: Set<RideMode> = Set(RideMode.allCases)

    /// Set whenever both endpoints resolve; the view observes it and loads.
    var navigate: ResultsParams?
    var myLoc: (lat: Double, lon: Double)? { didSet { applyRegion() } }

    @ObservationIgnored private let completer = MKLocalSearchCompleter()

    override init() {
        super.init()
        completer.delegate = self
        completer.resultTypes = [.address, .pointOfInterest]
        completer.region = Self.israel
    }

    var timeISO: String? { departTime?.iso8601 }
    private var myLocPlace: JourneyPlace? {
        myLoc.map { JourneyPlace(lat: $0.lat, lon: $0.lon, label: "My location") }
    }

    // ── Search window ──
    func beginEditing(_ field: Field) {
        activeField = field
        query = ""; completions = []; hasSearched = false
        completer.queryFragment = ""
    }

    func setQuery(_ text: String) {
        query = text
        let t = text.trimmingCharacters(in: .whitespaces)
        if t.isEmpty { completer.queryFragment = ""; completions = []; searching = false; return }
        searching = true
        completer.queryFragment = t
    }

    // ── Endpoint mutations (each may trigger a re-search) ──
    func onPick(_ c: MKLocalSearchCompletion) {
        let request = MKLocalSearch.Request(completion: c)
        request.region = searchRegion
        let label = c.title
        let field = activeField
        Task {
            do {
                let resp = try await MKLocalSearch(request: request).start()
                guard let item = resp.mapItems.first else { errorText = "No location found."; return }
                let c = item.location.coordinate   // iOS 26: .placemark deprecated
                form.pick(field, JourneyPlace(lat: c.latitude, lon: c.longitude, label: label))
                maybeNavigate()
            } catch {
                errorText = "Couldn't resolve that place."
            }
        }
    }

    func useMyLocation() { form.useMyLocation(activeField); maybeNavigate() }
    func swap() { form.swap(); maybeNavigate() }
    func clearActive() { form.clear(activeField); setQuery("") }

    private func maybeNavigate() {
        guard let (f, t) = form.resolved(myLoc: myLocPlace) else { return }
        navigate = ResultsParams(
            fromLat: f.lat, fromLon: f.lon, fromLabel: f.label,
            toLat: t.lat, toLon: t.lon, toLabel: t.label,
            timeISO: timeISO, arriveBy: arriveBy
        )
    }

    // ── MKLocalSearchCompleter (delegate fires on main) ──
    nonisolated func completerDidUpdateResults(_ completer: MKLocalSearchCompleter) {
        MainActor.assumeIsolated {
            self.completions = self.completer.results
            self.searching = false
            self.hasSearched = true
            self.errorText = nil
        }
    }

    nonisolated func completer(_ completer: MKLocalSearchCompleter, didFailWithError error: Error) {
        MainActor.assumeIsolated {
            self.searching = false
            self.errorText = "Couldn't search. Try again."
        }
    }

    // ── Region bias (Israel; tightens to the user when known) ──
    private static let israel = MKCoordinateRegion(
        center: .init(latitude: 31.5, longitude: 34.9),
        span: .init(latitudeDelta: 3.2, longitudeDelta: 3.2)
    )
    private var searchRegion: MKCoordinateRegion {
        guard let m = myLoc else { return Self.israel }
        return MKCoordinateRegion(center: .init(latitude: m.lat, longitude: m.lon),
                                  span: .init(latitudeDelta: 0.6, longitudeDelta: 0.6))
    }
    private func applyRegion() { completer.region = searchRegion }
}
