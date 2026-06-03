import SwiftUI
import NativCore

/// Operator-colored line badge. Ruter-style rounded square (not a pill), bold
/// number, mode/line-colored fill + contrast text. Color from the operator
/// catalog (grey fallback); cable car (route_type 5) forced grey.
struct LineBadge: View {
    let routeShortName: String
    var agencyId: String?
    var routeType: Int?
    var size: CGFloat = 24

    private var forceGrey: Bool { routeType == 5 }
    private var bg: Color { forceGrey ? BrandColors.fallbackBg : BrandColors.background(agencyId: agencyId) }
    private var fg: Color { forceGrey ? BrandColors.fallbackText : BrandColors.text(agencyId: agencyId) }

    var body: some View {
        Text(routeShortName)
            .font(.system(size: size * 0.5, weight: .bold))
            .foregroundStyle(fg)
            .lineLimit(1)
            .frame(minWidth: size * 1.4, minHeight: size)
            .padding(.horizontal, 6)
            .background(bg, in: .rect(cornerRadius: size * 0.3))
    }
}

#Preview {
    HStack {
        LineBadge(routeShortName: "25", agencyId: "5", routeType: 3)
        LineBadge(routeShortName: "347", agencyId: "14", routeType: 3)
        LineBadge(routeShortName: "R", agencyId: "2", routeType: 2)
        LineBadge(routeShortName: "99", agencyId: nil, routeType: 3)
    }.padding()
}
