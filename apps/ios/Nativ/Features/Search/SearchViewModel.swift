import Foundation
import Observation
import MapKit
import NativCore

/// From/To state machine. Geocoding/autocomplete uses **Apple Maps**
/// (MKLocalSearchCompleter for suggestions, MKLocalSearch to resolve a pick to
/// coordinates) instead of the server's OSM geocoder. Invariant: at most one
/// side is "My location" at a time.
@MainActor
@Observable
final class SearchViewModel: NSObject, MKLocalSearchCompleterDelegate {
    struct Picked: Equatable { let lat: Double; let lon: Double; let label: String }
    enum Field: Hashable { case from, to }

    var fromText = ""
    var toText = ""
    var fromCoords: Picked?
    var toCoords: Picked?
    var fromUseMyLocation = true
    var toUseMyLocation = false
    var activeField: Field = .to
    var completions: [MKLocalSearchCompletion] = []
    var searching = false
    var errorText: String?
    var hasSearched = false
    var departTime: Date?
    var arriveBy = false
    /// Filter sheet state. Visual for now (not yet sent to /plan).
    var enabledModes: Set<RideMode> = Set(RideMode.allCases)

    var navigate: ResultsParams?
    var requestFocus: Field?
    var myLoc: (lat: Double, lon: Double)? { didSet { applyRegion() } }

    @ObservationIgnored private var fromMyLocPending = false
    @ObservationIgnored private var toMyLocPending = false
    @ObservationIgnored private let completer = MKLocalSearchCompleter()

    /// Bias search to Israel even before a location fix (avoids global results).
    /// Apple returns place names in the device language — Hebrew once the app
    /// is localized to Hebrew (the planned RTL app); English on an English device.
    private static let israel = MKCoordinateRegion(
        center: .init(latitude: 31.5, longitude: 34.9),
        span: .init(latitudeDelta: 3.2, longitudeDelta: 3.2)
    )

    override init() {
        super.init()
        completer.delegate = self
        completer.resultTypes = [.address, .pointOfInterest]
        completer.region = Self.israel
    }

    var activeText: String { activeField == .from ? fromText : toText }
    var timeISO: String? { departTime?.iso8601 }

    private var searchRegion: MKCoordinateRegion {
        guard let m = myLoc else { return Self.israel }
        return MKCoordinateRegion(
            center: .init(latitude: m.lat, longitude: m.lon),
            span: .init(latitudeDelta: 0.6, longitudeDelta: 0.6)
        )
    }

    private func applyRegion() { completer.region = searchRegion }

    // ── Autocomplete (Apple) ──
    func setQuery(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            completer.queryFragment = ""
            completions = []; searching = false; errorText = nil; hasSearched = false
            return
        }
        searching = true
        completer.queryFragment = trimmed
    }

    // MKLocalSearchCompleter calls its delegate on the main thread.
    nonisolated func completerDidUpdateResults(_ completer: MKLocalSearchCompleter) {
        // Called on the main thread; read from our own stored completer to
        // avoid sending the non-Sendable parameter across the isolation hop.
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

    // ── Picking a suggestion: resolve to coordinates, then apply ──
    func onPick(_ completion: MKLocalSearchCompletion) {
        let request = MKLocalSearch.Request(completion: completion)
        request.region = searchRegion
        let label = completion.title
        Task {
            do {
                let resp = try await MKLocalSearch(request: request).start()
                guard let item = resp.mapItems.first else { errorText = "No location found."; return }
                let c = item.location.coordinate   // iOS 26: .placemark deprecated
                applyPick(Picked(lat: c.latitude, lon: c.longitude, label: label))
            } catch {
                errorText = "Couldn't resolve that place."
            }
        }
    }

    private func applyPick(_ picked: Picked) {
        if activeField == .from {
            fromMyLocPending = false; fromUseMyLocation = false; fromCoords = picked; fromText = picked.label
            if tryNavigate(fromMy: false, fromC: picked, toMy: toUseMyLocation, toC: toCoords) { return }
            if !toUseMyLocation && toCoords == nil { activeField = .to; requestFocus = .to }
        } else {
            toMyLocPending = false; toUseMyLocation = false; toCoords = picked; toText = picked.label
            if tryNavigate(fromMy: fromUseMyLocation, fromC: fromCoords, toMy: false, toC: picked) { return }
            if !fromUseMyLocation && fromCoords == nil { activeField = .from; requestFocus = .from }
        }
    }

    // ── Navigation helper ──
    @discardableResult
    private func tryNavigate(fromMy: Bool, fromC: Picked?, toMy: Bool, toC: Picked?) -> Bool {
        let myPicked: Picked? = myLoc.map { Picked(lat: $0.lat, lon: $0.lon, label: "My location") }
        guard let from = fromMy ? myPicked : fromC, let to = toMy ? myPicked : toC else { return false }
        navigate = ResultsParams(
            fromLat: from.lat, fromLon: from.lon, fromLabel: from.label,
            toLat: to.lat, toLon: to.lon, toLabel: to.label, timeISO: timeISO, arriveBy: arriveBy
        )
        return true
    }

    // ── Text editing ──
    func onChangeText(_ field: Field, _ text: String) {
        if field == .from {
            fromMyLocPending = false; fromText = text; fromUseMyLocation = false; fromCoords = nil
        } else {
            toMyLocPending = false; toText = text; toUseMyLocation = false; toCoords = nil
        }
    }

    // ── Focus / blur ──
    func onFocus(_ field: Field) {
        activeField = field
        if field == .from, fromUseMyLocation { fromMyLocPending = true; fromUseMyLocation = false }
        if field == .to, toUseMyLocation { toMyLocPending = true; toUseMyLocation = false }
        setQuery(activeText)
    }

    func onBlur(_ field: Field) {
        if field == .from {
            guard fromMyLocPending else { return }
            fromMyLocPending = false
            if fromText.trimmingCharacters(in: .whitespaces).isEmpty && fromCoords == nil { fromUseMyLocation = true }
        } else {
            guard toMyLocPending else { return }
            toMyLocPending = false
            if toText.trimmingCharacters(in: .whitespaces).isEmpty && toCoords == nil { toUseMyLocation = true }
        }
    }

    // ── My location button ──
    func onUseMyLocation() {
        guard myLoc != nil else { return }
        if activeField == .from {
            fromMyLocPending = false; fromUseMyLocation = true; fromText = ""; fromCoords = nil
            var nextToMy = toUseMyLocation
            if toUseMyLocation { toMyLocPending = false; toUseMyLocation = false; nextToMy = false }
            if tryNavigate(fromMy: true, fromC: nil, toMy: nextToMy, toC: toCoords) { return }
            if !nextToMy && toCoords == nil { activeField = .to; requestFocus = .to }
        } else {
            toMyLocPending = false; toUseMyLocation = true; toText = ""; toCoords = nil
            var nextFromMy = fromUseMyLocation
            if fromUseMyLocation { fromMyLocPending = false; fromUseMyLocation = false; nextFromMy = false }
            if tryNavigate(fromMy: nextFromMy, fromC: fromCoords, toMy: true, toC: nil) { return }
            if !nextFromMy && fromCoords == nil { activeField = .from; requestFocus = .from }
        }
    }

    // ── Swap ──
    func onSwap() {
        let oFromMy = fromUseMyLocation, oFromC = fromCoords, oFromT = fromText
        let oToMy = toUseMyLocation, oToC = toCoords, oToT = toText
        fromUseMyLocation = oToMy; fromCoords = oToC; fromText = oToMy ? "" : oToT
        toUseMyLocation = oFromMy; toCoords = oFromC; toText = oFromMy ? "" : oFromT
        fromMyLocPending = false; toMyLocPending = false
    }

    func clear(_ field: Field) {
        if field == .from {
            fromMyLocPending = false; fromText = ""; fromCoords = nil; fromUseMyLocation = false
            activeField = .from; requestFocus = .from
        } else {
            toMyLocPending = false; toText = ""; toCoords = nil; toUseMyLocation = false
            activeField = .to; requestFocus = .to
        }
        setQuery("")
    }
}
