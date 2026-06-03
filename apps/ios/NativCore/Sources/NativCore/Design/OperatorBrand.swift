import Foundation

/// Operator brand catalog, ported 1:1 from `lib/design/operators.ts`. Maps GTFS
/// `agency_id` → brand color (+ WCAG-AA auto-picked text color). `color`/`textColor`
/// are hex strings; the SwiftUI layer turns them into `Color`. Unknown/unmapped
/// agencies return nil → caller renders the grey fallback.
public struct OperatorBrand: Sendable, Hashable {
    public let agencyId: String
    public let nameHe: String
    public let nameEn: String
    public let color: String       // hex "#RRGGBB"
    public let textColor: String   // "#FFFFFF" or "#0A0A0A"
    public let secondary: String?
    public let parentBrand: String?
    public let confidence: String  // "high" | "medium" | "low"
}

public enum Operators {
    // ── WCAG relative-luminance text-color picker (ported verbatim) ──
    private static func hexToRgb(_ hex: String) -> (r: Double, g: Double, b: Double) {
        let m = hex.replacingOccurrences(of: "#", with: "")
        func byte(_ lo: Int, _ hi: Int) -> Double {
            let start = m.index(m.startIndex, offsetBy: lo)
            let end = m.index(m.startIndex, offsetBy: hi)
            return Double(Int(m[start..<end], radix: 16) ?? 0)
        }
        return (byte(0, 2), byte(2, 4), byte(4, 6))
    }
    private static func relativeLuminance(_ c: (r: Double, g: Double, b: Double)) -> Double {
        func channel(_ v: Double) -> Double {
            let cn = v / 255.0
            return cn <= 0.03928 ? cn / 12.92 : pow((cn + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b)
    }
    /// #FFFFFF or #0A0A0A — whichever gives higher WCAG contrast on `bgHex`.
    public static func contrastTextColor(_ bgHex: String) -> String {
        let l = relativeLuminance(hexToRgb(bgHex))
        let whiteContrast = (1 + 0.05) / (l + 0.05)
        let blackContrast = (l + 0.05) / (0 + 0.05)
        return whiteContrast >= blackContrast ? "#FFFFFF" : "#0A0A0A"
    }

    private static func b(_ id: String, _ he: String, _ en: String, _ color: String,
                          secondary: String? = nil, parent: String? = nil,
                          _ confidence: String) -> OperatorBrand {
        let c = color.uppercased()
        return OperatorBrand(agencyId: id, nameHe: he, nameEn: en, color: c,
                             textColor: contrastTextColor(c),
                             secondary: secondary?.uppercased(), parentBrand: parent,
                             confidence: confidence)
    }

    public static let all: [String: OperatorBrand] = {
        let list: [OperatorBrand] = [
            b("2", "רכבת ישראל", "Israel Railways", "#21236A", secondary: "#E2231A", "high"),
            b("3", "אגד", "Egged", "#008C3F", "high"),
            b("4", "אלקטרה אפיקים תחבורה", "Electra Afikim Transport", "#9ACA3C", secondary: "#0081C5", parent: "25", "high"),
            b("5", "דן", "Dan", "#003478", "high"),
            b("6", "ש.א.מ", "UNBS Nazareth", "#E30613", "medium"),
            b("7", "נסיעות ותיירות", "NTT Buses", "#1B75BB", "medium"),
            b("8", "גי.בי.טורס", "GB Tours", "#003F87", "medium"),
            b("14", "נתיב אקספרס", "Nateev Express", "#F7941D", "high"),
            b("15", "מטרופולין", "Metropoline", "#F7941D", "high"),
            b("16", "סופרבוס", "Superbus", "#1A4A8C", "high"),
            b("18", "קווים", "Kavim", "#00A0DF", "high"),
            b("20", "כרמלית", "Carmelit", "#F7B500", "high"),
            b("21", "כפיר", "Cfir / Jerusalem Light Rail", "#E30613", "high"),
            b("22", "תבל", "Tevel / TLV Red Line", "#E30613", "high"),
            b("23", "גלים", "Galim", "#00A6E2", "low"),
            b("25", "אלקטרה אפיקים", "Electra Afikim", "#9ACA3C", secondary: "#0081C5", "high"),
            b("31", "דן בדרום", "Dan Badarom", "#003478", parent: "5", "high"),
            b("32", "דן באר שבע", "Dan Beer Sheva", "#003478", parent: "5", "high"),
            b("33", "כבל אקספרס", "Cable Express", "#F7941D", parent: "14", "medium"),
            b("34", "תנופה", "Tnufa", "#00A6E2", "medium"),
            b("35", "בית שמש אקספרס", "Beit Shemesh Express", "#F7941D", parent: "14", "high"),
            b("37", "אקסטרה", "Extra", "#8E2C8B", "medium"),
            b("38", "אקסטרה ירושלים", "Extra Jerusalem", "#8E2C8B", parent: "37", "medium"),
            b("39", "דן נתיבים בעמ", "Dan Netivim", "#003478", parent: "5", "medium"),
            b("40", "יונייטד טורס", "United Tours", "#003F87", "medium"),
            b("91", "מוניות מטרו קו", "Metro-Kav Taxis", "#ED1C24", "medium"),
            b("135", "דרך אגד עוטף ירושלים", "Egged Otef Yerushalayim", "#008C3F", parent: "3", "high"),
        ]
        return Dictionary(uniqueKeysWithValues: list.map { ($0.agencyId, $0) })
    }()

    /// Brand by GTFS agency_id; nil for missing/unmapped (caller → grey fallback).
    public static func brand(_ agencyId: String?) -> OperatorBrand? {
        guard let id = agencyId else { return nil }
        return all[id]
    }
}
