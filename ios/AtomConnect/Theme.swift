import SwiftUI
import UIKit

/// The color scheme chosen on the web page (client/public/theme.js), so the native chrome matches it: status bar, the area
/// behind the page, the error screen and the server settings. Teal until the page has reported.
struct Theme: Codable, Equatable {
    struct Colors: Codable, Equatable { var bg, surface, fg, mute, accent, accentFg, danger: String }
    var mode: String // system | light | dark
    var light: Colors
    var dark: Colors

    static let teal = Theme(
        mode: "system",
        light: Colors(bg: "#f6f7f9", surface: "#ffffff", fg: "#111827", mute: "#646e7d", accent: "#0d9488", accentFg: "#ffffff", danger: "#b91c1c"),
        dark: Colors(bg: "#0b0d11", surface: "#13161c", fg: "#e6e9ee", mute: "#949dab", accent: "#2dd4bf", accentFg: "#042f2e", danger: "#f87171"))

    private static let key = "theme"
    static var saved: Theme {
        guard let data = UserDefaults.standard.data(forKey: key), let t = try? JSONDecoder().decode(Theme.self, from: data) else { return teal }
        return t
    }
    func save() { if let data = try? JSONEncoder().encode(self) { UserDefaults.standard.set(data, forKey: Theme.key) } }

    /// The page's report, or nil unless it is a complete set of #rrggbb colors.
    static func from(_ body: Any?) -> Theme? {
        guard let body = body, JSONSerialization.isValidJSONObject(body), let data = try? JSONSerialization.data(withJSONObject: body),
              let t = try? JSONDecoder().decode(Theme.self, from: data) else { return nil }
        let all = [t.light, t.dark].flatMap { [$0.bg, $0.surface, $0.fg, $0.mute, $0.accent, $0.accentFg, $0.danger] }
        return all.allSatisfy { $0.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil } ? t : nil
    }

    var style: UIUserInterfaceStyle { mode == "dark" ? .dark : mode == "light" ? .light : .unspecified }

    /// A color that follows the light/dark setting in effect.
    func ui(_ pick: KeyPath<Colors, String>) -> UIColor {
        let l = UIColor(hex: light[keyPath: pick]), d = UIColor(hex: dark[keyPath: pick])
        return UIColor { $0.userInterfaceStyle == .dark ? d : l }
    }
    func color(_ pick: KeyPath<Colors, String>) -> Color { Color(ui(pick)) }

    /// Light or dark for every window, so the status bar and sheets follow the mode picked on the page.
    func applyStyle() {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows { window.overrideUserInterfaceStyle = style }
        }
    }
}

private extension UIColor {
    convenience init(hex: String) {
        let v = UInt32(hex.dropFirst(), radix: 16) ?? 0
        self.init(red: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
    }
}

/// Scheme background for a Form (the system's grouped gray before iOS 16).
struct ThemedForm: ViewModifier {
    let theme: Theme
    func body(content: Content) -> some View {
        if #available(iOS 16.0, *) { content.scrollContentBackground(.hidden).background(theme.color(\.bg).ignoresSafeArea()) }
        else { content }
    }
}
