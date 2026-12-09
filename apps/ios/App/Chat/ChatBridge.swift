import UIKit
import Observation

/// What the composer and the transcript tell each other through the app model (they are in two layers of ChatScreen).
@MainActor @Observable final class ChatBridge {
    // MARK: Send
    /// The composer put a send in the Outbox: the transcript draws it now (not at the next run of the loop) and goes to
    /// the bottom. The transcript sets it.
    @ObservationIgnored var onSend: (() -> Void)?
    /// The time of the last tap on Send (`CACurrentMediaTime`), for the send budget (spec 8: one frame).
    @ObservationIgnored private(set) var submitAt: CFTimeInterval?

    func submitted() { submitAt = CACurrentMediaTime() }
    func sent() { onSend?() }

    // MARK: Composer inset
    /// The part of the screen at the bottom that the composer covers (its height, its gap and the keyboard), as
    /// `ComposerInsetKey` gives it. The transcript sets `onComposerInset` and keeps its last row above it.
    @ObservationIgnored private(set) var composerInset: CGFloat = 0
    @ObservationIgnored var onComposerInset: ((CGFloat) -> Void)?

    func setComposerInset(_ value: CGFloat) {
        guard value != composerInset else { return }
        composerInset = value
        onComposerInset?(value)
    }

    /// The keyboard's height while a finger drags it down (an interactive dismissal from the transcript), each frame;
    /// nil when no drag moves it. The composer follows it with no animation of its own.
    var interactiveKeyboard: CGFloat?
}
