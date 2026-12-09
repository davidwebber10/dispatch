import UIKit

/// The values of screen 7 (`mockups/ios-chat/index.html`, `.vc`, `.orb`, `.ring`, `.vb`) that Theme.swift
/// does not have. Sizes are in Theme.Metric (orb, orbBox, orbRingInsets, voiceControl, voiceEndControl,
/// voiceControlGap, voiceBottom) and the text in Theme.Text (voiceState, voiceSub, voiceMeta).
enum VoiceTheme {
    /// `.vc` background: radial-gradient(120% 60% at 50% 38%, accent 16%, transparent 70%).
    static let glow = UIColor(hex: 0x6FB4C0, alpha: 0.16)
    static let glowCenterY: CGFloat = 0.38
    static let glowWidth: CGFloat = 1.2
    static let glowHeight: CGFloat = 0.6
    static let glowStop: CGFloat = 0.7

    /// `.orb`: radial-gradient(circle at 34% 28%, #d3f1f5 0%, #86c9d3 22%, #4f97a4 52%, #1d4a53 100%).
    static let orbStops: [(UIColor, CGFloat)] = [
        (UIColor(hex: 0xD3F1F5), 0), (UIColor(hex: 0x86C9D3), 0.22), (UIColor(hex: 0x4F97A4), 0.52), (UIColor(hex: 0x1D4A53), 1),
    ]
    static let orbLight = CGPoint(x: 0.34, y: 0.28)
    /// The orb's glow: box-shadow 0 0 90px accent 50%.
    static let orbGlow = UIColor(hex: 0x6FB4C0, alpha: 0.5)
    static let orbGlowRadius: CGFloat = 45
    /// The shade at its foot: inset 0 -18px 40px black 28%.
    static let orbShade = UIColor(white: 0, alpha: 0.28)

    /// `.ring.a`, `.ring.b`, `.ring.c`: accent at 22%, 11% and 5.5%.
    static let ringAlphas: [CGFloat] = [0.22, 0.11, 0.055]
    static let ringLine: CGFloat = 1

    /// `.vb`: white 7% with a hair2 ring; `.vb .i` 27; `.vb.end .i` 32.
    static let controlFill = UIColor(white: 1, alpha: 0.07)
    static let controlIcon: CGFloat = 27
    static let endIcon: CGFloat = 32
    /// `.vb.end`: box-shadow 0 12px 34px red 35%.
    static let endShadow = UIColor(hex: 0xF0616D, alpha: 0.35)
    static let endShadowRadius: CGFloat = 17
    static let endShadowY: CGFloat = 12
    /// The mute and speaker buttons when on: accent on accentSoft.

    /// `.orbw` margin-top 86, `.vst` margin-top 92, `.vsub` margin-top 10 and max-width 290, `.vmeta` margin-top 18.
    static let orbTop: CGFloat = 86
    static let stateTop: CGFloat = 92
    static let subTop: CGFloat = 10
    static let subMaxWidth: CGFloat = 290
    static let metaTop: CGFloat = 18
    static let metaTracking: CGFloat = 0.1
    /// `.vc .close`: margin 4 0 0 16.
    static let closeTop: CGFloat = 4
    static let closeLeading: CGFloat = 16

    /// The orb breathes: a scale of 1 ± this, and the rings move out by this share of their size.
    static let breathe: CGFloat = 0.035
    static let ringDrift: CGFloat = 0.04
}
