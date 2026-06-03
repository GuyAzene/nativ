import SwiftUI

/// Persistent, draggable bottom sheet over a full-screen map (the Ruter
/// pattern). Splits into a PINNED header (grabber + greeting/controls) that is
/// the drag handle, and a SCROLLABLE body. Dragging anywhere on the header
/// moves the sheet between detents; when the body is scrolled to the top, a
/// downward drag lowers the sheet (reveals the map) instead of overscrolling.
/// Never dismisses; leaves the tab bar visible below.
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
    /// When false the body is static (no inner scroll) — for short content like
    /// the Find-journey hint, so it doesn't get its own bouncy scroll region.
    var scrolls: Bool = true
    @ViewBuilder var header: () -> Header
    @ViewBuilder var content: () -> Content

    @State private var drag: CGFloat = 0
    @State private var scrollY: CGFloat = 0

    var body: some View {
        GeometryReader { geo in
            let total = geo.size.height
            let target = detent.height(in: total)
            let height = min(max(target - drag, 120), total)

            VStack(spacing: 0) {
                // Pinned drag handle: grabber + caller's header. Dragging
                // anywhere here moves the whole sheet.
                VStack(spacing: 0) {
                    Capsule()
                        .fill(Color.secondary.opacity(0.5))
                        .frame(width: 38, height: 5)
                        .padding(.top, 8).padding(.bottom, 8)
                    header()
                }
                .frame(maxWidth: .infinity)
                .contentShape(.rect)
                .simultaneousGesture(sheetDrag(target: target, total: total))

                if scrolls {
                    // Scrollable body. simultaneousGesture lets normal scrolling
                    // work; we only steal the gesture to lower the sheet when the
                    // content is already at the top and the drag is downward.
                    ScrollView {
                        content()
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y } action: { _, y in scrollY = y }
                    .simultaneousGesture(atTopDragDown(target: target, total: total))
                } else {
                    // Static body: no inner scroll, and dragging it moves the
                    // sheet like the header does.
                    content()
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                        .contentShape(.rect)
                        .simultaneousGesture(sheetDrag(target: target, total: total))
                }
            }
            .frame(height: height, alignment: .top)
            .background(Theme.sheetBackground, in: .rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .clipShape(.rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .shadow(color: .black.opacity(0.35), radius: 12, y: -2)
            .frame(maxHeight: .infinity, alignment: .bottom)
            // No overshoot — a bouncy spring makes the content wobble after a
            // detent snap. snappy(extraBounce:0) settles cleanly.
            .animation(.snappy(duration: 0.32, extraBounce: 0), value: detent)
            .animation(.interactiveSpring(response: 0.22, dampingFraction: 1, blendDuration: 0), value: drag)
        }
        .ignoresSafeArea(edges: .bottom)
    }

    private func sheetDrag(target: CGFloat, total: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 8)
            .onChanged { drag = $0.translation.height }
            .onEnded { snap(translation: $0.translation.height, target: target, total: total) }
    }

    /// Active only when the body is at the top and the drag heads down — so it
    /// pulls the sheet down rather than fighting the scroll view.
    private func atTopDragDown(target: CGFloat, total: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 8)
            .onChanged { v in
                if scrollY <= 0.5 && v.translation.height > 0 { drag = v.translation.height }
            }
            .onEnded { v in
                if scrollY <= 0.5 && v.translation.height > 0 {
                    snap(translation: v.translation.height, target: target, total: total)
                } else {
                    drag = 0
                }
            }
    }

    private func snap(translation: CGFloat, target: CGFloat, total: CGFloat) {
        let projected = target - translation
        detent = SheetDetent.allCases.min {
            abs($0.height(in: total) - projected) < abs($1.height(in: total) - projected)
        } ?? .medium
        drag = 0
    }
}
