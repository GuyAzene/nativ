import Foundation

/// A resolved place (coordinate + label).
public struct JourneyPlace: Equatable, Sendable {
    public let lat: Double
    public let lon: Double
    public let label: String
    public init(lat: Double, lon: Double, label: String) {
        self.lat = lat; self.lon = lon; self.label = label
    }
}

/// Pure From/To state machine for the journey planner — no UIKit/MapKit, so it
/// is unit-testable. Enforces the invariant that at most one endpoint is "My
/// location", and exposes `resolved(myLoc:)` for when a search should run.
public struct JourneyForm: Equatable, Sendable {
    public enum Field: Sendable { case from, to }
    public enum Endpoint: Equatable, Sendable {
        case empty
        case myLocation
        case place(JourneyPlace)
    }

    public private(set) var from: Endpoint
    public private(set) var to: Endpoint

    public init(from: Endpoint = .myLocation, to: Endpoint = .empty) {
        self.from = from
        self.to = to
    }

    // ── Mutations ──
    public mutating func pick(_ field: Field, _ place: JourneyPlace) {
        set(field, .place(place))
    }

    public mutating func useMyLocation(_ field: Field) {
        set(field, .myLocation)
    }

    public mutating func clear(_ field: Field) {
        set(field, .empty)
    }

    /// Swap From and To (the invariant is preserved automatically).
    public mutating func swap() {
        Swift.swap(&from, &to)
    }

    private mutating func set(_ field: Field, _ value: Endpoint) {
        switch field {
        case .from:
            from = value
            if value == .myLocation, to == .myLocation { to = .empty }
        case .to:
            to = value
            if value == .myLocation, from == .myLocation { from = .empty }
        }
    }

    // ── Queries ──
    public func endpoint(_ field: Field) -> Endpoint { field == .from ? from : to }

    public func isMyLocation(_ field: Field) -> Bool { endpoint(field) == .myLocation }

    /// Display text for a field's committed value ("" when empty/placeholder).
    public func label(_ field: Field) -> String {
        switch endpoint(field) {
        case .empty: return ""
        case .myLocation: return "My location"
        case .place(let p): return p.label
        }
    }

    /// Both endpoints resolved against the current device location, or nil if
    /// either side is still missing (or My location with no fix yet).
    public func resolved(myLoc: JourneyPlace?) -> (from: JourneyPlace, to: JourneyPlace)? {
        guard let f = resolve(from, myLoc), let t = resolve(to, myLoc) else { return nil }
        return (f, t)
    }

    private func resolve(_ e: Endpoint, _ myLoc: JourneyPlace?) -> JourneyPlace? {
        switch e {
        case .empty: return nil
        case .place(let p): return p
        case .myLocation:
            guard let m = myLoc else { return nil }
            return JourneyPlace(lat: m.lat, lon: m.lon, label: "My location")
        }
    }
}
