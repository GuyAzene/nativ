import SwiftUI
import NativCore

/// Horizontal strip of per-leg glyphs (badge / train / walk / mode icon)
/// separated by chevrons. Renders the decisions from TripPresentation.legGlyph.
struct LegStripView: View {
    let card: TripCard

    var body: some View {
        let legs = card.representative.legs
        HStack(spacing: 5) {
            ForEach(Array(legs.enumerated()), id: \.offset) { i, leg in
                LegGlyphView(model: TripPresentation.legGlyph(
                    leg: leg,
                    lines: card.linesByLeg[safe: i] ?? [],
                    lineInfos: card.lineInfosByLeg[safe: i] ?? [],
                    truncatedCount: card.truncatedByLeg[safe: i] ?? 0
                ))
                if i < legs.count - 1 {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
            }
        }
    }
}

struct LegGlyphView: View {
    let model: TripPresentation.LegGlyphModel

    var body: some View {
        switch model {
        case .walk:
            Image(systemName: "figure.walk")
                .font(.system(size: 14))
                .foregroundStyle(.secondary)
                .frame(width: 24, height: 24)
                .background(Color(.tertiarySystemFill), in: .rect(cornerRadius: 6))
        case .train(let dest):
            TrainGlyph(destination: dest)
        case .single(let line, let agency, let rt):
            LineBadge(routeShortName: line, agencyId: agency, routeType: rt, size: 22)
        case .multi(let label, _, let agency, let isRail):
            MultiLineBadge(label: label, agencyId: agency, isRail: isRail)
        case .railMark:
            RailMark()
        case .modeIcon(let kind):
            modeIcon(kind)
        }
    }

    @ViewBuilder
    private func modeIcon(_ kind: TripPresentation.GlyphKind) -> some View {
        let isLR = kind == .lightRail
        Image(systemName: isLR ? "tram.fill" : "bus.fill")
            .font(.system(size: 13))
            .foregroundStyle(isLR ? .white : .primary)
            .frame(width: 26, height: 22)
            .background(isLR ? Theme.accent : Color(.tertiarySystemFill), in: .rect(cornerRadius: 6))
    }
}

/// Multi-line slot pill (label like "24/25/126+2"). Operator color only when
/// all lines share one agency; otherwise grey. Pill if rail, rect if bus.
struct MultiLineBadge: View {
    let label: String
    let agencyId: String?   // nil → grey
    let isRail: Bool

    var body: some View {
        Text(label)
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(agencyId == nil ? BrandColors.fallbackText : BrandColors.text(agencyId: agencyId))
            .lineLimit(1)
            .padding(.horizontal, 8)
            .frame(minHeight: 22)
            .background(
                agencyId == nil ? BrandColors.fallbackBg : BrandColors.background(agencyId: agencyId),
                in: .rect(cornerRadius: 7)
            )
    }
}

/// Israel-Rail mark on a white chip (no usable line label).
struct RailMark: View {
    var body: some View {
        Image(systemName: "train.side.front.car")
            .font(.system(size: 13, weight: .bold))
            .foregroundStyle(BrandColors.background(agencyId: "2"))
            .frame(width: 30, height: 22)
            .background(.white, in: .rect(cornerRadius: 6))
    }
}

/// Train glyph for the card strip: rail mark + alighting station name.
struct TrainGlyph: View {
    let destination: String
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "train.side.front.car")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(BrandColors.background(agencyId: "2"))
            if !destination.isEmpty {
                Text(destination)
                    .font(.caption2.weight(.medium))
                    .lineLimit(1)
                    .frame(maxWidth: 110)
            }
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 24)
        .background(Color(.tertiarySystemFill), in: .capsule)
    }
}
