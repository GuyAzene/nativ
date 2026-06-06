import SwiftUI
import NativCore

/// One line's departures in an expanded stop, Ruter-style: badge + destination
/// on the leading side, big ETA + live dot trailing, and a muted `Next …`
/// subline of the following departures.
struct DepartureRow: View {
    let group: DepartureGroup
    /// Tapping the row opens the live-line screen (nil = not tappable, e.g. no
    /// representative trip). nil = not tappable.
    var onSelect: (() -> Void)?

    var body: some View {
        // Button, not onTapGesture: a stray onTapGesture anywhere in the sheet's
        // view tree breaks the native segmented Picker's first tap (SwiftUI bug).
        if let onSelect {
            Button(action: onSelect) { rowContent }.buttonStyle(.plain)
        } else {
            rowContent
        }
    }

    private var rowContent: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: 10) {
                LineBadge(routeShortName: group.line, agencyId: group.agencyId, routeType: group.routeType, size: 24)

                let parsed = Headsign.parse(group.headsign, routeLongName: group.routeLongName)
                Text(parsed.city ?? parsed.station).font(.body).lineLimit(1)

                Spacer()

                if let first = group.arrivals.first {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Text(etaText(first))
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
    }

    // A wait over an hour reads better as a clock time than "73 min" (Guy's call;
    // same rule as the live trip-detail board).
    private func etaText(_ a: DepartureGroup.Arrival) -> String {
        JerusalemTime.etaLabel(minutes: a.min, gtfs: a.departureTime)
    }

    private var nextSubline: String? {
        let rest = group.arrivals.dropFirst()
        guard !rest.isEmpty else { return nil }
        return "Next " + rest.map { etaText($0) }.joined(separator: ", ")
    }
}
