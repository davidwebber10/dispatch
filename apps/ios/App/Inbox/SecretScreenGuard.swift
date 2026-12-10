import SwiftUI
import UIKit

// Where a secret can leak past the screen itself: a recording or a mirror of the screen, the picture of the app
// switcher, and a keyboard of another company.

/// A recording or a mirror (AirPlay, a cable, QuickTime) of the screen.
enum SecretCapture {
    static let text = "Hidden while the screen is recorded or mirrored."

    /// The scene's capture state (`UITraitCollection.sceneCaptureState`; `UIScreen.isCaptured` is deprecated).
    static func isCaptured(_ traits: UITraitCollection) -> Bool {
        #if DEBUG
        // A scene can show the covered state (screenshots, UI tests): the simulator records nothing by itself.
        if ProcessInfo.processInfo.arguments.contains("-screen-captured") { return true }
        #endif
        return traits.sceneCaptureState == .active
    }
}

/// Reads the capture state of the scene that holds it, now and at each change. It draws nothing.
struct SecretCaptureReader: UIViewRepresentable {
    let onChange: @MainActor (Bool) -> Void

    func makeUIView(context: Context) -> Probe {
        let p = Probe()
        p.onChange = onChange
        return p
    }

    func updateUIView(_ p: Probe, context: Context) { p.onChange = onChange }

    final class Probe: UIView {
        var onChange: (@MainActor (Bool) -> Void)?
        private var last: Bool?

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            isAccessibilityElement = false
            registerForTraitChanges([UITraitSceneCaptureState.self]) { (p: Probe, _: UITraitCollection) in p.report() }
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { report() }
        }

        private func report() {
            let captured = SecretCapture.isCaptured(traitCollection)
            guard captured != last else { return }
            last = captured
            onChange?(captured)
        }
    }
}

/// Over a page or a sheet with a secret while the scene is not active (put up at `inactive`, which comes before the
/// app switcher takes its picture).
struct SecretPrivacyCover: View {
    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            IconView(.lock, size: Theme.Metric.stateTileIcon).foregroundStyle(Theme.Color.dim.swiftUI)
        }
        .accessibilityElement()
        .accessibilityLabel("Hidden")
        .accessibilityIdentifier("secret-cover")
    }
}

/// Keyboards of other companies (`UIApplication.ExtensionPointIdentifier.keyboard`). The app refuses them for the
/// whole app, not only while a secret is on screen: iOS asks the app delegate when it first needs a keyboard and
/// keeps the answer (the documentation gives no moment at which it asks again), so a choice by state could let the
/// first answer of the Chat composer decide for a secret field later. A secure field already gets the system
/// keyboard; the value field with its eye on and the Chat composer get it too. Dictation is not an extension and
/// stays.
enum SecretKeyboardRule {
    static func allows(_ point: UIApplication.ExtensionPointIdentifier) -> Bool { point != .keyboard }
}
