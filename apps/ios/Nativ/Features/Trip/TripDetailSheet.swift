import SwiftUI
import NativCore

/// Step-by-step directions for a selected journey, richer than Ruter. The boarding
/// leg UNFOLDS the folded line group into a slim POOL OF LINE OPTIONS (distinct
/// lines, soonest-first, live) — the rider taps the bus they'll catch, not a wall
/// of individual arrivals. A "see all arrivals" sheet keeps the full chronological
/// board one tap away. EVERY transit leg can reveal its own stop-by-stop path. Off
/// SIRI the arrivals are schedule-only (no live dots).
struct TripDetailSheet: View {
    let onClose: () -> Void

    @State private var vm: TripDetailViewModel
    @State private var expandedLegs: Set<Int> = []
    @State private var showAllArrivals = false

    /// The view owns the VM so the poll loop stays scoped to the sheet. Callers
    /// that also need the live data on the map can pass a shared VM via `vm:`.
    init(card: TripCard, onClose: @escaping () -> Void) {
        self.onClose = onClose
        _vm = State(initialValue: TripDetailViewModel(card: card))
    }
    init(vm: TripDetailViewModel, onClose: @escaping () -> Void) {
        self.onClose = onClose
        _vm = State(initialValue: vm)
    }

    private var card: TripCard { vm.card }
    private var it: Itinerary { card.representative }
    private var legs: [PlanLeg] { it.legs }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(legs.enumerated()), id: \.offset) { i, leg in
                        legBlock(index: i, leg: leg)
                    }
                    destinationNode
                }
            }
            .padding(.horizontal, 2)
        }
        // Load the boarding-group arrivals, then keep them fresh while the sheet is
        // up: tick ETAs every 15 s, re-pull the live board every 30 s. Cancels
        // automatically when the sheet closes.
        .task(id: card.id) {
            await vm.loadArrivals()
            var ticks = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if Task.isCancelled { break }
                vm.tick(now: Date())
                ticks += 1
                if ticks % 2 == 0 { await vm.loadArrivals() }
            }
        }
        .sheet(isPresented: $showAllArrivals) {
            AllArrivalsSheet(vm: vm, isPresented: $showAllArrivals)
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
            // Match the results header's close control (was .title3 — looked smaller
            // than the page that opened it).
            Button(action: onClose) {
                Image(systemName: "xmark.circle.fill").font(.largeTitle).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
    }

    // ── One leg: time + node + the content describing it ──
    @ViewBuilder
    private func legBlock(index i: Int, leg: PlanLeg) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(JerusalemTime.formatTime(leg.startTime))
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
                .frame(width: 46, alignment: .leading)

            VStack(spacing: 0) {
                Circle().fill(Color.primary).frame(width: 9, height: 9).padding(.top, 4)
                Rectangle().fill(legColor(leg)).frame(width: 3).frame(maxHeight: .infinity)
            }
            .frame(width: 12)

            VStack(alignment: .leading, spacing: 6) {
                Text(leg.from.name).font(.body.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                if i == card.boardingLegIndex {
                    boardingGroup(index: i, leg: leg)
                } else {
                    edge(leg)
                    if !leg.isWalk { legStops(index: i, leg: leg, tripId: leg.tripId) }
                }
            }
            .padding(.bottom, 18)
            Spacer(minLength: 0)
        }
        .frame(minHeight: 56)
    }

    // ── The boarding group: a slim pool of LINE options + see-all ──
    @ViewBuilder
    private func boardingGroup(index i: Int, leg: PlanLeg) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if vm.hasBoardingGroup, !vm.lineOptions.isEmpty {
                ForEach(vm.lineOptions) { opt in
                    LineOptionRow(option: opt, selected: isSelected(opt)) {
                        Task { await vm.select(tripId: opt.tripId) }
                    }
                }
                Button { showAllArrivals = true } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "list.bullet").font(.caption2)
                        Text("See all arrivals")
                    }
                    .font(.caption.weight(.medium)).foregroundStyle(Theme.accent)
                }
                .buttonStyle(.plain)
                .padding(.top, 2)
                // The bus the rider picked: its stop-by-stop path, board → alight.
                legStops(index: i, leg: leg, tripId: vm.selectedTripId, label: selectedRideLabel)
            } else if vm.hasBoardingGroup, !vm.loadedOnce {
                ProgressView().controlSize(.small).padding(.vertical, 4)
            } else {
                // No live board (walk-only fallback or empty): show the planned line.
                edge(leg)
                if !leg.isWalk { legStops(index: i, leg: leg, tripId: leg.tripId) }
            }
        }
    }

    private func isSelected(_ opt: TripDetailViewModel.LineOption) -> Bool {
        guard let sel = vm.selectedTripId else { return false }
        return opt.arrivals.contains { $0.id == sel }
    }
    private var selectedRideLabel: String? {
        vm.lineOptions.first(where: isSelected).map(\.line)
    }

    // ── A transit leg's (or the selected bus's) stops, collapsible + readable ──
    @ViewBuilder
    private func legStops(index i: Int, leg: PlanLeg, tripId: String?, label: String? = nil) -> some View {
        if let tripId {
            let path = vm.path(for: tripId)
            let ride = path.map { rideRange(stops: $0.stops, boardStopId: leg.from.stopId, alightStopId: leg.to.stopId) } ?? []
            let open = expandedLegs.contains(i)
            Button {
                if open { expandedLegs.remove(i) }
                else {
                    expandedLegs.insert(i)
                    Task { await vm.ensurePath(tripId) }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.triangle.turn.up.right.circle").font(.caption2)
                    Text(stopsButtonText(label: label, ride: ride, loading: vm.isLoadingPath(tripId) && path == nil))
                    Image(systemName: open ? "chevron.up" : "chevron.down").font(.caption2)
                }
                .font(.caption.weight(.medium)).foregroundStyle(Theme.accent)
                .padding(.vertical, 4).padding(.horizontal, 9)
                .background(Theme.accent.opacity(0.08), in: .capsule)
            }
            .buttonStyle(.plain)

            if open {
                if vm.isLoadingPath(tripId) && path == nil {
                    ProgressView().controlSize(.small).padding(.vertical, 4).padding(.leading, 4)
                } else if ride.count > 1 {
                    stopList(ride)
                } else if path != nil {
                    Text("Direct — no intermediate stops")
                        .font(.caption).foregroundStyle(.secondary).padding(.leading, 4)
                }
            }
        }
    }

    private func stopsButtonText(label: String?, ride: [LineStop], loading: Bool) -> String {
        if loading { return label ?? "Stops" }
        let n = max(0, ride.count - 1)   // segments between board and alight
        let base = n <= 0 ? "Direct" : "\(n) stops"
        if let label { return "\(label) · \(base)" }
        return base
    }

    /// A compact, readable stop list with a continuous rail. Board + alight bolded.
    private func stopList(_ ride: [LineStop]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(ride.enumerated()), id: \.element.stopId) { idx, s in
                let endpoint = idx == 0 || idx == ride.count - 1
                HStack(alignment: .center, spacing: 9) {
                    Text(JerusalemTime.formatGtfsHms(s.departureTime ?? s.arrivalTime ?? ""))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .frame(width: 38, alignment: .leading)
                    ZStack {
                        Rectangle().fill(Theme.accent.opacity(0.35)).frame(width: 2)
                            .padding(.vertical, idx == 0 ? 0 : -8)
                        Circle()
                            .fill(endpoint ? Theme.accent : Color(.secondarySystemBackground))
                            .frame(width: endpoint ? 9 : 6, height: endpoint ? 9 : 6)
                            .overlay(Circle().stroke(Theme.accent.opacity(0.5), lineWidth: endpoint ? 0 : 1.5))
                    }
                    .frame(width: 11)
                    Text(s.stopName)
                        .font(endpoint ? .caption.weight(.semibold) : .caption)
                        .foregroundStyle(endpoint ? .primary : .secondary)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
                .frame(height: 22)
            }
        }
        .padding(.leading, 2).padding(.top, 4)
    }

    // ── A non-boarding leg's headline (walk label or line glyph) ──
    @ViewBuilder
    private func edge(_ leg: PlanLeg) -> some View {
        if leg.isWalk {
            Label("Walk \(max(1, leg.durationSeconds / 60)) min", systemImage: "figure.walk")
                .font(.subheadline).foregroundStyle(Theme.accent)
        } else {
            HStack(spacing: 10) {
                transitGlyph(leg)
                let p = Headsign.parse(leg.headsign, routeLongName: leg.routeLongName)
                Text(p.city ?? p.station).font(.subheadline.weight(.medium)).lineLimit(1)
            }
        }
    }

    @ViewBuilder
    private func transitGlyph(_ leg: PlanLeg) -> some View {
        if leg.routeType == 2 || (leg.routeShortName ?? "").isEmpty {
            HStack(spacing: 5) {
                Image(systemName: "train.side.front.car")
                    .foregroundStyle(BrandColors.background(agencyId: "2"))
                Text(leg.to.name).font(.subheadline.weight(.semibold)).lineLimit(1)
            }
        } else {
            LineBadge(routeShortName: leg.routeShortName ?? "", agencyId: leg.agencyId,
                      routeType: leg.routeType, size: 24)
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

    /// The board→alight slice of a line's full stop list (inclusive). Falls back to
    /// the whole list if either endpoint isn't found.
    private func rideRange(stops: [LineStop], boardStopId: String?, alightStopId: String?) -> [LineStop] {
        guard let b = boardStopId, let a = alightStopId,
              let bi = stops.firstIndex(where: { $0.stopId == b }),
              let ai = stops.firstIndex(where: { $0.stopId == a }), bi <= ai
        else { return stops }
        return Array(stops[bi...ai])
    }
}

/// One LINE option in the boarding pool: badge + destination + the soonest live
/// ETA, with the next couple of times as a subline. Selecting it tracks that bus
/// (accent ring) and reveals its stops.
private struct LineOptionRow: View {
    let option: TripDetailViewModel.LineOption
    let selected: Bool
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 10) {
                LineBadge(routeShortName: option.line, agencyId: option.agencyId,
                          routeType: option.routeType, size: 24)
                VStack(alignment: .leading, spacing: 2) {
                    let p = Headsign.parse(option.headsign, routeLongName: nil)
                    Text(p.city ?? p.station).font(.subheadline.weight(.medium)).lineLimit(1)
                    if let sub = laterText {
                        Text(sub).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer()
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    if let soon = option.arrivals.first {
                        Text(JerusalemTime.etaLabel(minutes: soon.min, gtfs: soon.departureTime))
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(soon.min <= 1 ? Theme.accent : Color.primary)
                    }
                    if option.live { LiveDot(size: 6) }
                }
            }
            .padding(.vertical, 7)
            .padding(.horizontal, 10)
            .background(
                RoundedRectangle(cornerRadius: 10)
                    .fill(selected ? Theme.accent.opacity(0.10) : Color.clear)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(selected ? Theme.accent.opacity(0.6) : Color.clear, lineWidth: 1.5)
            )
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    /// "then 14:05, 14:20" — the next departures after the soonest, as clock times.
    private var laterText: String? {
        let later = option.laterArrivals.prefix(2)
        guard !later.isEmpty else { return nil }
        let times = later.map { JerusalemTime.formatGtfsHms($0.departureTime) }
        return "then " + times.joined(separator: ", ")
    }
}

/// The full chronological board for the boarding group — every individual arrival
/// across all the group's lines, the complete picture behind the slim options pool.
private struct AllArrivalsSheet: View {
    let vm: TripDetailViewModel
    @Binding var isPresented: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(vm.arrivals) { a in
                        Button {
                            Task { await vm.select(tripId: a.id) }
                            isPresented = false
                        } label: {
                            HStack(spacing: 12) {
                                LineBadge(routeShortName: a.line, agencyId: a.agencyId,
                                          routeType: a.routeType, size: 24)
                                let p = Headsign.parse(a.headsign, routeLongName: nil)
                                Text(p.city ?? p.station).font(.subheadline).lineLimit(1)
                                Spacer()
                                Text(JerusalemTime.etaLabel(minutes: a.min, gtfs: a.departureTime))
                                    .font(.subheadline.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(a.min <= 1 ? Theme.accent : Color.primary)
                                if a.live { LiveDot(size: 6) }
                            }
                            .padding(.vertical, 11)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        Divider()
                    }
                }
                .padding(.horizontal)
            }
            .navigationTitle("All arrivals")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { isPresented = false }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
