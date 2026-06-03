import SwiftUI

/// Persistent, draggable bottom sheet that sits over a full-screen map (the
/// Ruter pattern). Unlike `.sheet`, it never dismisses and leaves the tab bar
/// visible below. Snaps between three detents; the map stays interactive when
/// the sheet is low.
enum SheetDetent: CaseIterable {
    case small, medium, large
    func height(in total: CGFloat) -> CGFloat {
        switch self {
        case .small: return 270   // greeting + switch + a row, clearing the tab bar
        case .medium: return total * 0.55
        case .large: return total * 0.94
        }
    }
}

struct BottomSheet<Content: View>: View {
    @Binding var detent: SheetDetent
    @ViewBuilder var content: () -> Content
    @State private var drag: CGFloat = 0

    var body: some View {
        GeometryReader { geo in
            let total = geo.size.height
            let target = detent.height(in: total)
            let height = min(max(target - drag, 120), total)

            VStack(spacing: 0) {
                Capsule()
                    .fill(Color.secondary.opacity(0.5))
                    .frame(width: 38, height: 5)
                    .padding(.top, 8).padding(.bottom, 6)
                    .frame(maxWidth: .infinity)
                    .contentShape(.rect)
                    .gesture(dragGesture(currentHeight: target, total: total))

                content()
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            }
            .frame(height: height, alignment: .top)
            .background(Theme.sheetBackground, in: .rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .clipShape(.rect(topLeadingRadius: 22, topTrailingRadius: 22))
            .shadow(color: .black.opacity(0.35), radius: 12, y: -2)
            .frame(maxHeight: .infinity, alignment: .bottom)
            .animation(.spring(response: 0.35, dampingFraction: 0.85), value: detent)
            .animation(.interactiveSpring(response: 0.25), value: drag)
        }
        // Extend to the physical screen bottom so there's no map gap; the
        // floating Liquid Glass tab bar overlays the sheet's lower edge.
        .ignoresSafeArea(edges: .bottom)
    }

    private func dragGesture(currentHeight: CGFloat, total: CGFloat) -> some Gesture {
        DragGesture()
            .onChanged { drag = $0.translation.height }
            .onEnded { value in
                let projected = currentHeight - value.translation.height
                detent = SheetDetent.allCases.min {
                    abs($0.height(in: total) - projected) < abs($1.height(in: total) - projected)
                } ?? .medium
                drag = 0
            }
    }
}
