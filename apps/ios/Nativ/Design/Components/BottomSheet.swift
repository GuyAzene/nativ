import SwiftUI

/// Persistent bottom sheet over a full-screen map (Ruter pattern). Kept
/// deliberately simple for stability: the ONLY draggable area is the handle
/// strip at the top — the gesture never sits over the controls (which would eat
/// their first tap) or over the scroll view (which caused a resize/scroll
/// feedback loop and violent shaking). The body scrolls natively. Never
/// dismisses; the tab bar stays visible below.
enum SheetDetent: CaseIterable {
    case small, medium, large
    func height(in total: CGFloat) -> CGFloat {
        switch self {
        case .small: return 270
        case .medium: return total * 0.55
        case .large: return total * 0.94
        }
    }
}

struct BottomSheet<Header: View, Content: View>: View {
    @Binding var detent: SheetDetent
    /// When false the body is static (no inner scroll) — for short content.
    var scrolls: Bool = true
    @ViewBuilder var header: () -> Header
    @ViewBuilder var content: () -> Content

    @State private var drag: CGFloat = 0

    var body: some View {
        GeometryReader { geo in
            let total = geo.size.height
            let target = detent.height(in: total)
            let height = min(max(target - drag, 120), total)

            VStack(spacing: 0) {
                handle(target: target, total: total)
                header()
                if scrolls {
                    ScrollView { content() }
                        .scrollBounceBehavior(.basedOnSize)
                } else {
                    content().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                }
            }
            .frame(height: height, alignment: .top)
            .background(Theme.sheetBackground, in: .rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .clipShape(.rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .shadow(color: .black.opacity(0.3), radius: 10, y: -2)
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
        .ignoresSafeArea(edges: .bottom)
    }

    /// The grabber + a generous touch strip — the only place the sheet is
    /// dragged from.
    private func handle(target: CGFloat, total: CGFloat) -> some View {
        Capsule()
            .fill(Color.secondary.opacity(0.5))
            .frame(width: 40, height: 5)
            .frame(maxWidth: .infinity)
            .frame(height: 30)            // tall, easy-to-grab strip
            .padding(.top, 6)
            .contentShape(.rect)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { drag = $0.translation.height }
                    .onEnded { v in
                        let projected = target - v.translation.height
                        let next = SheetDetent.allCases.min {
                            abs($0.height(in: total) - projected) < abs($1.height(in: total) - projected)
                        } ?? .medium
                        withAnimation(.snappy(duration: 0.3, extraBounce: 0)) {
                            detent = next
                            drag = 0
                        }
                    }
            )
    }
}
