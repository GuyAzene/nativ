import SwiftUI
import NativCore

/// One result card: optional label + Train badge, duration / time-range /
/// transfers / live status, and the leg strip. Solid content surface.
struct TripCardView: View {
    let card: TripCard
    let label: CardLabel?

    private var it: Itinerary { card.representative }
    private var includesRail: Bool { TripPresentation.itineraryHasRail(it) }
    private var realtimeLeg: PlanLeg? { it.legs.first { ($0.realtime ?? false) && !$0.isWalk } }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if label != nil || includesRail { badgeRow }

            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(JerusalemTime.formatDuration(it.durationSeconds)).font(.title2.bold())
                    Text(JerusalemTime.formatTimeRange(it.startTime, it.endTime))
                        .font(.subheadline).foregroundStyle(.secondary)
                    if let rt = realtimeLeg { liveRow(rt) }
                    if let tl = transferLabel {
                        Text(tl).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }

            LegStripView(card: card)
        }
        .padding()
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 14))
        .contentShape(.rect)
    }

    private var transferLabel: String? {
        switch it.transfers {
        case 0: return nil
        case 1: return "1 transfer"
        default: return "\(it.transfers) transfers"
        }
    }

    private var badgeRow: some View {
        HStack(spacing: 8) {
            if let label {
                Text(Self.labelText(label))
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 9).padding(.vertical, 4)
                    .background(
                        label == .recommended ? Theme.accent : Color(.tertiarySystemFill),
                        in: .capsule
                    )
                    .foregroundStyle(label == .recommended ? .white : .primary)
            }
            if includesRail {
                HStack(spacing: 4) {
                    Image(systemName: "train.side.front.car").font(.caption2.weight(.bold))
                    Text("Train").font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 9).padding(.vertical, 4)
                .background(BrandColors.background(agencyId: "2"), in: .capsule)
                .foregroundStyle(.white)
            }
        }
    }

    private func liveRow(_ leg: PlanLeg) -> some View {
        let delay = JerusalemTime.delayMinutes(scheduledIso: leg.scheduledStartTime, liveIso: leg.startTime)
        let text = JerusalemTime.formatDelay(delay) ?? "Live"
        let late = (delay ?? 0) > 0
        return HStack(spacing: 5) {
            LiveDot(size: 7)
            Text(text).font(.caption).foregroundStyle(late ? Theme.lateOrange : Theme.liveGreen)
        }
    }

    static func labelText(_ l: CardLabel) -> String {
        switch l {
        case .recommended: return "Recommended"
        case .fastest: return "Fastest"
        case .fewestTransfers: return "Fewest changes"
        case .leastWalk: return "Less walking"
        case .earliest: return "Earliest arrival"
        }
    }
}
