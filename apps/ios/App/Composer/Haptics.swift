import UIKit
import DispatchKit

/// The haptics of Chat (spec 5.5, Task 26): a light impact at the tap on Send, the success notification at the end of a
/// reply, the error notification for a send or a turn that failed. One place plays them, so a test can see each one.
///
/// The system setting (Settings › Sounds & Haptics › System Haptics) is applied by UIKit: with it off, the generators
/// play nothing. The app has no setting of its own.
@MainActor final class Haptics {
    static let shared = Haptics()

    /// The haptics asked for, newest last (the last 50). Tests read it.
    private(set) var played: [Haptic] = []
    /// Tests: called for each haptic.
    var observer: ((Haptic) -> Void)?

    private lazy var impact = UIImpactFeedbackGenerator(style: .light)
    private lazy var notification = UINotificationFeedbackGenerator()

    func play(_ h: Haptic) {
        played.append(h)
        if played.count > 50 { played.removeFirst(played.count - 50) }
        observer?(h)
        switch h {
        case .send: impact.impactOccurred()
        case .turnEnded: notification.notificationOccurred(.success)
        case .error: notification.notificationOccurred(.error)
        }
    }

    /// The tap is near (a key in the composer): the engine gets ready, so the send's impact has no delay.
    func prepareForSend() { impact.prepare() }
}
