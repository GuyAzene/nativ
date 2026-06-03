import Foundation

/// Mode/line → glyph decisions, ported from results.tsx (LegGlyph, TrainGlyph,
/// MultiLineBadge, isPresentableLine, glyphKindForMode, shapeForRouteType).
/// Pure logic so the SwiftUI LegStrip stays a thin renderer.
public extension TripPresentation {

    static let maxVisibleCards = 7

    /// A line name fits a pill only if short (route numbers are 1-4 digits +
    /// optional letter). Rail's long Hebrew route_long_name is not presentable.
    static func isPresentableLine(_ line: String) -> Bool { line.count <= 6 }

    static func itineraryHasRail(_ it: Itinerary) -> Bool {
        it.legs.contains { railModes.contains($0.mode.uppercased()) }
    }

    private static let railModes: Set<String> = ["RAIL", "REGIONAL_RAIL", "TRAIN", "SUBWAY"]

    enum GlyphKind: Sendable, Equatable { case bus, rail, lightRail }

    static func glyphKind(forMode mode: String) -> GlyphKind {
        let m = mode.uppercased()
        if railModes.contains(m) { return .rail }
        if m == "TRAM" || m == "LIGHT_RAIL" { return .lightRail }
        return .bus
    }

    /// route_type → pill (rail) vs rectangle (bus). 2 heavy rail, 0 tram/LR,
    /// 5 cable car (forced grey at the view layer, but still pill-shaped).
    static func shapeIsRail(routeType: Int?) -> Bool {
        routeType == 2 || routeType == 0 || routeType == 5
    }

    /// What a single transit/walk leg should render in the leg strip.
    enum LegGlyphModel: Sendable, Equatable {
        case walk
        case train(destination: String)
        case single(line: String, agencyId: String?, routeType: Int?)
        /// `agencyId` non-nil only when every line shares one operator (else grey).
        case multi(label: String, lines: [String], agencyId: String?, isRail: Bool)
        case railMark            // no usable label, heavy rail → operator mark
        case modeIcon(GlyphKind) // light-rail / bus fallback icon
    }

    static func legGlyph(
        leg: PlanLeg, lines: [String], lineInfos: [PlanCardLineInfo], truncatedCount: Int = 0
    ) -> LegGlyphModel {
        if leg.isWalk { return .walk }

        let isTrain = leg.routeType == 2 || lineInfos.contains { $0.routeType == 2 }
        if isTrain { return .train(destination: leg.to.name) }

        let presentable = lines.filter(isPresentableLine)
        let presentableInfos = presentable.compactMap { sn in
            lineInfos.first { $0.routeShortName == sn }
        }

        if presentable.count == 1, truncatedCount == 0 {
            let info = presentableInfos.first
            return .single(
                line: presentable[0],
                agencyId: info?.agencyId ?? leg.agencyId,
                routeType: info?.routeType ?? leg.routeType
            )
        }

        if presentable.count >= 1 {
            let agencyIds = Set(presentableInfos.map(\.agencyId).filter { !$0.isEmpty })
            let allSameAgency = !presentableInfos.isEmpty
                && presentableInfos.count == presentable.count
                && agencyIds.count == 1
            let label = truncatedCount > 0
                ? "\(presentable.joined(separator: "/"))+\(truncatedCount)"
                : presentable.joined(separator: "/")
            let dominantRouteType = presentableInfos.first?.routeType
            return .multi(
                label: label, lines: presentable,
                agencyId: allSameAgency ? agencyIds.first : nil,
                isRail: shapeIsRail(routeType: dominantRouteType)
            )
        }

        // No usable label → mode glyph (heavy rail = operator mark).
        let kind = glyphKind(forMode: leg.mode)
        return kind == .rail ? .railMark : .modeIcon(kind)
    }
}
