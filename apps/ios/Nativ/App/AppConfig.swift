import Foundation
import NativCore

/// App configuration. Base URL is the public read API (not a secret). Moves to
/// an .xcconfig/Info.plist key when a staging environment is added.
enum AppConfig {
    /// Production API. Overridable for local testing via the NATIV_API_BASE
    /// launch env var (e.g. http://localhost:3000 against the dev stack).
    static let baseURL = URL(string: ProcessInfo.processInfo.environment["NATIV_API_BASE"] ?? "https://api.nativ-app.com")!
    static let api = APIClient(baseURL: baseURL)

    /// Fallback map center (Tel Aviv) when location is unavailable.
    static let telAviv = (lat: 32.0853, lon: 34.7818)
    static let nearbyRadiusMeters = 500
    static let nearbyStopLimit = 3
}
