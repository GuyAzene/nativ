import SwiftUI
import NativCore

/// One line's departures in an expanded stop, Ruter-style: badge + destination
/// on the leading side, big ETA + live dot trailing, and a muted `Next …`
/// subline of the following departures.
struct DepartureRow: View {
    let group: DepartureGroup
    /// Tapping the row opens the live-line screen (nil = not tappable, e.g. no
    /// representative trip). Uses a gesture, not a Button, so a vertical swipe
    /// still drags the bottom sheet.
    var onSelect: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: 10) {
                LineBadge(routeShortName: group.line, agencyId: group.agencyId, routeType: group.routeType, size: 24)

                let parsed = Headsign.parse(group.headsign, routeLongName: group.routeLongName)
                Text(parsed.city ?? parsed.station).font(.body).lineLimit(1)

                Spacer()

                if let first = group.arrivals.first {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Text(etaText(first.min))
                            .font(.body.weight(.semibold).monospacedDigit())
                            .foregroundStyle(first.min <= 1 ? Theme.accent : Color.primary)
                        if first.live { LiveDot(size: 6) }
                    }
                }

                if onSelect != nil {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
            }

            if let sub = nextSubline {
                Text(sub)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.leading, 34)   // align under the destination
            }
        }
        .padding(.vertical, 5)
        .contentShape(.rect)
        .onTapGesture { onSelect?() }
    }

    private func etaText(_ m: Int) -> String { m == 0 ? "Now" : "\(m) min" }

    private var nextSubline: String? {
        let rest = group.arrivals.dropFirst()
        guard !rest.isEmpty else { return nil }
        return "Next " + rest.map { etaText($0.min) }.joined(separator: ", ")
    }
}
