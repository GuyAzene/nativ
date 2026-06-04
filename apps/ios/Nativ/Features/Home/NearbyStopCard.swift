import SwiftUI

/// Collapsed: stop name + code + up to 3 line badges + chevron. Expanded: the
/// per-line grouped departures. Solid content surface (not glass).
struct NearbyStopCard: View {
    let stop: NearbyStopVM
    let expanded: Bool
    let groups: [DepartureGroup]
    let depState: HomeViewModel.DepState?
    let onTap: () -> Void
    let onSelectLine: (DepartureGroup) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: expanded ? 10 : 0) {
            Button(action: onTap) {
                HStack(spacing: 10) {
                    Image(systemName: "bus").foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(stop.name).font(.body.weight(.medium)).lineLimit(1)
                        Text(stop.subtitle(groupCount: groups.count))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !expanded {
                        HStack(spacing: 4) {
                            ForEach(groups.prefix(3)) { g in
                                LineBadge(routeShortName: g.line, agencyId: g.agencyId, routeType: g.routeType, size: 20)
                            }
                        }
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .animation(.snappy, value: expanded)

            if expanded {
                Divider()
                switch depState {
                case .none, .loading:
                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, 8)
                case .error:
                    Text("Couldn't load departures").font(.caption).foregroundStyle(.secondary)
                case .loaded:
                    if groups.isEmpty {
                        Text("No upcoming departures").font(.caption).foregroundStyle(.secondary)
                    } else {
                        ForEach(groups) { group in
                            DepartureRow(
                                group: group,
                                onSelect: group.tripId == nil ? nil : { onSelectLine(group) }
                            )
                        }
                    }
                }
            }
        }
        .padding()
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 14))
    }
}

/// Lightweight view shape for a stop (decouples the card from the DTO).
struct NearbyStopVM: Identifiable {
    let id: String
    let name: String
    let code: String?
    func subtitle(groupCount: Int) -> String {
        if let code, !code.isEmpty { return "#\(code)" }
        return groupCount == 1 ? "1 line" : "\(groupCount) lines"
    }
}
