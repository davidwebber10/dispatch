import UIKit

/// The transcript under the composer (Task 26). The composer stays a SwiftUI layer over the transcript (it holds its
/// menus and sheets); its height and the keyboard reach the transcript as `ComposerInsetKey` gives them
/// (`ChatBridge.composerInset`), and the transcript's bottom inset follows:
/// - the keyboard opens or closes: the inset moves in the keyboard's own spring, and a list at its bottom moves with it,
///   so the last row stays above the composer with no jump; a list that the owner moved up does not move;
/// - the composer grows by a line: a list at its bottom stays at its bottom;
/// - a drag down on the list dismisses the keyboard with the finger (`keyboardDismissMode = .interactive`). The
///   keyboard layout guide gives the keyboard's top at each frame of the drag; the composer follows it
///   (`ChatBridge.interactiveKeyboard`), and the inset follows with no animation.
extension TranscriptController {
    /// The spring of the keyboard (the composer layer uses the same one: `ComposerLayer.keyboardSpring`).
    static func keyboardSpring() -> UISpringTimingParameters {
        UISpringTimingParameters(mass: 3, stiffness: 1000, damping: 500, initialVelocity: .zero)
    }

    func setUpComposerInset() {
        let probe = KeyboardProbe()
        probe.isUserInteractionEnabled = false
        probe.isHidden = true
        probe.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(probe)
        view.keyboardLayoutGuide.usesBottomSafeArea = false      // no keyboard: its top is the bottom of the screen (height 0)
        NSLayoutConstraint.activate([
            probe.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            probe.widthAnchor.constraint(equalToConstant: 1),
            probe.topAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            probe.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        probe.onMove = { [weak self] in self?.keyboardMoved() }
        keyboardProbe = probe
        model.chatBridge.onComposerInset = { [weak self] in self?.applyComposerInset($0) }
        if model.chatBridge.composerInset > 0 { applyComposerInset(model.chatBridge.composerInset, animated: false) }
    }

    /// The bottom inset for a composer that covers `inset` points at the bottom of the screen: the rows end
    /// `transcriptBottom` over it. With no composer (tests), `transcriptBottom` over the safe area, as before.
    func bottomInset(forComposer inset: CGFloat) -> CGFloat {
        guard inset > 0 else { return Theme.Metric.transcriptBottom }
        let below = view.window.map { $0.bounds.maxY - view.convert(view.bounds, to: $0).maxY } ?? 0
        return max(0, inset - below - view.safeAreaInsets.bottom) + Theme.Metric.transcriptBottom
    }

    /// A new composer inset. A drag (the keyboard follows the finger) takes it at once; else it moves in the keyboard's
    /// spring. A list at its bottom stays at its bottom; a list that the owner moved keeps its rows where they are.
    func applyComposerInset(_ inset: CGFloat, animated: Bool? = nil) {
        guard isViewLoaded, let cv = collectionView else { return }
        // Inside an apply the inset waits for its end (review D10d: the inset change and a render are serial).
        if applying { pendingInset = inset; return }
        let next = bottomInset(forComposer: inset)
        guard next != bottomInset else { return }
        let dragging = fingerIsDown || model.chatBridge.interactiveKeyboard != nil
        let change = { [weak self] in
            guard let self else { return }
            self.bottomInset = next                       // updateInsets keeps a list at its bottom at its bottom
            let maxY = max(-cv.adjustedContentInset.top, cv.contentSize.height + cv.adjustedContentInset.bottom - cv.bounds.height)
            if cv.contentOffset.y > maxY, !dragging { cv.contentOffset.y = maxY }
            cv.layoutIfNeeded()
        }
        guard animated ?? (!dragging && view.window != nil) else { change(); return }
        let animator = UIViewPropertyAnimator(duration: 0.5, timingParameters: Self.keyboardSpring())
        animator.addAnimations(change)
        insetAnimator = animator
        animator.startAnimation()
    }

    /// The inset's move in the keyboard's spring ends now (at its end values): a render does not apply its rows while
    /// the list's insets animate (review D10d).
    func finishInsetMove() {
        guard let a = insetAnimator else { return }
        insetAnimator = nil
        guard a.state == .active else { return }
        a.stopAnimation(false)
        a.finishAnimation(at: .end)
    }

    /// The keyboard layout guide moved. Only a drag of the list moves the keyboard frame by frame (the open and the
    /// close come with their notifications, which the composer animates): then the composer follows the finger.
    func keyboardMoved() {
        guard let cv = collectionView, let probe = keyboardProbe, let window = view.window else { return }
        let top = probe.convert(probe.bounds, to: window).minY
        let height = max(0, window.bounds.maxY - top)
        let bridge = model.chatBridge
        if cv.isDragging || cv.isTracking {
            if bridge.interactiveKeyboard != height {
                bridge.interactiveKeyboard = height
                interactiveKeyboardMoves += 1
                #if DEBUG
                cv.accessibilityValue = "keyboard-follow \(interactiveKeyboardMoves)"     // a UI test reads it
                #endif
            }
        } else if bridge.interactiveKeyboard != nil {
            bridge.interactiveKeyboard = nil
        }
    }
}

/// A view from the keyboard layout guide's top to the bottom of the transcript: each change of its frame is a move of the keyboard.
final class KeyboardProbe: UIView {
    var onMove: (() -> Void)?
    private var last: CGRect = .null

    override func layoutSubviews() {
        super.layoutSubviews()
        if frame != last { last = frame; onMove?() }
    }

    override var frame: CGRect {
        didSet { if frame != last { last = frame; onMove?() } }
    }
}

extension TranscriptController {
    /// The finger left the list: the keyboard's notifications move the composer from here.
    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if model.chatBridge.interactiveKeyboard != nil { model.chatBridge.interactiveKeyboard = nil }
        if !decelerate { listRested() }         // the window limit (TranscriptController.swift)
    }
}
