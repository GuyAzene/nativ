import SwiftUI

/// Persistent bottom sheet over a full-screen map (Ruter pattern), built to feel
/// native while keeping the tab bar visible.
///
/// Key to smoothness: the sheet is laid out ONCE at the tallest detent and
/// MOVED with `.offset` during a drag — never resized per frame (resizing
/// re-lays-out the whole list/cards every frame, which is the jank). Snapping
/// uses the gesture's predicted end (momentum), so a flick expands/collapses.
/// The only draggable area is the handle strip, so the gesture never eats a
/// control's tap or fights the scroll view.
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
            let largeH = SheetDetent.large.height(in: total)
            let smallH = SheetDetent.small.height(in: total)
            let restOffset = largeH - detent.height(in: total)
            let offsetY = min(max(restOffset + drag, 0), largeH - smallH)
            // Lets long lists scroll their last row into the visible window at
            // any detent (the rest of the fixed-height sheet sits below screen).
            let bottomInset = (largeH - smallH) + 28

            VStack(spacing: 0) {
                handle(total: total, largeH: largeH)
                header()
                if scrolls {
                    ScrollView { content().padding(.bottom, bottomInset) }
                        .scrollBounceBehavior(.basedOnSize)
                } else {
                    content().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                }
            }
            .frame(height: largeH, alignment: .top)            // fixed layout
            .background(Theme.sheetBackground, in: .rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .clipShape(.rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .shadow(color: .black.opacity(0.3), radius: 10, y: -2)
            .frame(maxHeight: .infinity, alignment: .bottom)
            .offset(y: offsetY)                                // move, don't resize
        }
        .ignoresSafeArea(edges: .bottom)
    }

    private func handle(total: CGFloat, largeH: CGFloat) -> some View {
        Capsule()
            .fill(Color.secondary.opacity(0.5))
            .frame(width: 40, height: 5)
            .frame(maxWidth: .infinity)
            .frame(height: 30)
            .padding(.top, 6)
            .contentShape(.rect)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { drag = $0.translation.height }
                    .onEnded { v in
                        // Momentum: snap to the detent nearest the projected end.
                        let projectedHeight = detent.height(in: total) - v.predictedEndTranslation.height
                        let next = SheetDetent.allCases.min {
                            abs($0.height(in: total) - projectedHeight) < abs($1.height(in: total) - projectedHeight)
                        } ?? .medium
                        withAnimation(.snappy(duration: 0.32, extraBounce: 0)) {
                            detent = next
                            drag = 0
                        }
                    }
            )
    }
}
