import CatCafeKit
import SwiftUI
import UIKit

/// House tokens from cat-cafe `DESIGN.md` and the F124 north-star mock:
/// warm paper, quiet chrome, the input brightest, one terracotta accent.
enum Palette {
    static let canvas = Color(hex: 0xFFFBF6)      // paper: input, cards
    static let surface1 = Color(hex: 0xFCF7F0)    // work surface: conversation, home
    static let surface2 = Color(hex: 0xF7F2EA)    // chrome strips
    static let surface3 = Color(hex: 0xEFE9E3)    // owner bubble, selected
    static let cocoa = Color(hex: 0xEFE2D4)       // the owner's bubble in the lead presentation
    static let hairline = Color(hex: 0xE5DFD5)
    static let hairlineStrong = Color(hex: 0xD8D1C6)
    static let ink = Color(hex: 0x141413)
    static let body = Color(hex: 0x3D3D3A)
    static let muted = Color(hex: 0x5F5D57)
    static let faint = Color(hex: 0x8A867E)       // times and quiet actions on home
    /// The amber dot: a cat is waiting for the owner (home rows, the sky).
    static let waitingDot = Color(hex: 0xC08A2A)
    static let waitingLabel = Color(hex: 0x9A6B12)
    /// Warm amber tint for the shelved ("上回说过、后来搁下的") card on home (v6).
    static let amberSoft = Color(hex: 0xF6EBD6)
    static let amberBorder = Color(hex: 0xEAD9B8)
    static let primary = Color(hex: 0xB05F45)
    static let primaryActive = Color(hex: 0x8F4730)
    static let primarySoft = Color(hex: 0xF3E3DA)
    static let info = Color(hex: 0x4D7FA3)
    static let infoText = Color(hex: 0x3F647F)
    static let infoSoft = Color(hex: 0x4D7FA3, opacity: 0.10)
    static let success = Color(hex: 0x3F8552)
    static let successText = Color(hex: 0x346942)
    static let warning = Color(hex: 0xA8721C)
    static let warningText = Color(hex: 0x835A1A)
    static let warningSoft = Color(hex: 0xA8721C, opacity: 0.10)
    static let warningBorder = Color(hex: 0xA8721C, opacity: 0.24)
    static let critical = Color(hex: 0xC64545)
    static let criticalText = Color(hex: 0x9A3938)
    static let criticalSoft = Color(hex: 0xC64545, opacity: 0.09)

    /// Each cat's ring colour, from the mock; unknown cats get the strong hairline.
    static func catColor(_ catId: String?) -> Color {
        switch catId {
        case "opus55", "opus": Color(hex: 0x5B21B6)
        case "gemini-neon": Color(hex: 0x0EA5E9)
        case "gemini-carbon": Color(hex: 0x1E40AF)
        case "gemini-argon": Color(hex: 0x2563EB)
        case let id? where id.hasPrefix("codex") && id.hasSuffix("sol"): Color(hex: 0x3F7D4E)
        case "fable-5": Color(hex: 0xC2410C)
        default: hairlineStrong
        }
    }

    /// The cat colour pulled 30% toward ink, readable as 13pt text on surface-2.
    static func catNameColor(_ catId: String?) -> Color {
        let base = UIColor(catColor(catId))
        let ink = UIColor(Palette.ink)
        var (r1, g1, b1, a1): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        var (r2, g2, b2, a2): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        base.getRed(&r1, green: &g1, blue: &b1, alpha: &a1)
        ink.getRed(&r2, green: &g2, blue: &b2, alpha: &a2)
        let f: CGFloat = 0.3
        return Color(red: r1 + (r2 - r1) * f, green: g1 + (g2 - g1) * f, blue: b1 + (b2 - b1) * f)
    }

    static func statusColor(_ kind: StatusKind) -> Color {
        switch kind {
        case .thinking, .working, .replying: infoText
        case .replied: successText
        case .error: criticalText
        default: muted
        }
    }

    static func statusDot(_ kind: StatusKind) -> Color {
        switch kind {
        case .thinking, .working, .replying: info
        case .replied: success
        case .error: critical
        default: muted.opacity(0.6)
        }
    }
}

extension Color {
    init(hex: UInt32, opacity: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: opacity
        )
    }
}

enum Fonts {
    /// The brand mark only (DESIGN.md: serif for display titles, weight 400).
    static let brand = Font.system(size: 30, weight: .regular, design: .serif)
    static let message = Font.system(size: 16)
    static let rowTitle = Font.system(size: 15, weight: .medium)
    static let rowSub = Font.system(size: 13)
    static let section = Font.system(size: 13, weight: .semibold)
    static let meta = Font.system(size: 12)
}

enum TimeText {
    private static let clock: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "HH:mm"
        return f
    }()

    private static let dayClock: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "M月d日 HH:mm"
        return f
    }()

    static func short(_ ms: EpochMs) -> String {
        let date = Date(epochMs: ms)
        return Calendar.current.isDateInToday(date) ? clock.string(from: date) : dayClock.string(from: date)
    }

    /// "1 分", "2 小时", "3 天": how long a run has been going.
    static func elapsed(fromMs start: EpochMs, nowMs: EpochMs) -> String {
        let seconds = max(0, (nowMs - start) / 1000)
        if seconds < 60 { return "刚开始" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes) 分" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours) 小时" }
        return "\(hours / 24) 天"
    }
}

/// The two sky palettes, the same as the desktop's (F124 final design, `gal_core.js` THEMES):
/// 「纸上星图」 for light, 「夜猫咖的夜」 for dark. Components are 0–1 RGB.
struct SkyTheme {
    typealias RGB = (r: Double, g: Double, b: Double)
    let dust: RGB, dustA: Double
    let amber: RGB, ring: RGB, hot: RGB
    let moon: RGB, moonA: Double
    let glow: RGB, glowA: Double
    let label: RGB, kid: RGB
    let placeholder: Color
    let grid: RGB, gridA: Double
    let outerA: Double
    let halo: RGB
    /// Radial background: centre, middle stop, edge.
    let background: (Color, Color, Color)
    let middleStop: Double
    let night: Bool

    func color(_ c: RGB, _ a: Double = 1) -> Color { Color(.sRGB, red: c.r, green: c.g, blue: c.b, opacity: a) }

    private static func rgb(_ r: Double, _ g: Double, _ b: Double) -> RGB { (r / 255, g / 255, b / 255) }

    static let paper = SkyTheme(
        dust: rgb(110, 90, 70), dustA: 0.10, amber: rgb(168, 114, 28), ring: rgb(120, 100, 80), hot: rgb(77, 127, 163),
        moon: rgb(95, 85, 75), moonA: 0.55, glow: rgb(176, 95, 69), glowA: 0.10, label: rgb(52, 46, 40), kid: rgb(61, 61, 58),
        placeholder: Color(hex: 0xE5DFD5), grid: rgb(120, 100, 80), gridA: 0.10, outerA: 0.78, halo: rgb(247, 242, 234),
        background: (Color(hex: 0xFFFBF6), Color(hex: 0xF7F2EA), Color(hex: 0xEDE4D6)), middleStop: 0.58, night: false)

    static let night = SkyTheme(
        dust: rgb(252, 219, 153), dustA: 0.07, amber: rgb(255, 190, 90), ring: rgb(252, 219, 153), hot: rgb(140, 170, 230),
        moon: rgb(243, 236, 226), moonA: 0.38, glow: rgb(252, 219, 153), glowA: 0.20, label: rgb(246, 238, 224), kid: rgb(236, 226, 212),
        placeholder: Color(hex: 0x3A3560), grid: rgb(252, 219, 153), gridA: 0.06, outerA: 0.55, halo: rgb(31, 29, 60),
        background: (Color(hex: 0x2C2946), Color(hex: 0x1F1D3C), Color(hex: 0x151634)), middleStop: 0.52, night: true)

    /// The phone's own setting, not the app's: the app draws its lists light, the sky follows the
    /// system. SwiftUI's forced light style overrides the scene's traits, not its screen's.
    @MainActor static func current() -> SkyTheme {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        return scene?.screen.traitCollection.userInterfaceStyle == .dark ? .night : .paper
    }
}

extension TimeText {
    /// The language the app shows (English or Chinese), for dates written into its own words.
    private static let appLocale = Locale(identifier: Bundle.main.preferredLocalizations.first ?? "zh-Hans")

    private static let weekday: DateFormatter = {
        let f = DateFormatter()
        f.locale = appLocale
        f.setLocalizedDateFormatFromTemplate("EEE")
        return f
    }()

    private static let monthDay: DateFormatter = {
        let f = DateFormatter()
        f.locale = appLocale
        f.setLocalizedDateFormatFromTemplate("MMMd")
        return f
    }()

    /// How long ago, counted, for judging how fresh something is (when a cat @-ed the owner, the last
    /// message since): "刚刚", "12 分钟前", "3 小时前", "9 天前".
    static func agoPhrase(_ ms: EpochMs, nowMs: EpochMs) -> String {
        let seconds = max(0, (nowMs - ms) / 1000)
        if seconds < 60 { return String(localized: "刚刚") }
        if seconds < 3600 { return String(localized: "\(seconds / 60) 分钟前") }
        if seconds < 86_400 { return String(localized: "\(seconds / 3600) 小时前") }
        return String(localized: "\(seconds / 86_400) 天前")
    }

    /// How long ago, for home rows and cards: "刚刚", "12 分钟", "3 小时", "昨天", "周四", "11月28日"
    /// (in English "now", "12 min", "3 h", "Yesterday", "Thu", "Nov 28").
    static func ago(_ ms: EpochMs, nowMs: EpochMs) -> String {
        let seconds = max(0, (nowMs - ms) / 1000)
        if seconds < 60 { return String(localized: "刚刚") }
        if seconds < 3600 { return String(localized: "\(seconds / 60) 分钟") }
        let date = Date(epochMs: ms)
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return String(localized: "\(seconds / 3600) 小时") }
        if calendar.isDateInYesterday(date) { return String(localized: "昨天") }
        if seconds < 6 * 86_400 { return weekday.string(from: date) }
        return monthDay.string(from: date)
    }
}
