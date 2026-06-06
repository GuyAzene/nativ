import SwiftUI
import MapKit
import UIKit
import NativCore

enum HomeMode: Hashable { case find, departures }

/// The Travel tab: ONE persistent Apple Map with a draggable bottom sheet whose
/// contents change with the flow (Ruter model). Nothing pushes a separate
/// screen. Tapping From/To opens a dedicated search window over the map.
/// Picking both endpoints shows the journey list (sheet stays up). Selecting a
/// route drops the sheet for a map overview; dragging it back up reveals the
/// step-by-step directions.
struct TravelView: View {
    @Environment(LocationService.self) private var location
    @Environment(\.scenePhase) private var scenePhase

    @State private var homeVM = HomeViewModel()
    @State private var searchVM = SearchViewModel()
    @State private var resultsVM = ResultsViewModel()

    @State private var mode: HomeMode = .find
    @State private var activeParams: ResultsParams?
    @State private var selectedCard: TripCard?
    // Owned here so the map can read the SAME live selection the trip sheet drives
    // (selected line -> its shape + operator color on the map).
    @State private var tripVM: TripDetailViewModel?
    @State private var searchSheetOpen = false
    @State private var selectedLine: SelectedLine?
    @State private var detent: SheetDetent = .medium
    // Live Y of the sheet's top edge (window coords), for the map logo inset.
    @State private var sheetTopY: CGFloat = 100_000

    @State private var camera: MapCameraPosition = .region(
        MKCoordinateRegion(
            center: .init(latitude: AppConfig.telAviv.lat, longitude: AppConfig.telAviv.lon),
            span: .init(latitudeDelta: 0.05, longitudeDelta: 0.05)
        )
    )

    private var coordKey: String? {
        location.coordinate.map { "\($0.latitude),\($0.longitude)" }
    }
    private var showingResults: Bool { activeParams != nil && selectedCard == nil && mode == .find }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Map(position: $camera) { mapContent }
                .mapStyle(.standard(pointsOfInterest: .excludingAll))
                .ignoresSafeArea()
                // Keep the Apple Maps logo / Legal link just above the sheet's top
                // edge (mirrors the recenter button on the right), tracking the live
                // edge so it rides the sheet up and down.
                .safeAreaPadding(.bottom, mapBottomInset)
            // The recenter button is hosted by FloatingSheet, pinned just above the
            // sheet's top edge so it rides the edge with zero lag and fades at full.
            FloatingSheet(detent: $detent, edgeAccessory: edgeAccessory, topY: $sheetTopY) { sheetView }
                // Extend the panel container under the floating tab bar to the
                // physical screen bottom, else the map shows through in the band
                // between the sheet's bottom edge and the screen bottom.
                .ignoresSafeArea(.container, edges: .bottom)
        }
        .sheet(isPresented: $searchSheetOpen) {
            PlaceSearchSheet(vm: searchVM, isPresented: $searchSheetOpen)
        }
        .fullScreenCover(item: $selectedLine) { sel in
            LineDetailView(
                tripId: sel.tripId, lineShortName: sel.line,
                agencyId: sel.agencyId, routeType: sel.routeType,
                onClose: { selectedLine = nil }
            )
        }
        .onAppear {
            location.requestIfNeeded()
            syncMyLoc()
            seedDebug()
        }
        .onChange(of: coordKey) {
            syncMyLoc()
            guard let c = location.coordinate else { return }
            if activeParams == nil {
                camera = .region(regionCentering(on: c))
            }
            Task { await homeVM.loadNearby(lat: c.latitude, lon: c.longitude) }
        }
        .onChange(of: searchVM.navigate) { _, params in
            guard let params else { return }
            searchVM.navigate = nil
            mode = .find
            selectedCard = nil
            tripVM = nil
            activeParams = params
            detent = .large    // results stay up
            fitTrip(params)
            Task { await resultsVM.load(params) }
        }
        // Changing depart time / arrive-by while results are up re-runs the plan.
        .onChange(of: searchVM.departTime) { _, _ in reloadForTimeChange() }
        .onChange(of: searchVM.arriveBy) { _, _ in reloadForTimeChange() }
        // Never show stale journeys. When the app returns to the foreground with a
        // results list up, re-run the plan so a server deploy, a feed refresh, or
        // (for "leave now") elapsed time can't leave the rider staring at old cards.
        // 30 s guard so quick app-switches don't re-shuffle the list needlessly.
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active, showingResults else { return }
            if let t = resultsVM.lastLoadedAt, Date().timeIntervalSince(t) < 30 { return }
            reloadForTimeChange()
        }
        // Map follows the checkpoint: as the sheet resizes, re-frame so the user's
        // location stays at the center of the *visible* map. Then the same point is
        // under the recenter button at every checkpoint (pressing it changes nothing).
        .onChange(of: detent) { _, _ in
            guard selectedCard == nil, activeParams == nil, let c = location.coordinate else { return }
            withAnimation { camera = .region(regionCentering(on: c)) }
        }
        // Tick ETAs (and silently refetch the expanded stop) every 15s while on
        // the Departures tab. Recompute is cached, not per-render.
        .task(id: mode) {
            guard mode == .departures else { return }
            var ticks = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if Task.isCancelled { break }
                homeVM.tick()
                ticks += 1
                if ticks % 2 == 0, let id = homeVM.expandedStopId {
                    await homeVM.loadUpcoming(id, silent: true)
                }
            }
        }
    }

    // ── Map ──
    @MapContentBuilder
    private var mapContent: some MapContent {
        UserAnnotation()
        if let card = selectedCard {
            routeContent(card)
        } else if let p = activeParams {
            Marker("From", systemImage: "circle.fill", coordinate: .init(latitude: p.fromLat, longitude: p.fromLon))
                .tint(Theme.accent)
            Marker("To", systemImage: "mappin", coordinate: .init(latitude: p.toLat, longitude: p.toLon))
                .tint(.red)
        } else if mode == .departures {
            ForEach(homeVM.stops ?? []) { stop in
                Annotation(stop.stopName, coordinate: .init(latitude: stop.stopLat, longitude: stop.stopLon)) {
                    StopPin()
                }
            }
        }
    }

    @MapContentBuilder
    private func routeContent(_ card: TripCard) -> some MapContent {
        let legs = card.representative.legs
        ForEach(Array(legs.enumerated()), id: \.offset) { i, leg in
            if leg.isWalk {
                // Follows the OSM street path; dashed.
                MapPolyline(coordinates: legCoordinates(leg))
                    .stroke(.gray, style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round, dash: [2, 8]))
            } else {
                // The SELECTED line's ridden shape + operator color (so picking 425
                // in a 25/125/425 group redraws 425's route and recolors it). Falls
                // back to the planned leg's shape/color until a path loads.
                let draw = transitLegDraw(index: i, leg: leg)
                MapPolyline(coordinates: draw.coords)
                    .stroke(draw.color, style: StrokeStyle(lineWidth: 6, lineCap: .round, lineJoin: .round))
            }
        }
        if let first = legs.first {
            Marker("Start", systemImage: "circle.fill",
                   coordinate: .init(latitude: first.from.lat, longitude: first.from.lon)).tint(Theme.accent)
        }
        if let last = legs.last {
            Marker("End", systemImage: "mappin",
                   coordinate: .init(latitude: last.to.lat, longitude: last.to.lon)).tint(.red)
        }
    }

    /// What to draw for a transit leg: the rider's SELECTED line in this leg's group
    /// (its ridden shape + operator color), or the planned leg's shape/color until a
    /// selection's path has loaded. Reads `tripVM` so a selection change redraws.
    private func transitLegDraw(index i: Int, leg: PlanLeg) -> (coords: [CLLocationCoordinate2D], color: Color) {
        if let vm = tripVM,
           let board = vm.board(forLeg: i),
           let sel = board.selectedTripId,
           let path = vm.path(for: sel) {
            let ridden = path.riddenCoordinates(
                fromLat: leg.from.lat, fromLon: leg.from.lon,
                toLat: leg.to.lat, toLon: leg.to.lon)
            if ridden.count >= 2 {
                return (ridden.map { .init(latitude: $0.lat, longitude: $0.lon) },
                        BrandColors.background(agencyId: path.agencyId))
            }
        }
        return (legCoordinates(leg), BrandColors.background(agencyId: leg.agencyId))
    }

    /// Decoded leg path (engine geometry when present), else a straight segment.
    private func legCoordinates(_ leg: PlanLeg) -> [CLLocationCoordinate2D] {
        if let g = leg.geometry, !g.isEmpty {
            let pts = Polyline.decode(g)
            if pts.count >= 2 {
                return pts.map { .init(latitude: $0.lat, longitude: $0.lon) }
            }
        }
        return [.init(latitude: leg.from.lat, longitude: leg.from.lon),
                .init(latitude: leg.to.lat, longitude: leg.to.lon)]
    }

    // ── Sheet content (FloatingPanel hosts + drives it; one scroll view it
    //    tracks for the drag/scroll handoff) ──
    @ViewBuilder
    private var sheetView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if selectedCard != nil, let vm = tripVM {
                    TripDetailSheet(vm: vm) { closeTrip() }
                } else if showingResults {
                    resultsHeader
                    fromToCard
                    pills
                    Divider()
                    resultsBody
                } else {
                    Text(greeting).font(.largeTitle.bold())
                    // Native segmented control via UIKit bridge, NOT SwiftUI's
                    // Picker(.segmented): the SwiftUI bridge loses its first tap
                    // when layered over the Map (see NativeSegmentedControl docs).
                    NativeSegmentedControl(segments: [
                        .init(title: "Find journey", value: HomeMode.find),
                        .init(title: "Departures", value: HomeMode.departures),
                    ], selection: $mode)
                    .frame(height: 32)
                    if mode == .find {
                        // No Departure/Filter pills here — like Ruter, they appear
                        // only once a destination is chosen (the results view).
                        fromToCard
                        Divider()
                        findHint
                    } else {
                        departuresBody
                    }
                }
            }
            .padding()
            .padding(.bottom, 40)
        }
        .scrollIndicators(.hidden)
        // Always allow the inner scroll to bounce. At the full position the sheet
        // edge is held firm (see FloatingSheet), so this bounce is what lets the
        // From/To content rubber-band up a little without the sheet itself moving.
        .scrollBounceBehavior(.always)
        // Translucent sheet (the "clear look"): the map shows faintly behind, and
        // the glass toggle has real content to refract. Fills the rounded surface
        // (FloatingPanel clips to its corner radius).
        .background(.regularMaterial)
    }

    /// The control FloatingSheet pins above the sheet edge. Empty while a route
    /// owns the map framing (the button has nothing to recenter onto then).
    private var edgeAccessory: AnyView {
        selectedCard == nil ? AnyView(recenterButton) : AnyView(EmptyView())
    }

    // Floating recenter control. Position + fade are handled by FloatingSheet,
    // which pins it to the sheet's top edge.
    private var recenterButton: some View {
        Button(action: recenterOnUser) {
            Image(systemName: "location.fill")
                .font(.headline)
                .foregroundStyle(location.coordinate == nil ? Color.secondary : Theme.accent)
                .frame(width: 46, height: 46)
                .background(.regularMaterial, in: .circle)
                .overlay(Circle().stroke(.quaternary, lineWidth: 0.5))
                .shadow(radius: 4, y: 1)
        }
        .buttonStyle(.plain)
        .disabled(location.coordinate == nil)
    }

    private var resultsHeader: some View {
        HStack {
            Text("Journeys").font(.largeTitle.bold())
            Spacer()
            Button { activeParams = nil; detent = .medium } label: {
                Image(systemName: "xmark.circle.fill").font(.largeTitle).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
    }

    // ── From/To card (display-only; tap opens the search window) ──
    private var fromToCard: some View {
        ZStack(alignment: .trailing) {
            VStack(spacing: 0) {
                cardRow(.from)
                Divider().padding(.leading, 16)
                cardRow(.to)
            }
            Image(systemName: "arrow.up.arrow.down")
                .font(.subheadline.weight(.semibold))
                .frame(width: 34, height: 34)
                .background(Color(.tertiarySystemBackground), in: .circle)
                .contentShape(.circle)
                .onTapGesture { searchVM.swap() }
                .padding(.trailing, 10)
        }
        .background(Color(.tertiarySystemBackground).opacity(0.6), in: .rect(cornerRadius: 14))
    }

    @ViewBuilder
    private func cardRow(_ field: SearchViewModel.Field) -> some View {
        let isFrom = field == .from
        let useMyLoc = searchVM.form.isMyLocation(field)
        let text = searchVM.form.label(field)
        HStack(spacing: 10) {
            Text(isFrom ? "From" : "To")
                .font(.subheadline).foregroundStyle(.secondary)
                .frame(width: 40, alignment: .leading)
            if useMyLoc {
                Text("My location").foregroundStyle(Theme.accent).fontWeight(.medium)
            } else if text.isEmpty {
                Text(isFrom ? "Starting point" : "Destination").foregroundStyle(.secondary)
            } else {
                Text(text).foregroundStyle(.primary).lineLimit(1)
            }
            Spacer()
        }
        .padding(.horizontal, 16).padding(.vertical, 15).padding(.trailing, 44)
        .contentShape(.rect)
        // onTapGesture (not Button) so a swipe drags the sheet instead of opening.
        .onTapGesture { openSearch(field) }
    }

    private var pills: some View {
        HStack(spacing: 10) {
            DeparturePill(time: $searchVM.departTime, arriveBy: $searchVM.arriveBy)
            FilterPill(modes: $searchVM.enabledModes)
            Spacer()
        }
    }

    private var findHint: some View {
        VStack(spacing: 8) {
            Image(systemName: "magnifyingglass").font(.largeTitle).foregroundStyle(.tertiary)
            Text("You can search for stops, addresses, areas and more")
                .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 32)
    }

    // ── Results body ──
    @ViewBuilder
    private var resultsBody: some View {
        switch resultsVM.state {
        case .loading:
            ProgressView("Finding routes").frame(maxWidth: .infinity).padding(.vertical, 28)
        case .error(let msg):
            sheetMessage("exclamationmark.triangle", "Couldn't plan this trip", msg)
        case .empty:
            sheetMessage("tram", "No routes found", "No transit options near that time.")
        case .loaded:
            ForEach(resultsVM.visibleCards) { card in
                TripCardView(card: card)
                    .contentShape(.rect)
                    .onTapGesture { select(card) }
            }
        }
    }

    // ── Departures body (nearby stops) ──
    @ViewBuilder
    private var departuresBody: some View {
        if location.permanentlyDenied {
            sheetMessage("location.slash", "Location off", "Enable location access to see nearby stops.")
        } else if location.coordinate == nil && homeVM.stops == nil {
            ProgressView("Finding stops near you").frame(maxWidth: .infinity).padding(.vertical, 24)
        } else if let err = homeVM.stopsError, homeVM.stops == nil {
            sheetMessage("exclamationmark.triangle", "Couldn't load stops", err)
        } else if let stops = homeVM.stops {
            if stops.isEmpty {
                sheetMessage("bus", "No stops nearby", "Nothing within \(AppConfig.nearbyRadiusMeters)m.")
            } else {
                ForEach(stops) { stop in
                    NearbyStopCard(
                        stop: NearbyStopVM(id: stop.stopId, name: stop.stopName, code: stop.stopCode),
                        expanded: homeVM.expandedStopId == stop.stopId,
                        groups: homeVM.groups(for: stop.stopId),
                        depState: homeVM.departures[stop.stopId],
                        onTap: { homeVM.toggle(stop.stopId) },
                        onSelectLine: { g in
                            guard let tripId = g.tripId else { return }
                            selectedLine = SelectedLine(
                                tripId: tripId, line: g.line,
                                agencyId: g.agencyId, routeType: g.routeType)
                        }
                    )
                }
            }
        } else {
            ProgressView().frame(maxWidth: .infinity).padding(.vertical, 24)
        }
    }

    private func sheetMessage(_ icon: String, _ title: String, _ subtitle: String) -> some View {
        VStack(spacing: 6) {
            Image(systemName: icon).font(.title2).foregroundStyle(.secondary)
            Text(title).font(.headline)
            Text(subtitle).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 24)
    }

    // ── Actions ──
    private func openSearch(_ field: SearchViewModel.Field) {
        searchVM.beginEditing(field)
        searchSheetOpen = true
    }

    private func select(_ card: TripCard) {
        selectedCard = card
        tripVM = TripDetailViewModel(card: card)
        detent = .small   // drop down for the map overview
        fitRoute(card)
    }

    private func closeTrip() {
        selectedCard = nil
        tripVM = nil
        detent = .large
        if let p = activeParams { fitTrip(p) }
    }

    /// Re-query the plan with the current depart time when results are showing.
    private func reloadForTimeChange() {
        guard let p = activeParams else { return }
        let np = ResultsParams(
            fromLat: p.fromLat, fromLon: p.fromLon, fromLabel: p.fromLabel,
            toLat: p.toLat, toLon: p.toLon, toLabel: p.toLabel,
            timeISO: searchVM.timeISO, arriveBy: searchVM.arriveBy
        )
        selectedCard = nil
        tripVM = nil
        activeParams = np
        Task { await resultsVM.load(np) }
    }

    // ── Helpers ──
    private var greeting: String {
        switch Calendar.current.component(.hour, from: Date()) {
        case 5..<12: return "Good morning"
        case 12..<18: return "Good afternoon"
        default: return "Good evening"
        }
    }

    private func syncMyLoc() {
        searchVM.myLoc = location.coordinate.map { ($0.latitude, $0.longitude) }
    }

    // ── Recenter, framed into the visible map (above the sheet) ──
    private func recenterOnUser() {
        guard let c = location.coordinate else { return }
        withAnimation { camera = .region(regionCentering(on: c)) }
    }

    /// Region whose center is shifted south by half the sheet-covered fraction,
    /// so the user's coordinate lands at the midpoint between the screen top and
    /// the sheet's top edge (the center of the *visible* map), not behind it.
    private func regionCentering(
        on c: CLLocationCoordinate2D, latΔ: Double = 0.014, lonΔ: Double = 0.014
    ) -> MKCoordinateRegion {
        let centerLat = c.latitude - latΔ * coveredFraction / 2
        return MKCoordinateRegion(
            center: .init(latitude: centerLat, longitude: c.longitude),
            span: .init(latitudeDelta: latΔ, longitudeDelta: lonΔ))
    }

    /// Active screen height via the window scene. `UIScreen.main` is deprecated
    /// in iOS 26; read the screen through the connected window scene instead.
    private var screenHeight: CGFloat {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first?.screen.bounds.height ?? 844
    }

    /// Fraction of the screen height the sheet covers at the current detent.
    /// Matches the FloatingPanel anchors (tip = 168pt, half = 0.55).
    private var coveredFraction: Double {
        let h = max(screenHeight, 1)
        switch detent {
        case .small:  return min(0.6, 168 / h)   // tip: header only
        case .medium: return 0.55                // half
        case .large:  return 0.55                // map mostly hidden; cap the shift
        }
    }

    /// Bottom inset for the map's ornaments (Apple logo / Legal), so they ride just
    /// above the live sheet edge. Capped so the full position (edge near the top,
    /// map hidden) doesn't apply an extreme inset that distorts the map layout.
    private var mapBottomInset: CGFloat {
        let raw = screenHeight - sheetTopY + 28
        return min(max(raw, 0), screenHeight * 0.6)
    }

    private func fitTrip(_ p: ResultsParams) {
        fitRegion([.init(latitude: p.fromLat, longitude: p.fromLon),
                   .init(latitude: p.toLat, longitude: p.toLon)])
    }

    private func fitRoute(_ card: TripCard) {
        let coords = card.representative.legs.flatMap { legCoordinates($0) }
        fitRegion(coords)
    }

    private func fitRegion(_ coords: [CLLocationCoordinate2D]) {
        guard !coords.isEmpty else { return }
        let lats = coords.map(\.latitude), lons = coords.map(\.longitude)
        let center = CLLocationCoordinate2D(
            latitude: (lats.min()! + lats.max()!) / 2, longitude: (lons.min()! + lons.max()!) / 2)
        let span = MKCoordinateSpan(
            latitudeDelta: (lats.max()! - lats.min()!) * 1.6 + 0.02,
            longitudeDelta: (lons.max()! - lons.min()!) * 1.6 + 0.02)
        withAnimation { camera = .region(MKCoordinateRegion(center: center, span: span)) }
    }

    private func seedDebug() {
        let env = ProcessInfo.processInfo.environment["NATIV_DEBUG_RESULTS"]
        if env == "search" {
            mode = .find
            searchVM.beginEditing(.to)
            searchSheetOpen = true
            return
        }
        if activeParams == nil, let od = env, od != "search" {
            mode = .find
            let p = ResultsParams.debug(od)
            searchVM.form = JourneyForm(
                from: .place(JourneyPlace(lat: p.fromLat, lon: p.fromLon, label: p.fromLabel)),
                to: .place(JourneyPlace(lat: p.toLat, lon: p.toLon, label: p.toLabel))
            )
            activeParams = p
            detent = .large
            fitTrip(p)
            Task {
                await resultsVM.load(p)
                if let sel = ProcessInfo.processInfo.environment["NATIV_DEBUG_SELECT"],
                   let first = resultsVM.visibleCards.first {
                    select(first)
                    if sel == "trip" { detent = .large }   // show the timeline
                }
            }
        }
    }
}

/// Small map marker for a transit stop.
struct StopPin: View {
    var body: some View {
        Image(systemName: "bus.fill")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(.white)
            .padding(6)
            .background(Theme.accent, in: .circle)
            .overlay(Circle().stroke(.white, lineWidth: 1.5))
            .shadow(radius: 2)
    }
}

/// Apple Maps autocomplete row.
struct SuggestionRow: View {
    let completion: MKLocalSearchCompletion
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "mappin").foregroundStyle(.secondary).frame(width: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(completion.title).lineLimit(1)
                if !completion.subtitle.isEmpty {
                    Text(completion.subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer()
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
    }
}
