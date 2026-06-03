// swift-tools-version: 6.0
import PackageDescription

// NativCore — pure-Foundation logic shared by the Nativ iOS app (the SwiftUI
// app target lives in apps/ios/Nativ and depends on this package). Kept free of
// SwiftUI/MapKit/UIKit so it builds + unit-tests on macOS via the command-line
// toolchain (the highest-risk ports — DTO decoding, scoring, labels, the
// card->trip adapter, operator contrast, time math — are verified here).
let package = Package(
    name: "NativCore",
    platforms: [.iOS("26.0"), .macOS("14.0")],
    products: [
        .library(name: "NativCore", targets: ["NativCore"]),
        // CLI verification harness — runnable with the command-line toolchain
        // (no XCTest/Testing needed): `swift run NativCoreCheck`. The Swift
        // Testing suites under Tests/ run in Xcode where the framework exists.
        .executable(name: "NativCoreCheck", targets: ["NativCoreCheck"]),
    ],
    targets: [
        .target(name: "NativCore"),
        .executableTarget(name: "NativCoreCheck", dependencies: ["NativCore"]),
        .testTarget(name: "NativCoreTests", dependencies: ["NativCore"]),
    ]
)
