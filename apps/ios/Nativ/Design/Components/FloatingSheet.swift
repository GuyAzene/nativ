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
    @ViewBuilder var content: Content

    func makeUIViewController(context: Context) -> UIViewController {
        let host = PassthroughController()

        let fpc = FloatingPanelController(delegate: context.coordinator)
        context.coordinator.fpc = fpc
        fpc.layout = NativPanelLayout()
        fpc.isRemovalInteractionEnabled = false
        fpc.contentMode = .static

        // Don't let the panel's pan recognizer eat the first touch to controls
        // inside the sheet. Without this, a UIControl (e.g. the segmented
        // Picker) needed TWO taps on first interaction: the panel's pan gesture
        // cancelled the initial touch while it evaluated for a drag. These let
        // the touch reach the control on the first tap; dragging still works.
        fpc.panGestureRecognizer.cancelsTouchesInView = false
        fpc.panGestureRecognizer.delaysTouchesBegan = false

        let appearance = SurfaceAppearance()
        appearance.cornerRadius = 22
        appearance.backgroundColor = UIColor.secondarySystemBackground
        fpc.surfaceView.appearance = appearance
        fpc.surfaceView.grabberHandle.isHidden = false

        let hosting = UIHostingController(rootView: content)
        hosting.view.backgroundColor = .clear
        context.coordinator.hosting = hosting
        fpc.set(contentViewController: hosting)

        fpc.addPanel(toParent: host, animated: false)
        host.panelSurface = fpc.surfaceView
        context.coordinator.move(to: detent, animated: false)
        DispatchQueue.main.async { context.coordinator.trackScroll() }
        return host
    }

    func updateUIViewController(_ uiVC: UIViewController, context: Context) {
        context.coordinator.hosting?.rootView = content
        context.coordinator.move(to: detent, animated: true)
        context.coordinator.trackScroll()
    }

    func makeCoordinator() -> Coordinator { Coordinator($detent) }

    // @preconcurrency: conform a @MainActor type to FloatingPanel's legacy
    // (non-isolated) delegate protocol without the actor-crossing error.
    @MainActor
    final class Coordinator: NSObject, @preconcurrency FloatingPanelControllerDelegate {
        private let detent: Binding<SheetDetent>
        weak var fpc: FloatingPanelController?
        var hosting: UIHostingController<Content>?
        private var tracked = false

        init(_ detent: Binding<SheetDetent>) { self.detent = detent }

        func move(to d: SheetDetent, animated: Bool) {
            guard let fpc, fpc.state != d.fp else { return }
            fpc.move(to: d.fp, animated: animated)
        }

        func trackScroll() {
            guard !tracked, let fpc, let sv = hosting?.view.firstScrollView else { return }
            fpc.track(scrollView: sv)
            tracked = true
        }

        // Keep the SwiftUI binding in sync when the user drags the panel
        // (invoked on the main thread).
        func floatingPanelDidChangeState(_ fpc: FloatingPanelController) {
            let d = SheetDetent(fpc.state)
            if detent.wrappedValue != d { detent.wrappedValue = d }
        }
    }
}

/// Anchors: tip shows the header; half ~ 55%; full near the top.
private final class NativPanelLayout: FloatingPanelLayout {
    let position: FloatingPanelPosition = .bottom
    let initialState: FloatingPanelState = .half
    var anchors: [FloatingPanelState: FloatingPanelLayoutAnchoring] {
        [
            .full: FloatingPanelLayoutAnchor(absoluteInset: 8, edge: .top, referenceGuide: .safeArea),
            .half: FloatingPanelLayoutAnchor(fractionalInset: 0.5, edge: .bottom, referenceGuide: .safeArea),
            .tip: FloatingPanelLayoutAnchor(absoluteInset: 250, edge: .bottom, referenceGuide: .safeArea),
        ]
    }
    // No dimming/scrim over the map behind the panel.
    func backdropAlpha(for state: FloatingPanelState) -> CGFloat { 0 }
}

/// Host VC whose empty area passes touches through to the map behind.
private final class PassthroughController: UIViewController {
    weak var panelSurface: UIView?
    override func loadView() {
        let v = PassthroughView()
        v.backgroundColor = .clear
        v.surfaceProvider = { [weak self] in self?.panelSurface }
        view = v
    }
}

private final class PassthroughView: UIView {
    var surfaceProvider: (() -> UIView?)?
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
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
