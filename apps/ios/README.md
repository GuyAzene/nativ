# Nativ iOS (native Swift/SwiftUI)

Native iOS rewrite of the Expo app (`apps/mobile`, now archived). iOS 26 min,
Apple-forward design + Liquid Glass, MapKit, no auth for v1. Consumes the same
server API at `https://api.nativ-app.com` (PlanV2 contract unchanged). See the full
migration plan: `.claude/plans/pure-pondering-lemur.md`.

## Layout
- **`NativCore/`** — pure-Foundation Swift package (no SwiftUI/MapKit), shared
  logic: DTOs, networking, scoring, labels, headsign parsing, operator catalog,
  time math. Builds + verifies on the command line (no Xcode needed).
- **`Nativ/`** — the SwiftUI app target (built in Xcode), depends on `NativCore`.
  Generated from `project.yml` via xcodegen *(added in a later phase)*.

## Verify NativCore (command line, no Xcode)
```
cd apps/ios/NativCore
swift run NativCoreCheck     # assert harness — must print "ALL PASS"
```
The `Tests/` directory holds Swift Testing suites that run in Xcode (the CLI
toolchain lacks XCTest/Testing, hence the `NativCoreCheck` harness for CI/CLI).

## Build the app (Xcode, on a machine with full Xcode 26)
```
brew install xcodegen          # one-time
cd apps/ios && xcodegen generate
open Nativ.xcodeproj           # build/run on an iOS 26 simulator
```

## Status
- **Phase 0 (in progress):** NativCore — JerusalemTime, Plan/Stop/Geocode DTOs,
  ItineraryScoring, OperatorBrand catalog ✅ verified. Remaining: Headsign, Geo,
  Labels + `cardToTripCard` adapter, APIClient, then `project.yml` + app scaffold.
- Phases 1–5: Home, Search+Results, TripDetail+map, Map tab, Liquid Glass polish.
