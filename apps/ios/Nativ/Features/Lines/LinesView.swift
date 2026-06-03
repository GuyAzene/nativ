import SwiftUI

/// Placeholder for the future bus/rail line directory (matches the RN app's
/// "coming soon" tab).
struct LinesView: View {
    var body: some View {
        ContentUnavailableView(
            "Lines",
            systemImage: "point.3.connected.trianglepath.dotted",
            description: Text("Coming soon")
        )
    }
}

#Preview {
    LinesView()
}
