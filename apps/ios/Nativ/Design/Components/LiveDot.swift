import SwiftUI

/// Pulsing green dot for realtime (SIRI) data.
struct LiveDot: View {
    var size: CGFloat = 7
    @State private var pulse = false
    var body: some View {
        Circle()
            .fill(Theme.liveGreen)
            .frame(width: size, height: size)
            .opacity(pulse ? 1.0 : 0.35)
            .onAppear {
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
                    pulse = true
                }
            }
    }
}
