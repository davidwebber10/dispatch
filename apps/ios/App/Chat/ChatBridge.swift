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
}
