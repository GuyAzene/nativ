import Foundation

/// Decoder for Google/OTP "encoded polyline" strings. OpenTripPlanner's
/// `legGeometry.points` uses the standard precision-5 encoding. Returns
/// (latitude, longitude) pairs in order. Foundation-only so it lives in
/// NativCore and is CLI-testable.
public enum Polyline {
    public static func decode(_ encoded: String, precision: Int = 5) -> [(lat: Double, lon: Double)] {
        guard !encoded.isEmpty else { return [] }
        let factor = pow(10.0, Double(precision))
        var coords: [(Double, Double)] = []
        let bytes = Array(encoded.utf8)
        var index = 0
        var lat = 0, lon = 0

        func nextDelta() -> Int? {
            var shift = 0, result = 0
            while index < bytes.count {
                let b = Int(bytes[index]) - 63
                index += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20 { break }
            }
            // (result >> 1) ^ -(result & 1) — zig-zag decode
            return (result & 1) != 0 ? ~(result >> 1) : (result >> 1)
        }

        while index < bytes.count {
            guard let dLat = nextDelta() else { break }
            guard let dLon = nextDelta() else { break }
            lat += dLat
            lon += dLon
            coords.append((Double(lat) / factor, Double(lon) / factor))
        }
        return coords
    }
}
