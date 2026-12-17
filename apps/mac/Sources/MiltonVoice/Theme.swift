import AppKit
import SwiftUI

/// Milton's Carbon Copy palette (packages/theme/base.css), light and dark, for SwiftUI.
enum Theme {
    private static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return NSColor(hex: isDark ? dark : light)
        })
    }

    /// --ground: warm paper behind everything.
    static let ground = dynamic(0xEEEAE1, 0x1E1D1A)
    /// --surface: the sheet a card or pane sits on.
    static let surface = dynamic(0xFAF7EF, 0x292722)
    /// --ink: body text.
    static let ink = dynamic(0x242424, 0xF5EFDF)
    /// --muted: secondary text.
    static let muted = dynamic(0x625F58, 0xC0B7A4)
    /// --hairline: rules and borders.
    static let hairline = dynamic(0xBCB5A8, 0x66604F)
    /// --stamp-red: the recording light and destructive emphasis.
    static let stampRed = dynamic(0xA33A2A, 0xE88A7A)
    /// --sheet-bar: the band behind a section title.
    static let sheetBar = dynamic(0xE3D1A8, 0x3E382C)

    /// Timers, ids and metadata are monospaced, as the site sets them in JetBrains Mono.
    static func mono(_ size: CGFloat = 12, weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }
}

extension NSColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }
}

/// `HH:MM:SS` for elapsed time and transcript lines.
func clock(_ seconds: Double) -> String {
    let s = max(0, Int(seconds))
    return String(format: "%02d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60)
}

/// What an action came to, beside the control the person used (`ActionResult`): a failure
/// in stamp red, a note muted, nothing when it simply worked.
struct ActionNote: View {
    let result: ActionResult?

    var body: some View {
        if let result, let message = result.message {
            Text(message).font(.caption).foregroundStyle(result.failed ? Theme.stampRed : Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
