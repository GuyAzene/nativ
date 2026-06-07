import SwiftUI
import MapKit
import NativCore

/// Full-screen live-line view, opened by tapping a line in the departures
/// list. ONE Apple Map showing the line's path, all its stops, and every live
/// vehicle currently on it (positions update on an interval), with a draggable
/// bottom sheet listing the stops in order. Same map-first + FloatingPanel
/// model as the Travel tab.
struct LineDetailView: View {
    let tripId: String
    // Display hints so the header renders instantly while the path loads.
    let lineShortName: String
    let agencyId: String?
    let routeType: Int?
    var onClose: () -> Void

    @State private var vm = LineDetailViewModel()
    @State private var detent: SheetDetent = .medium
    @State private var camera: MapCameraPosition = .automatic

    private var lineColor: Color {
        routeType == 5 ? BrandColors.fallbackBg : BrandColors.background(agencyId: agencyId)
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            Map(position: $camera) { mapContent }
                .mapStyle(.standard(pointsOfInterest: .excludingAll))
                .ignoresSafeArea()
                .safeAreaPadding(.bottom, 258)
            FloatingSheet(detent: $detent) { sheetView }
            closeButton
        }
        .task { await vm.load(tripId: tripId) }
        // Fit the camera once the path arrives.
        .onChange(of: vm.routeId) { _, id in if id != nil { fitPath() } }
        // Live vehicle polling — starts once the path (and thus route_id) loads.
        // 6s cadence so movement feels live; the bridge refreshes its snapshot
        // every ~15s, so this re-reads new positions within a few seconds of
        // each bridge update rather than in chunky 12s steps.
        .task(id: vm.routeId) {
            guard vm.routeId != nil else { return }
            var n = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(6))
                if Task.isCancelled { break }
                await vm.refreshVehicles()
                n += 1
                // Re-pull the path every other tick (~12s) so the live per-stop
                // times re-estimate as the bus moves; vehicles refresh every 6s.
                if n % 2 == 0 { await vm.refreshPath() }
            }
        }
    }

    // ── Map ──
    @MapContentBuilder
    private var mapContent: some MapContent {
        if let path = vm.path {
            let coords = path.pathCoordinates.map { CLLocationCoordinate2D(latitude: $0.lat, longitude: $0.lon) }
            if coords.count >= 2 {
                MapPolyline(coordinates: coords)
                    .stroke(lineColor, style: StrokeStyle(lineWidth: 6, lineCap: .round, lineJoin: .round))
            }
            // Stop markers: small dots, terminals emphasized.
            ForEach(path.stops) { stop in
                Annotation("", coordinate: .init(latitude: stop.stopLat, longitude: stop.stopLon)) {
                    StopDot(isTerminal: stop.stopSequence == 1 || stop.stopSequence == path.stops.count,
                            color: lineColor)
                }
            }
            // Live vehicles.
            ForEach(vm.vehicles) { v in
                Annotation("", coordinate: .init(latitude: v.lat, longitude: v.lon)) {
                    VehiclePin(bearing: v.bearing, color: lineColor)
                }
            }
        }
    }

    // ── Sheet ──
    @ViewBuilder
    private var sheetView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                switch vm.state {
                case .loading:
                    ProgressView("Loading line").frame(maxWidth: .infinity).padding(.vertical, 28)
                case .error(let msg):
                    message("exclamationmark.triangle", "Couldn't load this line", msg)
                case .loaded(let path):
                    stopList(path)
                }
            }
            .padding()
            .padding(.bottom, 40)
        }
        .scrollIndicators(.hidden)
    }

    private var header: some View {
        let headsign = vm.path?.headsign
        let parsed = headsign.map { Headsign.parse($0, routeLongName: vm.path?.routeLongName) }
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                LineBadge(routeShortName: vm.path?.routeShortName ?? lineShortName,
                          agencyId: agencyId, routeType: routeType, size: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(parsed?.city ?? parsed?.station ?? "Line")
                        .font(.title3.bold()).lineLimit(1)
                    liveSubtitle
                }
                Spacer()
            }
        }
    }

    @ViewBuilder
    private var liveSubtitle: some View {
        let n = vm.vehicles.count
        if vm.vehiclesRealtime && n > 0 {
            HStack(spacing: 5) {
                LiveDot(size: 6)
                Text(n == 1 ? "1 vehicle live" : "\(n) vehicles live")
                    .font(.caption).foregroundStyle(.secondary)
            }
        } else {
            Text(vm.path.map { "\($0.stops.count) stops" } ?? " ")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func stopList(_ path: LinePath) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(path.stops.enumerated()), id: \.element.id) { idx, stop in
                StopListRow(
                    stop: stop, color: lineColor,
                    isFirst: idx == 0, isLast: idx == path.stops.count - 1
                )
            }
        }
        .padding(.vertical, 4)
        .background(Color(.tertiarySystemBackground).opacity(0.5), in: .rect(cornerRadius: 14))
    }

    private var closeButton: some View {
        Button(action: onClose) {
            Image(systemName: "xmark")
                .font(.headline.weight(.bold))
                .foregroundStyle(.primary)
                .frame(width: 38, height: 38)
                .background(.regularMaterial, in: .circle)
                .overlay(Circle().stroke(.quaternary, lineWidth: 0.5))
        }
        .padding(.leading, 16)
        .padding(.top, 8)
    }

    private func message(_ icon: String, _ title: String, _ subtitle: String) -> some View {
        VStack(spacing: 6) {
            Image(systemName: icon).font(.title2).foregroundStyle(.secondary)
            Text(title).font(.headline)
            Text(subtitle).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 24)
    }

    // ── Camera ──
    private func fitPath() {
        guard let coords = vm.path?.pathCoordinates, !coords.isEmpty else { return }
        let lats = coords.map(\.lat), lons = coords.map(\.lon)
        let center = CLLocationCoordinate2D(
            latitude: (lats.min()! + lats.max()!) / 2,
            longitude: (lons.min()! + lons.max()!) / 2)
        let span = MKCoordinateSpan(
            latitudeDelta: (lats.max()! - lats.min()!) * 1.4 + 0.01,
            longitudeDelta: (lons.max()! - lons.min()!) * 1.4 + 0.01)
        withAnimation { camera = .region(MKCoordinateRegion(center: center, span: span)) }
    }
}

/// A stop dot on the map. Terminals are larger and filled; intermediates are
/// small white-cored dots in the line color.
private struct StopDot: View {
    let isTerminal: Bool
    let color: Color
    var body: some View {
        if isTerminal {
            Circle().fill(color)
                .frame(width: 13, height: 13)
                .overlay(Circle().stroke(.white, lineWidth: 2))
                .shadow(radius: 1)
        } else {
            Circle().fill(.white)
                .frame(width: 8, height: 8)
                .overlay(Circle().stroke(color, lineWidth: 2.5))
        }
    }
}

/// A live vehicle: a line-colored disc with a heading arrow (rotated by the
/// SIRI bearing when present, hidden otherwise).
private struct VehiclePin: View {
    let bearing: Double?
    let color: Color
    var body: some View {
        ZStack {
            Circle().fill(color)
                .frame(width: 22, height: 22)
                .overlay(Circle().stroke(.white, lineWidth: 2))
                .shadow(radius: 2)
            if let b = bearing {
                Image(systemName: "arrowtriangle.up.fill")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(.white)
                    .rotationEffect(.degrees(b))
            } else {
                Image(systemName: "bus.fill")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.white)
            }
        }
    }
}

/// One stop in the overlay list: a connector rail in the line color + the stop
/// name + its scheduled time.
private struct StopListRow: View {
    let stop: LineStop
    let color: Color
    let isFirst: Bool
    let isLast: Bool

    var body: some View {
        HStack(spacing: 12) {
            // Connector rail with a node.
            ZStack {
                VStack(spacing: 0) {
                    Rectangle().fill(isFirst ? Color.clear : color).frame(width: 3)
                    Rectangle().fill(isLast ? Color.clear : color).frame(width: 3)
                }
                Circle().fill(.white).frame(width: 11, height: 11)
                    .overlay(Circle().stroke(color, lineWidth: 3))
            }
            .frame(width: 16)

            Text(stop.stopName).font(.subheadline).lineLimit(1)
            Spacer()
            timeLabel
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 38)
    }

    /// Live predicted arrival (green + dot) when a vehicle is behind this stop,
    /// otherwise the scheduled clock time (grey).
    @ViewBuilder
    private var timeLabel: some View {
        if stop.realtime == true, let p = stop.predictedArrivalTime {
            let t = JerusalemTime.formatTime(p)
            if !t.isEmpty {
                HStack(spacing: 5) {
                    Text(t).font(.subheadline.monospacedDigit().weight(.semibold))
                        .foregroundStyle(Theme.liveGreen)
                    LiveDot(size: 6)
                }
            }
        } else if let t = scheduled {
            Text(t).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
        }
    }

    private var scheduled: String? {
        guard let raw = stop.departureTime ?? stop.arrivalTime else { return nil }
        let f = JerusalemTime.formatGtfsHms(raw)
        return f.isEmpty ? nil : f
    }
}
