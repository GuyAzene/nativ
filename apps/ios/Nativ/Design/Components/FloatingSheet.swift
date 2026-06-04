import SwiftUI
import UIKit
import FloatingPanel

/// Three resting positions, mapped onto FloatingPanel states.
enum SheetDetent {
    case small, medium, large
    var fp: FloatingPanelState {
        switch self {
        case .small: return .tip
        case .medium: return .half
        case .large: return .full
        }
    }
    init(_ s: FloatingPanelState) {
        switch s {
        case .tip: self = .small
        case .full: self = .large
        default: self = .medium
        }
    }
}

/// A FloatingPanel hosted in SwiftUI: UIKit-grade drag-from-anywhere, scroll
/// handoff and momentum flick, floating over the map and ABOVE the tab bar.
/// Empty areas pass touches through to the map behind.
struct FloatingSheet<Content: View>: UIViewControllerRepresentable {
    @Binding var detent: SheetDetent
    /// A control pinned just above the sheet's top edge. Auto Layout moves it in
    /// the SAME pass as the sheet (zero lag, unlike a SwiftUI state round-trip),
    /// and it fades out as the sheet reaches the full position. Optional.
    var edgeAccessory: AnyView? = nil
    /// Reports the sheet's top-edge Y (window coords) for non-interactive followers
    /// like the map's logo inset, where a small lag is fine. Optional.
    var topY: Binding<CGFloat>? = nil
    @ViewBuilder var content: Content

    func makeUIViewController(context: Context) -> UIViewController {
        let host = PassthroughController()

        let fpc = FloatingPanelController(delegate: context.coordinator)
        context.coordinator.fpc = fpc
        fpc.layout = NativPanelLayout()
        fpc.isRemovalInteractionEnabled = false
        fpc.contentMode = .static
        // Rubber-band the BOTTOM edge only: pulling below the tip resists with a
        // damped give (the "stiff rubbery" feel) instead of a dead wall. The top
        // stays firm so the sheet feels anchored at full; the inner ScrollView's
        // own bounce provides the give there (From/To can push up while the sheet
        // edge holds). The didMove clamp caps how far the rubber can stretch.
        fpc.behavior = NativPanelBehavior()

        // delaysTouchesBegan = false: deliver the touch to controls immediately so
        // a clean tap (e.g. the segmented Picker) registers without waiting on the
        // pan to fail. cancelsTouchesInView = true: once the pan DOES start a drag,
        // cancel the touch in whatever row was under the finger, so swiping the
        // sheet while resting on a Departures row doesn't also open that row.
        fpc.panGestureRecognizer.cancelsTouchesInView = true
        fpc.panGestureRecognizer.delaysTouchesBegan = false

        let appearance = SurfaceAppearance()
        appearance.cornerRadius = 22
        // Clear surface — the SwiftUI content paints a translucent material so
        // the map shows faintly behind the sheet (the "clear look"), and the
        // glass toggle has real content to refract.
        appearance.backgroundColor = .clear
        fpc.surfaceView.appearance = appearance
        fpc.surfaceView.clipsToBounds = true
        fpc.surfaceView.grabberHandle.isHidden = false

        let hosting = UIHostingController(rootView: content)
        hosting.view.backgroundColor = .clear
        context.coordinator.hosting = hosting
        fpc.set(contentViewController: hosting)

        fpc.addPanel(toParent: host, animated: false)
        host.panelSurface = fpc.surfaceView
        context.coordinator.move(to: detent, animated: false)

        // Pin the edge accessory's bottom to the surface's TOP. FloatingPanel moves
        // the surface via Auto Layout, so the accessory rides the moving edge in the
        // same layout pass — it never lags or overlaps the sheet mid-drag.
        if let edgeAccessory {
            let acc = UIHostingController(rootView: edgeAccessory)
            acc.view.backgroundColor = .clear
            acc.view.translatesAutoresizingMaskIntoConstraints = false
            host.addChild(acc)
            host.view.addSubview(acc.view)
            acc.didMove(toParent: host)
            NSLayoutConstraint.activate([
                acc.view.trailingAnchor.constraint(equalTo: fpc.surfaceView.trailingAnchor, constant: -16),
                acc.view.bottomAnchor.constraint(equalTo: fpc.surfaceView.topAnchor, constant: -12),
            ])
            context.coordinator.accessory = acc
            host.accessory = acc.view
        }

        DispatchQueue.main.async {
            context.coordinator.trackScroll()
            context.coordinator.updateAccessory()
        }
        return host
    }

    func updateUIViewController(_ uiVC: UIViewController, context: Context) {
        context.coordinator.hosting?.rootView = content
        if let edgeAccessory { context.coordinator.accessory?.rootView = edgeAccessory }
        context.coordinator.move(to: detent, animated: true)
        context.coordinator.trackScroll()
    }

    func makeCoordinator() -> Coordinator { Coordinator($detent, topY: topY) }

    // @preconcurrency: conform a @MainActor type to FloatingPanel's legacy
    // (non-isolated) delegate protocol without the actor-crossing error.
    @MainActor
    final class Coordinator: NSObject, @preconcurrency FloatingPanelControllerDelegate {
        private let detent: Binding<SheetDetent>
        private let topY: Binding<CGFloat>?
        weak var fpc: FloatingPanelController?
        var hosting: UIHostingController<Content>?
        var accessory: UIHostingController<AnyView>?
        private var tracked = false

        init(_ detent: Binding<SheetDetent>, topY: Binding<CGFloat>?) {
            self.detent = detent
            self.topY = topY
        }

        /// Auto Layout handles the accessory's POSITION (pinned to the surface top).
        /// Here we only drive its fade (gone as the sheet rises to full) and publish
        /// the live top-edge Y for non-interactive followers (the map logo inset).
        func updateAccessory() {
            guard let surface = fpc?.surfaceView, surface.window != nil else { return }
            let top = surface.convert(CGPoint.zero, to: nil).y
            topY?.wrappedValue = top
            guard let acc = accessory?.view else { return }
            let fadeEnd: CGFloat = 150     // near the top: map essentially hidden
            let fadeStart: CGFloat = 280   // map clearly visible above the sheet
            let a = max(0, min(1, (top - fadeEnd) / (fadeStart - fadeEnd)))
            acc.alpha = a
            acc.isUserInteractionEnabled = a > 0.05
        }

        func move(to d: SheetDetent, animated: Bool) {
            guard let fpc, fpc.state != d.fp else { return }
            fpc.move(to: d.fp, animated: animated)
        }

        func trackScroll() {
            guard !tracked, let fpc, let sv = hosting?.view.firstScrollView else { return }
            fpc.track(scrollView: sv)
            tracked = true
        }

        // Live drag: clamp the surface so a grabber drag can't run away (FloatingPanel
        // only hard-clamps when scrolling content). The TOP is firm (no overshoot — the
        // sheet holds at full); the BOTTOM allows a capped rubbery overshoot so pulling
        // below the tip gives a damped stretch instead of a dead stop. Then fade the
        // accessory.
        private let bottomOvershoot: CGFloat = 90
        func floatingPanelDidMove(_ fpc: FloatingPanelController) {
            let minY = fpc.surfaceLocation(for: .full).y                  // top: firm
            let maxY = fpc.surfaceLocation(for: .tip).y + bottomOvershoot  // bottom: rubbery
            let y = fpc.surfaceLocation.y
            let clamped = min(max(y, minY), maxY)
            if clamped != y {
                fpc.surfaceLocation = CGPoint(x: fpc.surfaceLocation.x, y: clamped)
            }
            updateAccessory()
        }

        // A strong flick should travel the whole way (tip↔full) in one motion,
        // skipping the middle; only a gentle drag settles on the nearest anchor
        // (the middle). Override the target on a fast swipe; leave the default
        // (nearest-anchor) for slow ones.
        func floatingPanelWillEndDragging(
            _ fpc: FloatingPanelController,
            withVelocity velocity: CGPoint,
            targetState: UnsafeMutablePointer<FloatingPanelState>
        ) {
            let strongFlick: CGFloat = 1400   // pts/sec
            if velocity.y < -strongFlick {
                targetState.pointee = .full    // fast upward flick → all the way up
            } else if velocity.y > strongFlick {
                targetState.pointee = .tip      // fast downward flick → all the way down
            }
        }

        // Snap settle: keep the SwiftUI detent binding in sync and animate the
        // accessory's fade to its final value.
        func floatingPanelDidChangeState(_ fpc: FloatingPanelController) {
            let d = SheetDetent(fpc.state)
            if detent.wrappedValue != d { detent.wrappedValue = d }
            UIView.animate(withDuration: 0.2) { self.updateAccessory() }
        }
    }
}

/// Damped rubber-band on the BOTTOM edge only (pull-below-tip resists with give);
/// the top stays firm. The didMove clamp caps the stretch so it can't run away.
private final class NativPanelBehavior: FloatingPanelDefaultBehavior {
    override func allowsRubberBanding(for edge: UIRectEdge) -> Bool { edge == .bottom }
}

/// Anchors: tip shows the header; half ~ 58%; full near the top. Tip sits lower
/// than before so there's a clear travel gap between the tip and half stops.
private final class NativPanelLayout: FloatingPanelLayout {
    let position: FloatingPanelPosition = .bottom
    let initialState: FloatingPanelState = .half
    var anchors: [FloatingPanelState: FloatingPanelLayoutAnchoring] {
        [
            .full: FloatingPanelLayoutAnchor(absoluteInset: 8, edge: .top, referenceGuide: .safeArea),
            .half: FloatingPanelLayoutAnchor(fractionalInset: 0.55, edge: .bottom, referenceGuide: .safeArea),
            .tip: FloatingPanelLayoutAnchor(absoluteInset: 168, edge: .bottom, referenceGuide: .safeArea),
        ]
    }
    // No dimming/scrim over the map behind the panel.
    func backdropAlpha(for state: FloatingPanelState) -> CGFloat { 0 }
}

/// Host VC whose empty area passes touches through to the map behind.
private final class PassthroughController: UIViewController {
    weak var panelSurface: UIView?
    weak var accessory: UIView?
    override func loadView() {
        let v = PassthroughView()
        v.backgroundColor = .clear
        v.surfaceProvider = { [weak self] in self?.panelSurface }
        v.accessoryProvider = { [weak self] in self?.accessory }
        view = v
    }
}

private final class PassthroughView: UIView {
    var surfaceProvider: (() -> UIView?)?
    var accessoryProvider: (() -> UIView?)?
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        // The edge accessory floats ABOVE the surface (outside its bounds), so the
        // surface-only test below would reject it. Check it first when visible.
        if let acc = accessoryProvider?(), acc.alpha > 0.01, !acc.isHidden {
            let p = convert(point, to: acc)
            if acc.point(inside: p, with: event) {
                return acc.hitTest(p, with: event) ?? super.hitTest(point, with: event)
            }
        }
        guard let surface = surfaceProvider?() else { return nil }
        // Only intercept touches that land within the panel surface; everything
        // else falls through to the SwiftUI map behind.
        let p = convert(point, to: surface)
        return surface.point(inside: p, with: event) ? super.hitTest(point, with: event) : nil
    }
}

extension UIView {
    /// First UIScrollView descendant (SwiftUI ScrollView's backing) for tracking.
    var firstScrollView: UIScrollView? {
        if let s = self as? UIScrollView { return s }
        for sub in subviews { if let s = sub.firstScrollView { return s } }
        return nil
    }
}
