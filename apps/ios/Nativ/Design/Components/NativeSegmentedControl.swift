import SwiftUI
import UIKit

/// A native `UISegmentedControl` bridged into SwiftUI.
///
/// Why not SwiftUI's `Picker(.segmented)`? On iOS 26, when the SwiftUI segmented
/// Picker is layered over an interactive SwiftUI `Map` in the same window, its
/// FIRST tap after a cold launch is swallowed (you have to tap twice). We traced
/// the touch path with a logging `UISegmentedControl` subclass: the wrapped UIKit
/// control receives `hitTest` → `touchesBegan` (owned only by the system gesture
/// gate, no Map recognizer) → `valueChanged` on the very first tap, every time.
/// So the bug lives in SwiftUI's Picker→UISegmentedControl bridge, and going
/// straight to UIKit dodges it while keeping the identical native (Liquid Glass)
/// appearance. See docs: two-tap-picker-research.md.
struct NativeSegmentedControl<Selection: Hashable>: UIViewRepresentable {
    struct Segment { let title: String; let value: Selection }
    let segments: [Segment]
    @Binding var selection: Selection

    func makeCoordinator() -> Coordinator { Coordinator(selection: $selection, segments: segments) }

    func makeUIView(context: Context) -> UISegmentedControl {
        let control = UISegmentedControl(items: segments.map(\.title))
        control.selectedSegmentIndex = segments.firstIndex { $0.value == selection } ?? 0
        control.setContentHuggingPriority(.defaultLow, for: .horizontal)   // fill width
        // No custom styling → keep the native iOS 26 Liquid Glass appearance.
        control.addTarget(context.coordinator, action: #selector(Coordinator.didChange(_:)), for: .valueChanged)
        return control
    }

    func updateUIView(_ control: UISegmentedControl, context: Context) {
        context.coordinator.segments = segments
        let want = segments.firstIndex { $0.value == selection } ?? UISegmentedControl.noSegment
        if control.selectedSegmentIndex != want { control.selectedSegmentIndex = want }
    }

    final class Coordinator: NSObject {
        @Binding var selection: Selection
        var segments: [Segment]
        init(selection: Binding<Selection>, segments: [Segment]) {
            self._selection = selection
            self.segments = segments
        }
        @objc func didChange(_ sender: UISegmentedControl) {
            let i = sender.selectedSegmentIndex
            guard i >= 0, i < segments.count else { return }
            selection = segments[i].value
        }
    }
}
