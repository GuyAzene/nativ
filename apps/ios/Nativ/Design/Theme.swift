import SwiftUI
import NativCore

/// Apple-forward theme: system semantic colors (auto light/dark), brand only as
/// a restrained accent. Operator colors come from NativCore's catalog.
enum Theme {
    /// Neutral, UNBRANDED accent (system blue), per the Ruter-inspired dark
    /// direction. No orange for now ("Moovit is too orange"). This is the one
    /// knob to flip when we do a real branding pass later — see
    /// design-references/DESIGN_NOTES.md. Used for active selection, links,
    /// primary affordances. Operator/line colors are separate (functional).
    static let accent = Color.blue

    static let liveGreen = Color.green
    static let lateOrange = Color.orange

    /// Sheet / elevated-surface fill in the dark theme.
    static let sheetBackground = Color(.secondarySystemBackground)
    /// App background behind the map and content.
    static let appBackground = Color(.systemBackground)
}

extension Color {
    /// Build a SwiftUI Color from a "#RRGGBB" hex (the OperatorBrand catalog form).
    init?(hex: String) {
        let s = hex.replacingOccurrences(of: "#", with: "")
        guard s.count == 6, let v = Int(s, radix: 16) else { return nil }
        self = Color(
            red: Double((v >> 16) & 0xFF) / 255.0,
            green: Double((v >> 8) & 0xFF) / 255.0,
            blue: Double(v & 0xFF) / 255.0
        )
    }
}

/// Resolve an operator's brand to SwiftUI colors, with the grey fallback.
enum BrandColors {
    static let fallbackBg = Color(red: 0.42, green: 0.45, blue: 0.50)   // #6B7280
    static let fallbackText = Color.white

    static func background(agencyId: String?) -> Color {
        guard let b = Operators.brand(agencyId), let c = Color(hex: b.color) else { return fallbackBg }
        return c
    }
    static func text(agencyId: String?) -> Color {
        guard let b = Operators.brand(agencyId), let c = Color(hex: b.textColor) else { return fallbackText }
        return c
    }
}
