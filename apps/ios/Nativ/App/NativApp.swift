import SwiftUI

@main
struct NativApp: App {
    @State private var location = LocationService()

    var body: some Scene {
        WindowGroup {
            RootTabView()
                .environment(location)
        }
    }
}
