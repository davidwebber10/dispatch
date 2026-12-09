import SwiftUI
import DispatchKit

/// The orb of screen 7 (176) with its three rings (`.orbw`, `.ring.a/.b/.c`). One `Canvas` in a
/// `TimelineView(.animation)`: each frame draws, and nothing is laid out again. With Reduce Motion nothing grows or
/// drifts: the orb stays still and the rings only fade in and out, in place.
struct OrbView: View {
    let state: VoiceState?
    @Environment(\.accessibilityReduceMotion) private var systemReduce
    private var reduceMotion: Bool { systemReduce || Motion.reduce }

    /// The space the rings need: the box (236) plus twice the outer ring's inset (70).
    static var side: CGFloat { Theme.Metric.orbBox - 2 * (Theme.Metric.orbRingInsets.min() ?? 0) }

    var body: some View {
        let still = reduceMotion
        TimelineView(.animation(minimumInterval: still ? 1.0 / 15 : nil, paused: false)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            Canvas(rendersAsynchronously: false) { gc, size in draw(&gc, size: size, t: t, still: still) }
        }
        .frame(width: Self.side, height: Self.side)
        .accessibilityHidden(true)
    }

    /// How much the orb moves: more while the voice speaks or hears the owner.
    private var energy: CGFloat {
        switch state {
        case .speaking?: 1
        case .hearing?: 0.7
        case .thinking?: 0.45
        case .listening?, .confirming?: 0.3
        default: 0.15
        }
    }

    private func draw(_ gc: inout GraphicsContext, size: CGSize, t: TimeInterval, still: Bool) {
        let c = CGPoint(x: size.width / 2, y: size.height / 2)
        let accent = Theme.Color.accent
        let speed = state == .speaking ? 3.2 : 1.4
        let wave = CGFloat(sin(t * speed))

        // The rings, from the outside in. Each drifts out a little, one after the other.
        for (i, inset) in Theme.Metric.orbRingInsets.enumerated().reversed() {
            let phase = CGFloat(sin(t * speed - Double(i) * 0.7))
            // Reduce Motion: no drift, and the fade is a little deeper so the state still shows.
            let r = (Theme.Metric.orbBox / 2 - inset) * (still ? 1 : 1 + VoiceTheme.ringDrift * energy * phase)
            let alpha = VoiceTheme.ringAlphas[i] * (1 + (still ? 0.6 : 0.4) * energy * phase)
            gc.stroke(Path(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)),
                      with: .color(accent.withAlphaComponent(alpha).swiftUI), lineWidth: VoiceTheme.ringLine)
        }

        let r = Theme.Metric.orb / 2 * (still ? 1 : 1 + VoiceTheme.breathe * energy * wave)
        let rect = CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)
        // The glow (box-shadow 0 0 90px accent 50%): a radial fade around the orb.
        // A blur falls off like a bell, not a line: half at the edge, then fast.
        let glowR = r + 2 * VoiceTheme.orbGlowRadius
        let edge = r / glowR, g = VoiceTheme.orbGlow
        gc.fill(Path(ellipseIn: CGRect(x: c.x - glowR, y: c.y - glowR, width: 2 * glowR, height: 2 * glowR)),
                with: .radialGradient(Gradient(stops: [
                    .init(color: g.withAlphaComponent(g.cgColor.alpha * 0.5).swiftUI, location: edge * 0.9),
                    .init(color: g.withAlphaComponent(g.cgColor.alpha * 0.22).swiftUI, location: edge + (1 - edge) * 0.25),
                    .init(color: g.withAlphaComponent(g.cgColor.alpha * 0.07).swiftUI, location: edge + (1 - edge) * 0.55),
                    .init(color: g.withAlphaComponent(0).swiftUI, location: 1),
                ]), center: c, startRadius: 0, endRadius: glowR))
        // The orb: a light at 34% 28%, out to the far edge.
        let light = CGPoint(x: rect.minX + rect.width * VoiceTheme.orbLight.x, y: rect.minY + rect.height * VoiceTheme.orbLight.y)
        let far = hypot(rect.maxX - light.x, rect.maxY - light.y)
        let stops = VoiceTheme.orbStops.map { Gradient.Stop(color: $0.0.swiftUI, location: $0.1) }
        gc.fill(Path(ellipseIn: rect), with: .radialGradient(Gradient(stops: stops), center: light, startRadius: 0, endRadius: far))
        // The shade at its foot (inset 0 -18px 40px black 28%).
        gc.fill(Path(ellipseIn: rect), with: .linearGradient(Gradient(stops: [
            .init(color: .clear, location: 0.55), .init(color: VoiceTheme.orbShade.swiftUI, location: 1),
        ]), startPoint: CGPoint(x: c.x, y: rect.minY), endPoint: CGPoint(x: c.x, y: rect.maxY)))
    }
}
