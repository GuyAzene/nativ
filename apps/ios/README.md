# Nativ for iOS

Native SwiftUI app (iOS 26, MapKit). It talks to the same API as before
(`https://api.nativ-app.com`): `POST /plan`, `/stops`, `/lines`. Place search
runs on the device (MapKit `MKLocalSearch`); the server has no geocoder.

- `NativCore/`: a Foundation-only Swift package with everything that is not
  UI: the API's JSON types, the API client, card scoring, labels, headsign
  parsing, operator colours, Jerusalem time. Builds and checks without Xcode.
- `Nativ/`: the SwiftUI app. The Xcode project is generated from `project.yml`.

Check NativCore (command line, no Xcode needed):

    cd apps/ios/NativCore && swift run NativCoreCheck    # prints ALL PASS

`Tests/` holds Swift Testing suites that run in Xcode; the command-line
toolchain has no test framework, so `NativCoreCheck` is the CLI check.

Build the app (needs Xcode 26):

    brew install xcodegen
    cd apps/ios && xcodegen generate && open Nativ.xcodeproj
