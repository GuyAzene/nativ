import Foundation

/// MoT GTFS headsign parsing, ported from the RN app (`(home)/index.tsx`
/// parseHeadsign + trip.tsx parseBusHeadsign). MoT encodes headsigns as
/// "city_station" (e.g. "תל אביב יפו_רכבת מרכז"). City is the direction info
/// riders want.
public enum Headsign {
    /// Truncate at the first comma/newline (defensive against leaked CSV) + trim.
    public static func clean(_ text: String) -> String {
        if let idx = text.firstIndex(where: { $0 == "," || $0 == "\r" || $0 == "\n" }) {
            return String(text[..<idx]).trimmingCharacters(in: .whitespaces)
        }
        return text.trimmingCharacters(in: .whitespaces)
    }

    /// Split "city_station" → (city, station). When there's no "_", try to infer
    /// the destination city from route_long_name token overlap; else city = nil.
    public static func parse(_ text: String?, routeLongName: String? = nil) -> (city: String?, station: String) {
        guard let text, !text.isEmpty else { return (nil, "") }
        let cleaned = clean(text)
        if let r = cleaned.range(of: "_") {
            let city = String(cleaned[..<r.lowerBound]).trimmingCharacters(in: .whitespaces)
            let station = String(cleaned[r.upperBound...]).trimmingCharacters(in: .whitespaces)
            return (city.isEmpty ? nil : city, station)
        }
        let inferred = routeLongName.flatMap { inferCity(headsignStation: cleaned, routeLongName: $0) }
        return (inferred, cleaned)
    }

    /// Bus-leg destination label (trip detail): the city part before "_", else
    /// the cleaned headsign.
    public static func busDestination(_ text: String?) -> String {
        guard let text, !text.isEmpty else { return "" }
        let cleaned = clean(text)
        if let r = cleaned.range(of: "_") {
            return String(cleaned[..<r.lowerBound]).trimmingCharacters(in: .whitespaces)
        }
        return cleaned
    }

    /// route_long_name format "originStation-originCity<->destStation-destCity-variant".
    /// When the headsign lacks a city, pick the route endpoint sharing the most
    /// station tokens with the headsign; the OTHER endpoint's city is the destination.
    static func inferCity(headsignStation: String, routeLongName: String) -> String? {
        let sides = routeLongName.components(separatedBy: "<->")
        guard sides.count == 2 else { return nil }
        let hsTokens = Set(headsignStation.split(whereSeparator: { " /-".contains($0) })
            .map(String.init).filter { $0.count >= 3 })
        if hsTokens.isEmpty { return nil }
        func overlap(_ side: String) -> Int {
            let toks = Set(side.split(whereSeparator: { " /-".contains($0) }).map(String.init))
            return hsTokens.filter { toks.contains($0) }.count
        }
        let leftMatch = overlap(sides[0])
        let rightMatch = overlap(sides[1])
        // The side matching the headsign is the ORIGIN; the destination is the other.
        let destSide = leftMatch >= rightMatch ? sides[1] : sides[0]
        // City is the last "-"-delimited token on that side (after station name).
        let parts = destSide.split(separator: "-").map { $0.trimmingCharacters(in: .whitespaces) }
        return parts.count >= 2 ? parts[1] : nil
    }
}
