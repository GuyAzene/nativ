import SwiftUI
import NativCore

/// Step-by-step directions for a selected journey, richer than Ruter: the boarding
/// leg UNFOLDS the folded line group into a LIVE list of the next arrivals across
/// all its lines (e.g. 24/25/125/126), sorted soonest-first and auto-refreshing —
/// so "miss it, the next is on top". The rider taps the bus they'll catch and its
/// stop-by-stop path reveals inline; the rest of the journey continues below.
/// Walk/transfer legs and the destination come from the planned itinerary. Off SIRI
/// the arrivals are schedule-only (no live dots).
struct TripDetailSheet: View {
    let card: TripCard
    let onClose: () -> Void

    @State private var vm: TripDetailViewModel
    @State private var stopsOpen = false
    @State private var now = Date()

    init(card: TripCard, onClose: @escaping () -> Void) {
        self.card = card
        self.onClose = onClose
        _vm = State(initialValue: TripDetailViewModel(card: card))
    }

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
        // up: tick ETAs every 15 s, re-pull the live board every 30 s. Mirrors the
        // departures tab's loop; cancels automatically when the sheet closes.
        .task(id: card.id) {
            await vm.loadArrivals()
            var ticks = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if Task.isCancelled { break }
                now = Date()
                vm.tick(now: now)
                ticks += 1
                if ticks % 2 == 0 { await vm.loadArrivals() }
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

    // ── One leg: time + node + the colored edge describing it ──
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
                    boardingGroup(leg)
                } else {
                    edge(leg)
                }
            }
            .padding(.bottom, 18)
            Spacer(minLength: 0)
        }
        .frame(minHeight: 56)
    }

    // ── The boarding group: live next-arrivals across the group's lines ──
    @ViewBuilder
    private func boardingGroup(_ leg: PlanLeg) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if vm.hasBoardingGroup, !vm.arrivals.isEmpty {
                ForEach(vm.arrivals) { a in
                    BoardingArrivalRow(arrival: a, selected: a.id == vm.selectedTripId) {
                        Task { await vm.select(tripId: a.id) }
                        stopsOpen = false
                    }
                }
                if vm.selectedPath != nil {
                    stopsDisclosure(leg: leg)
                }
            } else if vm.hasBoardingGroup, !vm.loadedOnce {
                ProgressView().controlSize(.small).padding(.vertical, 4)
            } else {
                // No live board (walk-only fallback or empty): show the planned line.
                edge(leg)
            }
        }
    }

    /// The selected line's stop-by-stop path, board → alight, collapsible. Highlights
    /// the segment this journey actually rides (board stop -> the leg's alight stop).
    @ViewBuilder
    private func stopsDisclosure(leg: PlanLeg) -> some View {
        let stops = vm.selectedPath?.stops ?? []
        let ride = rideRange(stops: stops, boardStopId: leg.from.stopId, alightStopId: leg.to.stopId)
        Button { stopsOpen.toggle() } label: {
            HStack(spacing: 4) {
                Text(ride.count <= 1 ? "Direct" : "\(ride.count) stops")
                Image(systemName: stopsOpen ? "chevron.up" : "chevron.down").font(.caption2)
            }
            .font(.caption).foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)

        if stopsOpen {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(ride, id: \.stopId) { s in
                    HStack(spacing: 8) {
                        Text(JerusalemTime.formatGtfsHms(s.departureTime ?? s.arrivalTime ?? ""))
                            .font(.caption.monospacedDigit()).foregroundStyle(.tertiary)
                            .frame(width: 42, alignment: .leading)
                        Text(s.stopName).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            }
            .padding(.leading, 2)
        }
    }

    // ── A non-boarding transit leg, or the planned line when there's no live board ──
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

/// One boardable departure in the group: badge + destination + live ETA, selectable.
/// The selected run gets an accent ring so the rider sees which bus they're tracking.
private struct BoardingArrivalRow: View {
    let arrival: TripDetailViewModel.BoardingArrival
    let selected: Bool
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 10) {
                LineBadge(routeShortName: arrival.line, agencyId: arrival.agencyId,
                          routeType: arrival.routeType, size: 22)
                let p = Headsign.parse(arrival.headsign, routeLongName: nil)
                Text(p.city ?? p.station).font(.subheadline).lineLimit(1)
                Spacer()
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(arrival.min == 0 ? "Now" : "\(arrival.min) min")
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(arrival.min <= 1 ? Theme.accent : Color.primary)
                    if arrival.live { LiveDot(size: 6) }
                }
            }
            .padding(.vertical, 6)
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
}
