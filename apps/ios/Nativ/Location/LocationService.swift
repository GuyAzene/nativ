import CoreLocation
import Observation

/// Shared CLLocationManager wrapper. Created once at the root and injected via
/// `.environment`. Mirrors the RN watcher (100m accuracy, 50m distance filter).
@MainActor
@Observable
final class LocationService: NSObject, CLLocationManagerDelegate {
    enum State: Equatable { case idle, requesting, granted, denied, error }

    private let manager = CLLocationManager()
    var state: State = .idle
    var coordinate: CLLocationCoordinate2D?
    /// Distinguishes "user said no" (→ Settings) from "not asked yet" (→ retry).
    var permanentlyDenied = false

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.distanceFilter = 50
    }

    /// Ask for permission if needed, or start updates if already granted.
    func requestIfNeeded() {
        apply(status: manager.authorizationStatus, requestIfUndetermined: true)
    }

    private func apply(status: CLAuthorizationStatus, requestIfUndetermined: Bool) {
        switch status {
        case .notDetermined:
            state = .requesting
            if requestIfUndetermined { manager.requestWhenInUseAuthorization() }
        case .authorizedWhenInUse, .authorizedAlways:
            state = .granted
            manager.startUpdatingLocation()
        case .denied:
            state = .denied; permanentlyDenied = true
        case .restricted:
            state = .denied; permanentlyDenied = true
        @unknown default:
            state = .idle
        }
    }

    // CLLocationManagerDelegate callbacks are nonisolated; extract Sendable
    // values then hop to the main actor.
    nonisolated func locationManagerDidChangeAuthorization(_ m: CLLocationManager) {
        let status = m.authorizationStatus
        Task { @MainActor in self.apply(status: status, requestIfUndetermined: false) }
    }

    nonisolated func locationManager(_ m: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let coord = locations.last?.coordinate else { return }
        Task { @MainActor in
            self.coordinate = coord
            if self.state != .granted { self.state = .granted }
        }
    }

    nonisolated func locationManager(_ m: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in
            if self.coordinate == nil, self.state == .requesting || self.state == .granted {
                self.state = .error
            }
        }
    }
}
