import SwiftUI
import NativCore

/// Step-by-step directions for a selected journey (Ruter 5517). Header with
/// duration/time/transfers, then a vertical timeline: origin → per-leg edges
/// (walk in accent, transit with line badge + headsign + expandable
/// intermediate stops) → destination. Shown in the sheet over the route map.
struct TripDetailSheet: View {
    let card: TripCard
    let onClose: () -> Void
    @State private var expanded: Set<Int> = []

    private var it: Itinerary { card.representative }
    private var legs: [PlanLeg] { it.legs }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(legs.enumerated()), id: \.offset) { i, leg in
                    legBlock(index: i, leg: leg)
                }
                destinationNode
            }
        }
    }

    private var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 3) {
                Text(JerusalemTime.formatDuration(it.durationSeconds)).font(.title2.bold())
                Text(JerusalemTime.formatTimeRange(it.startTime, it.endTime))
                    .font(.subheadline).foregroundStyle(.secondary)
                if it.transfers > 0 {
                    Text(it.transfers == 1 ? "1 transfer" : "\(it.transfers) transfers")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button(action: onClose) {
                Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
    }

    // ── One leg: node at its start + the colored edge describing it ──
    @ViewBuilder
    private func legBlock(index i: Int, leg: PlanLeg) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(JerusalemTime.formatTime(leg.startTime))
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
                .frame(width: 46, alignment: .leading)

            // rail column: node dot + colored connector for this leg
            VStack(spacing: 0) {
                Circle().fill(Color.primary).frame(width: 9, height: 9).padding(.top, 4)
                Rectangle().fill(legColor(leg)).frame(width: 3).frame(maxHeight: .infinity)
            }
            .frame(width: 12)

            VStack(alignment: .leading, spacing: 6) {
                Text(leg.from.name).font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                edge(index: i, leg: leg)
            }
            .padding(.bottom, 18)
            Spacer(minLength: 0)
        }
        .frame(minHeight: 56)
    }

    @ViewBuilder
    private func edge(index i: Int, leg: PlanLeg) -> some View {
        if leg.isWalk {
            Label("Walk \(max(1, leg.durationSeconds / 60)) min", systemImage: "figure.walk")
                .font(.subheadline).foregroundStyle(Theme.accent)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 10) {
                    transitGlyph(leg)
                    let p = Headsign.parse(leg.headsign, routeLongName: leg.routeLongName)
                    Text(p.city ?? p.station).font(.subheadline.weight(.medium)).lineLimit(1)
                }
                if let stops = leg.intermediateStops, !stops.isEmpty {
                    intermediateDisclosure(index: i, stops: stops)
                }
            }
        }
    }

    @ViewBuilder
    private func transitGlyph(_ leg: PlanLeg) -> some View {
        if leg.routeType == 2 || (leg.routeShortName ?? "").isEmpty {
            HStack(spacing: 5) {
                Image(systemName: "train.side.front.car").foregroundStyle(BrandColors.background(agencyId: "2"))
                Text(leg.to.name).font(.subheadline.weight(.semibold)).lineLimit(1)
            }
        } else {
            LineBadge(routeShortName: leg.routeShortName ?? "", agencyId: leg.agencyId, routeType: leg.routeType, size: 24)
        }
    }

    @ViewBuilder
    private func intermediateDisclosure(index i: Int, stops: [IntermediateStop]) -> some View {
        let isOpen = expanded.contains(i)
        Button {
            if isOpen { expanded.remove(i) } else { expanded.insert(i) }
        } label: {
            HStack(spacing: 4) {
                Text(stops.count == 1 ? "1 stop" : "\(stops.count) stops")
                Image(systemName: isOpen ? "chevron.up" : "chevron.down").font(.caption2)
            }
            .font(.caption).foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)

        if isOpen {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(stops, id: \.stopId) { s in
                    HStack(spacing: 8) {
                        Text(JerusalemTime.formatGtfsHms(s.departureTime))
                            .font(.caption.monospacedDigit()).foregroundStyle(.tertiary).frame(width: 42, alignment: .leading)
                        Text(s.stopName).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            }
            .padding(.leading, 2)
        }
    }

    private var destinationNode: some View {
        HStack(alignment: .top, spacing: 10) {
            Text(JerusalemTime.formatTime(legs.last?.endTime ?? it.endTime))
                .font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                .frame(width: 46, alignment: .leading)
            VStack(spacing: 0) {
                Image(systemName: "mappin.circle.fill").font(.system(size: 14)).foregroundStyle(.red)
            }
            .frame(width: 12)
            Text(legs.last?.to.name ?? "Destination").font(.body.weight(.semibold))
            Spacer(minLength: 0)
        }
    }

    private func legColor(_ leg: PlanLeg) -> Color {
        leg.isWalk ? Color.secondary.opacity(0.5) : BrandColors.background(agencyId: leg.agencyId)
    }
}
