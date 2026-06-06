import SwiftUI
import NativCore

/// Step-by-step directions, richer than Ruter. EVERY transit leg unfolds its folded
/// line group into a slim POOL OF LINE OPTIONS, anchored at that leg's planned time:
/// a depart-now boarding leg shows LIVE next arrivals (green, "N min"); a future or
/// onward leg shows the scheduled departures (clock times, no live dots). A "see all
/// arrivals" sheet keeps the full chronological board one tap away, and each leg can
/// reveal its stop-by-stop path.
struct TripDetailSheet: View {
    let onClose: () -> Void

    /// Identifiable wrapper so a leg index can drive `.sheet(item:)`.
    private struct LegRef: Identifiable { let id: Int }

    @State private var vm: TripDetailViewModel
    @State private var expandedLegs: Set<Int> = []
    @State private var allArrivalsLeg: LegRef?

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
        // Load all legs' boards, then keep live ones fresh: tick every 15 s,
        // re-pull every 30 s. Scheduled boards don't change, but a re-pull is cheap
        // and keeps a now-departing boarding leg honest. Cancels on close.
        .task(id: card.id) {
            await vm.loadAll()
            var ticks = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if Task.isCancelled { break }
                vm.tick(now: Date())
                ticks += 1
                if ticks % 2 == 0 { await vm.loadAll() }
            }
        }
        .sheet(item: $allArrivalsLeg) { ref in
            AllArrivalsSheet(board: vm.board(forLeg: ref.id), onSelect: { tid in
                Task { await vm.select(legIndex: ref.id, tripId: tid) }
            })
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
                if leg.isWalk {
                    walkLabel(leg)
                } else {
                    legGroup(index: i, leg: leg)
                }
            }
            .padding(.bottom, 18)
            Spacer(minLength: 0)
        }
        .frame(minHeight: 56)
    }

    // ── A transit leg's group: the pool of line options + see-all + stops ──
    @ViewBuilder
    private func legGroup(index i: Int, leg: PlanLeg) -> some View {
        let board = vm.board(forLeg: i)
        VStack(alignment: .leading, spacing: 8) {
            if let board, !board.lineOptions.isEmpty {
                ForEach(board.lineOptions) { opt in
                    LineOptionRow(option: opt, selected: isSelected(board, opt)) {
                        Task { await vm.select(legIndex: i, tripId: opt.tripId) }
                    }
                }
                if board.arrivals.count > board.lineOptions.count {
                    Button { allArrivalsLeg = LegRef(id: i) } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "list.bullet").font(.caption2)
                            Text("See all arrivals")
                        }
                        .font(.caption.weight(.medium)).foregroundStyle(Theme.accent)
                    }
                    .buttonStyle(.plain).padding(.top, 2)
                }
                legStops(index: i, leg: leg, tripId: board.selectedTripId,
                         label: selectedLineLabel(board))
            } else if board == nil || board?.loadedOnce == false {
                ProgressView().controlSize(.small).padding(.vertical, 4)
            } else {
                // Board came back empty (no scheduled service in the window): show
                // the planned line so the leg is never blank.
                staticLine(leg)
                legStops(index: i, leg: leg, tripId: leg.tripId)
            }
        }
    }

    private func isSelected(_ board: TripDetailViewModel.LegBoard, _ opt: TripDetailViewModel.LineOption) -> Bool {
        guard let sel = board.selectedTripId else { return false }
        return opt.arrivals.contains { $0.id == sel }
    }
    private func selectedLineLabel(_ board: TripDetailViewModel.LegBoard) -> String? {
        board.lineOptions.first { isSelected(board, $0) }?.line
    }

    // ── A leg's stops, collapsible + readable. "Direct" is shown ONLY once the path
    //    is loaded, never as a placeholder for an unknown count. ──
    @ViewBuilder
    private func legStops(index i: Int, leg: PlanLeg, tripId: String?, label: String? = nil) -> some View {
        if let tripId {
            let path = vm.path(for: tripId)
            let ride = path.map { rideRange(stops: $0.stops, boardStopId: leg.from.stopId, alightStopId: leg.to.stopId) } ?? []
            let open = expandedLegs.contains(i)
            Button {
                if open { expandedLegs.remove(i) }
                else { expandedLegs.insert(i); Task { await vm.ensurePath(tripId) } }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.triangle.turn.up.right.circle").font(.caption2)
                    Text(stopsButtonText(label: label, path: path, ride: ride))
                    Image(systemName: open ? "chevron.up" : "chevron.down").font(.caption2)
                }
                .font(.caption.weight(.medium)).foregroundStyle(Theme.accent)
                .padding(.vertical, 4).padding(.horizontal, 9)
                .background(Theme.accent.opacity(0.08), in: .capsule)
            }
            .buttonStyle(.plain)

            if open {
                if path == nil {
                    ProgressView().controlSize(.small).padding(.vertical, 4).padding(.leading, 4)
                } else if ride.count > 1 {
                    stopList(ride)
                } else {
                    Text("Direct — no intermediate stops")
                        .font(.caption).foregroundStyle(.secondary).padding(.leading, 4)
                }
            }
        }
    }

    /// Until the path loads, a neutral "Stops" — never "Direct" (the count is
    /// unknown, and a multi-stop ride flashing "Direct" was the reported bug).
    private func stopsButtonText(label: String?, path: LinePath?, ride: [LineStop]) -> String {
        guard path != nil else { return label.map { "\($0) · stops" } ?? "Stops" }
        let n = max(0, ride.count - 1)
        let base = n <= 0 ? "Direct" : "\(n) stops"
        return label.map { "\($0) · \(base)" } ?? base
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

    @ViewBuilder
    private func walkLabel(_ leg: PlanLeg) -> some View {
        Label("Walk \(max(1, leg.durationSeconds / 60)) min", systemImage: "figure.walk")
            .font(.subheadline).foregroundStyle(Theme.accent)
    }

    /// The planned line for a leg whose live/scheduled board came back empty.
    @ViewBuilder
    private func staticLine(_ leg: PlanLeg) -> some View {
        if leg.routeType == 2 || (leg.routeShortName ?? "").isEmpty {
            HStack(spacing: 5) {
                Image(systemName: "train.side.front.car").foregroundStyle(BrandColors.background(agencyId: "2"))
                Text(leg.to.name).font(.subheadline.weight(.semibold)).lineLimit(1)
            }
        } else {
            HStack(spacing: 10) {
                LineBadge(routeShortName: leg.routeShortName ?? "", agencyId: leg.agencyId,
                          routeType: leg.routeType, size: 24)
                let p = Headsign.parse(leg.headsign, routeLongName: leg.routeLongName)
                Text(p.city ?? p.station).font(.subheadline.weight(.medium)).lineLimit(1)
            }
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

    /// The board→alight slice of a line's full stop list (inclusive).
    private func rideRange(stops: [LineStop], boardStopId: String?, alightStopId: String?) -> [LineStop] {
        guard let b = boardStopId, let a = alightStopId,
              let bi = stops.firstIndex(where: { $0.stopId == b }),
              let ai = stops.firstIndex(where: { $0.stopId == a }), bi <= ai
        else { return stops }
        return Array(stops[bi...ai])
    }
}

/// Compact label for a departure: live runs show a "N min"/"Now" countdown, scheduled
/// ones a clock time (never a countdown — a tomorrow bus isn't "in 9 min").
private func departureLabel(_ a: TripDetailViewModel.BoardingArrival) -> String {
    a.live ? JerusalemTime.etaLabel(minutes: a.min, gtfs: a.departureTime)
           : JerusalemTime.formatGtfsHms(a.departureTime)
}

/// One LINE option in a leg's pool: badge + destination + soonest time, with the next
/// couple of times as a subline. Live rows pulse green; scheduled rows don't.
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
                    if let soon = option.soonest {
                        Text(departureLabel(soon))
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(soon.live && soon.min <= 1 ? Theme.accent : Color.primary)
                    }
                    if option.live { LiveDot(size: 6) }
                }
            }
            .padding(.vertical, 7).padding(.horizontal, 10)
            .background(RoundedRectangle(cornerRadius: 10).fill(selected ? Theme.accent.opacity(0.10) : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(selected ? Theme.accent.opacity(0.6) : Color.clear, lineWidth: 1.5))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    private var laterText: String? {
        let later = option.laterArrivals.prefix(2)
        guard !later.isEmpty else { return nil }
        return "then " + later.map { JerusalemTime.formatGtfsHms($0.departureTime) }.joined(separator: ", ")
    }
}

/// The full chronological board for a leg's group — every individual arrival across
/// all the group's lines, the complete picture behind the slim options pool.
private struct AllArrivalsSheet: View {
    let board: TripDetailViewModel.LegBoard?
    let onSelect: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(board?.arrivals ?? []) { a in
                        Button {
                            onSelect(a.id); dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                LineBadge(routeShortName: a.line, agencyId: a.agencyId,
                                          routeType: a.routeType, size: 24)
                                let p = Headsign.parse(a.headsign, routeLongName: nil)
                                Text(p.city ?? p.station).font(.subheadline).lineLimit(1)
                                Spacer()
                                Text(departureLabel(a))
                                    .font(.subheadline.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(a.live && a.min <= 1 ? Theme.accent : Color.primary)
                                if a.live { LiveDot(size: 6) }
                            }
                            .padding(.vertical, 11).contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        Divider()
                    }
                }
                .padding(.horizontal)
            }
            .navigationTitle("All arrivals")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}
