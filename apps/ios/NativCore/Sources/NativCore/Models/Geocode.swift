import Foundation

public enum GeocodeResultType: String, Codable, Sendable {
    case stop, address, place, region, unknown
    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = GeocodeResultType(rawValue: raw) ?? .unknown
    }
}

public struct GeocodeResult: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let type: GeocodeResultType
    public let name: String
    public let description: String?
    public let lat: Double
    public let lon: Double
}

public struct GeocodeResponse: Codable, Sendable {
    public let count: Int
    public let results: [GeocodeResult]
}
