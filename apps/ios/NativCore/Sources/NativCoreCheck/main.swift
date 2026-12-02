import Foundation
import NativCore

// Minimal assert harness so NativCore's pure logic can be verified with the
// command-line toolchain (no XCTest/Testing). Mirrors the Swift Testing suites
// under Tests/ (which run in Xcode). `swift run NativCoreCheck`.

nonisolated(unsafe) var failures = 0
func check(_ cond: Bool, _ msg: String) {
    if cond { print("ok    \(msg)") } else { print("FAIL  \(msg)"); failures += 1 }
}

// ── JerusalemTime ──
check(JerusalemTime.formatDuration(30) == "<1 min", "formatDuration 30s")
check(JerusalemTime.formatDuration(45 * 60) == "45 min", "formatDuration 45m")
check(JerusalemTime.formatDuration(3600) == "1h", "formatDuration 1h")
check(JerusalemTime.formatDuration(105 * 60) == "1h 45m", "formatDuration 1h45m")
check(JerusalemTime.gtfsSeconds("25:30:00") == 25 * 3600 + 30 * 60, "gtfsSeconds 25:30")
check(JerusalemTime.formatGtfsHms("25:30:00") == "01:30", "formatGtfsHms overflow")
check(JerusalemTime.formatGtfsHms("08:05:00") == "08:05", "formatGtfsHms normal")
check(JerusalemTime.etaLabel(minutes: 0, gtfs: "08:05:00") == "Now", "etaLabel now")
check(JerusalemTime.etaLabel(minutes: 12, gtfs: "08:05:00") == "12 min", "etaLabel min")
check(JerusalemTime.etaLabel(minutes: 73, gtfs: "08:05:00") == "08:05", "etaLabel >60 -> HH:MM")

// LinePath.riddenStops clips by LOCATION (not stop_id) so a non-rep line in a group
// still shows board->dest, not its whole route.
do {
    let json = """
    {"realtime":false,"trip_id":"t","route_id":"r","stops":[
      {"stop_sequence":1,"stop_id":"a","stop_name":"A","stop_lat":32.10,"stop_lon":34.80},
      {"stop_sequence":2,"stop_id":"b","stop_name":"B","stop_lat":32.09,"stop_lon":34.79},
      {"stop_sequence":3,"stop_id":"c","stop_name":"C","stop_lat":32.08,"stop_lon":34.78},
      {"stop_sequence":4,"stop_id":"d","stop_name":"D","stop_lat":32.07,"stop_lon":34.77}
    ]}
    """.data(using: .utf8)!
    let path = try! JSONDecoder().decode(LinePath.self, from: json)
    // board near B (32.089,34.789), alight near C (32.081,34.781) -> [B,C]
    let ride = path.riddenStops(fromLat: 32.089, fromLon: 34.789, toLat: 32.081, toLon: 34.781)
    check(ride.map(\.stopId) == ["b", "c"], "riddenStops clips by location -> [b,c]")
}
check(JerusalemTime.formatDelay(0) == "On time", "delay on time")
check(JerusalemTime.formatDelay(5) == "5 min late", "delay late")
check(JerusalemTime.formatDelay(-2) == "2 min early", "delay early")
check(JerusalemTime.formatDelay(200) == nil, "delay stale >180")
check(JerusalemTime.formatTime("2026-06-04T06:00:00Z") == "09:00", "formatTime Z→IDT")
check(JerusalemTime.formatTime("2026-06-04T09:04:06.000+03:00") == "09:04", "formatTime frac+offset")

do {
    var c = DateComponents()
    c.year = 2026; c.month = 6; c.day = 4; c.hour = 8; c.minute = 0; c.second = 0
    c.timeZone = JerusalemTime.zone
    let now = Calendar(identifier: .gregorian).date(from: c)!
    check(JerusalemTime.minutesUntil("08:10:00", now: now) == 10, "minutesUntil +10")
    check(JerusalemTime.minutesUntil("07:50:00", now: now) == 0, "minutesUntil clamp 0")
}

// ── OperatorBrand (WCAG contrast borderlines from the source comments) ──
check(Operators.brand("16")?.textColor == "#FFFFFF", "Superbus #1A4A8C → white text")
check(Operators.brand("20")?.textColor == "#0A0A0A", "Carmelit #F7B500 → near-black text")
check(Operators.brand("3")?.color == "#008C3F", "Egged color")
check(Operators.brand("3")?.textColor == "#0A0A0A", "Egged green → near-black text (matches RN algo)")
check(Operators.brand("999") == nil, "unknown agency → nil (grey fallback)")
check(Operators.brand(nil) == nil, "nil agency → nil")

// ── PlanV2 decoding + scoring (one JSON exercises both) ──
let planJSON = """
{"realtime":false,"pipeline":"v2","count":1,
 "cards":[{"group_key":"g","mode_pattern":"WALK-BUS","representative_idx":0,"score":1425.0,
   "transit_slots":[{"mode":"BUS","truncated_count":0,
     "lines":[{"route_short_name":"25","route_ids":["2379"],"headway_seconds":600,
               "agency_id":"5","route_type":3,"headsign":"תל אביב יפו_אזורי חן","source":"enriched"}]}]}],
 "itineraries":[{"duration_seconds":1200,"start_time":"2026-06-04T06:00:00Z",
   "end_time":"2026-06-04T06:20:00Z","transfers":1,"legs":[
   {"mode":"WALK","from":{"name":"O","lat":1,"lon":2},
    "to":{"name":"S","lat":3,"lon":4,"stop_id":"13067","parent_station":"13067","stop_code":"43690"},
    "start_time":"2026-06-04T06:00:00Z","end_time":"2026-06-04T06:05:00Z","duration_seconds":300},
   {"mode":"BUS","from":{"name":"S","lat":3,"lon":4},"to":{"name":"D","lat":5,"lon":6},
    "start_time":"2026-06-04T06:05:00Z","end_time":"2026-06-04T06:20:00Z","duration_seconds":900,
    "route_short_name":"25","agency_id":"5","route_type":3,"headsign":"x",
    "intermediate_stops":[{"stop_id":"a","stop_name":"A","arrival_time":"06:10:00","departure_time":"06:10:00"}]}
 ]}]}
"""
do {
    let resp = try JSONDecoder().decode(PlanV2Response.self, from: Data(planJSON.utf8))
    check(resp.cards.count == 1, "decode: 1 card")
    check(resp.cards[0].score == 1425.0, "decode: card score")
    check(resp.cards[0].transitSlots[0].lines[0].isEnriched, "decode: enriched flag")
    check(resp.cards[0].transitSlots[0].lines[0].routeShortName == "25", "decode: line 25")
    let it = resp.itineraries[0]
    check(it.legs.count == 2, "decode: 2 legs")
    check(it.legs[0].isWalk, "decode: leg0 walk")
    check(it.legs[1].intermediateStops?.count == 1, "decode: 1 intermediate stop")
    check(it.legs[1].to.stopCode == nil && it.legs[0].to.stopCode == "43690", "decode: stop_code mapping")
    // scoring: now == start → initialWait 0; walk 300*1.75=525; bus 900*1.0=900; gap 0; penalty 0 → 1425
    let now = JerusalemTime.parseISO("2026-06-04T06:00:00Z")!
    check(ItineraryScoring.score(it, now: now) == 1425.0, "scoreItinerary == 1425")
} catch {
    check(false, "PlanV2 decode threw: \(error)")
}

// ── Headsign ──
do {
    let p = Headsign.parse("תל אביב יפו_רכבת מרכז")
    check(p.city == "תל אביב יפו", "headsign city")
    check(p.station == "רכבת מרכז", "headsign station")
}
check(Headsign.busDestination("חולון_מוזיאון אגד") == "חולון", "busDestination city")
check(Headsign.clean("foo,bar baz") == "foo", "clean truncates at comma")
check(Headsign.parse(nil).station == "", "headsign nil → empty")

// ── Geo ──
check(Geo.haversineMeters(32.0853, 34.7818, 32.0853, 34.7818) == 0, "haversine zero")
do {
    // ~0.009° lat ≈ ~1000m
    let d = Geo.haversineMeters(32.0853, 34.7818, 32.0943, 34.7818)
    check(abs(d - 1001) < 30, "haversine ~1km (got \(Int(d))m)")
}

// ── Polyline decode (Google reference example, precision 5) ──
do {
    let pts = Polyline.decode("_p~iF~ps|U_ulLnnqC_mqNvxq`@")
    check(pts.count == 3, "polyline: 3 points (got \(pts.count))")
    if pts.count == 3 {
        check(abs(pts[0].lat - 38.5) < 1e-4 && abs(pts[0].lon - (-120.2)) < 1e-4, "polyline pt0 (38.5,-120.2)")
        check(abs(pts[2].lat - 43.252) < 1e-4 && abs(pts[2].lon - (-126.453)) < 1e-4, "polyline pt2 (43.252,-126.453)")
    }
    check(Polyline.decode("").isEmpty, "polyline: empty → []")
}

// ── JourneyForm (From/To state machine) ──
do {
    let me = JourneyPlace(lat: 32.0, lon: 34.0, label: "My location")
    let runi = JourneyPlace(lat: 32.1, lon: 34.8, label: "Reichman University")
    let dest = JourneyPlace(lat: 31.7, lon: 35.2, label: "Jerusalem")

    // Default: From = My location, To = empty → not resolvable.
    var f = JourneyForm()
    check(f.isMyLocation(.from) && f.label(.to) == "", "form: default From=mylocation, To empty")
    check(f.resolved(myLoc: me) == nil, "form: not resolved until To set")

    // Pick To → resolves (re-search trigger).
    f.pick(.to, dest)
    check(f.resolved(myLoc: me)?.to == dest, "form: resolves after To picked")

    // BUG REPRO: From=place, then set From=My location → must show My location.
    f.pick(.from, runi)
    check(f.label(.from) == "Reichman University", "form: From shows picked place")
    f.useMyLocation(.from)
    check(f.isMyLocation(.from), "form: From switches back to My location")
    check(f.label(.from) == "My location", "form: From label is My location")

    // Invariant: setting one side to My location clears the other's My location.
    var g = JourneyForm(from: .place(runi), to: .myLocation)
    g.useMyLocation(.from)
    check(g.isMyLocation(.from) && !g.isMyLocation(.to), "form: only one My location at a time")
    check(g.label(.to) == "", "form: other side cleared when both would be My location")

    // Swap preserves the invariant and swaps values.
    var h = JourneyForm(from: .myLocation, to: .place(dest))
    h.swap()
    check(h.isMyLocation(.to) && h.label(.from) == "Jerusalem", "form: swap moves endpoints")
    check(h.resolved(myLoc: me)?.from == dest, "form: swapped From resolves to the place")
    check(h.resolved(myLoc: me)?.to == me, "form: swapped To resolves to My location")
}

// ── The current API's /plan response decodes (captured from the rebuilt API,
//    December 2026: only shown itineraries are sent, no stub fields) ──
do {
    let fixture = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures/plan_azrieli_jerusalem.json")
    let resp = try JSONDecoder().decode(PlanV2Response.self, from: try Data(contentsOf: fixture))
    check(resp.count == resp.cards.count && !resp.cards.isEmpty, "current /plan: count matches cards (\(resp.cards.count))")
    check(resp.cards.allSatisfy { resp.itineraries.indices.contains($0.representativeIdx) }, "current /plan: every representative_idx points at an itinerary")
    let cards = resp.cards.map { TripPresentation.cardToTripCard($0, itineraries: resp.itineraries) }
    check(cards.count == resp.cards.count, "current /plan: every card adapts to a trip card")
    check(cards.allSatisfy { !$0.linesByLeg.flatMap { $0 }.isEmpty }, "current /plan: every card shows a line")
} catch {
    check(false, "current /plan decode threw: \(error)")
}

// ── APIClient constructs (compile/link check; no network in harness) ──
check(APIClient(baseURL: URL(string: "https://api.nativ-app.com")!).baseURL.absoluteString == "https://api.nativ-app.com", "APIClient init")

// ── TripPresentation: adapter + sort + labels (golden, real /plan/otp2) ──
do {
    // Fixtures/ sits two dirs up from Sources/NativCoreCheck/main.swift.
    let fixture = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures/plan_otp2.json")
    let data = try Data(contentsOf: fixture)
    let resp = try JSONDecoder().decode(PlanV2Response.self, from: data)
    check(resp.cards.count == 5, "fixture: 5 cards (got \(resp.cards.count))")
    check(resp.itineraries.count == 12, "fixture: 12 itineraries (got \(resp.itineraries.count))")

    let cards = resp.cards.map { TripPresentation.cardToTripCard($0, itineraries: resp.itineraries) }
    check(cards.count == 5, "adapter: 5 trip cards")

    // First card: rep idx 1, 2 transit slots (lines 65 + 400), one leg per slot.
    let c0 = cards[0]
    let transitSlots = c0.linesByLeg.filter { !$0.isEmpty }
    check(transitSlots.count == 2, "adapter c0: 2 transit slots (got \(transitSlots.count))")
    check(c0.linesByLeg.flatMap { $0 }.contains("65"), "adapter c0: line 65 present")
    check(c0.linesByLeg.flatMap { $0 }.contains("400"), "adapter c0: line 400 present")
    check(c0.score == 5521.5, "adapter c0: score 5521.5 (got \(c0.score ?? -1))")

    // Each non-walk leg got its slot lines injected as alternateLines.
    let transitLegs = c0.representative.legs.filter { !$0.isWalk }
    check(transitLegs.allSatisfy { ($0.alternateLines ?? []).isEmpty == false }, "adapter c0: alternateLines injected on transit legs")

    // linesByLeg index aligns 1:1 with representative legs.
    check(c0.linesByLeg.count == c0.representative.legs.count, "adapter c0: per-leg arrays aligned to legs")
    check(c0.lineHeadsignByLeg.count == c0.representative.legs.count, "adapter c0: headsign map aligned")

    // PlanLeg now decodes trip_id + route_id (for live matching + /lines/path).
    let firstTransit = c0.representative.legs.first { !$0.isWalk }!
    check(firstTransit.tripId == "3035937_030626", "leg decode: trip_id (got \(firstTransit.tripId ?? "nil"))")
    check(firstTransit.routeId == "2524", "leg decode: route_id (got \(firstTransit.routeId ?? "nil"))")

    // Boarding-group accessors (trip-detail live arrivals).
    check(c0.boardingLegIndex != nil, "boarding: leg index present")
    check(c0.boardingStopId == "12906", "boarding: stop_id 12906 (got \(c0.boardingStopId ?? "nil"))")
    check(c0.boardingRouteIds == ["2524"], "boarding: route_ids [2524] (got \(c0.boardingRouteIds))")

    // Card identity: every card has a UNIQUE id. Regression for the duplicate-card
    // bug — two distinct bundle cards ("47→25" and "47→125") can be synthesized
    // from the SAME exemplar itinerary, so they share itinerarySignature; keying
    // SwiftUI's ForEach on the signature rendered one twice. id must be the unique
    // group_key. Here two cards share representative_idx 0 but differ in group_key.
    let dupJSON = """
    {"realtime":false,"pipeline":"v2","count":2,"cards":[
      {"group_key":"BUNDLE:SYN_a>b>2369","mode_pattern":"BUS-BUS","representative_idx":0,"score":100.0,"transit_slots":[{"mode":"BUS","lines":[{"route_short_name":"47","route_ids":["1"],"agency_id":"","route_type":3}],"truncated_count":0},{"mode":"BUS","lines":[{"route_short_name":"25","route_ids":["2"],"agency_id":"","route_type":3}],"truncated_count":0}],"variants":[]},
      {"group_key":"BUNDLE:SYN_a>b>2961","mode_pattern":"BUS-BUS","representative_idx":0,"score":110.0,"transit_slots":[{"mode":"BUS","lines":[{"route_short_name":"47","route_ids":["1"],"agency_id":"","route_type":3}],"truncated_count":0},{"mode":"BUS","lines":[{"route_short_name":"125","route_ids":["3"],"agency_id":"","route_type":3}],"truncated_count":0}],"variants":[]}
    ],"itineraries":[
      {"duration_seconds":600,"start_time":"2026-06-07T09:57:00+03:00","end_time":"2026-06-07T10:07:00+03:00","transfers":1,"legs":[{"mode":"BUS","duration_seconds":600,"start_time":"2026-06-07T09:57:00+03:00","end_time":"2026-06-07T10:07:00+03:00","route_short_name":"47","from":{"stop_id":"a","name":"A","lat":32.1,"lon":34.8},"to":{"stop_id":"b","name":"B","lat":32.0,"lon":34.8}}]}
    ]}
    """
    let dupResp = try JSONDecoder().decode(PlanV2Response.self, from: Data(dupJSON.utf8))
    let dupCards = dupResp.cards.map { TripPresentation.cardToTripCard($0, itineraries: dupResp.itineraries) }
    check(dupCards[0].id != dupCards[1].id, "id: same-signature cards get DISTINCT ids (no dup)")
    check(Set(cards.map(\.id)).count == cards.count, "id: all fixture card ids unique")

    // Sort: 'best' orders by ascending score; card[0] should be the min score.
    let best = TripPresentation.sortByMode(cards, .best)
    let minScore = cards.compactMap { $0.score }.min()!
    check(best.first?.score == minScore, "sort best: first = min score")
    let fastest = TripPresentation.sortByMode(cards, .fastest)
    check(fastest.first!.representative.durationSeconds <= fastest.last!.representative.durationSeconds, "sort fastest: ascending duration")

    // Labels: recommended exists, ≤ one label per card, all keys are real card ids.
    let labels = TripPresentation.computeLabels(best)
    check(labels.values.contains(.recommended), "labels: a RECOMMENDED exists")
    let ids = Set(best.map(\.id))
    check(labels.keys.allSatisfy { ids.contains($0) }, "labels: keys map to visible cards")
    check(labels[best.first!.id] == .recommended, "labels: best-sorted first card is RECOMMENDED")
} catch {
    check(false, "TripPresentation golden threw: \(error)")
}

// ── LinePath: decode + polyline fallback (golden, real /lines/path) ──
do {
    let fixture = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures/line_path.json")
    let data = try Data(contentsOf: fixture)
    let path = try JSONDecoder().decode(LinePath.self, from: data)
    check(path.routeId == "7", "linePath: route_id 7 (got \(path.routeId))")
    check(path.routeShortName == "3", "linePath: short_name 3 (got \(path.routeShortName ?? "nil"))")
    check(path.stops.count == 24, "linePath: 24 stops (got \(path.stops.count))")
    check(path.stops.first?.stopSequence == 1, "linePath: first stop seq 1")
    check(path.geometry?.isEmpty == false, "linePath: geometry present")
    let coords = path.pathCoordinates
    check(coords.count > 100, "linePath: decoded polyline (\(coords.count) pts)")
    // First decoded point is at the first stop (precision-5, ~1e-4 tolerance).
    if let first = coords.first, let s0 = path.stops.first {
        check(abs(first.lat - s0.stopLat) < 0.001 && abs(first.lon - s0.stopLon) < 0.001,
              "linePath: polyline starts at stop 1")
    } else {
        check(false, "linePath: missing coords/stops")
    }
    // Stops are Identifiable by sequence and ordered.
    check(path.stops.map(\.stopSequence) == Array(1...24), "linePath: stop sequence 1..24 ordered")
} catch {
    check(false, "LinePath golden threw: \(error)")
}

// ── LineVehiclesResponse: decode empty (off-SIRI shape) ──
do {
    let json = #"{"realtime":false,"route_id":"7","vehicles":[]}"#
    let resp = try JSONDecoder().decode(LineVehiclesResponse.self, from: Data(json.utf8))
    check(resp.realtime == false && resp.vehicles.isEmpty, "lineVehicles: empty decodes")
    let json2 = #"{"realtime":true,"route_id":"7","age_seconds":12,"vehicles":[{"vehicle_ref":"v1","lat":32.1,"lon":34.8,"bearing":90,"origin_departure":"12:30"}]}"#
    let resp2 = try JSONDecoder().decode(LineVehiclesResponse.self, from: Data(json2.utf8))
    check(resp2.vehicles.first?.vehicleRef == "v1" && resp2.vehicles.first?.bearing == 90,
          "lineVehicles: populated decodes")
} catch {
    check(false, "LineVehiclesResponse decode threw: \(error)")
}

print(failures == 0 ? "\nALL PASS" : "\n\(failures) FAILURE(S)")
if failures > 0 { exit(1) }
