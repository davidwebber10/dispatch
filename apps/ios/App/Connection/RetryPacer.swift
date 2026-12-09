import Foundation
import Observation

/// "Try again" (security check 3, T7a): one attempt at a time, and at least `spacing` between the starts of two
/// attempts. A press while an attempt runs (or waits) does nothing; a press inside the spacing waits for its end and
/// then sends one attempt. The daemon allows 10 proofs a minute from one address: presses in a row do not use them up.
/// The button is off while `running` (its label keeps its normal look).
@MainActor @Observable final class RetryPacer {
    static let spacing: Duration = .seconds(6)
    /// An attempt runs or waits for the spacing.
    private(set) var running = false
    @ObservationIgnored private let spacing: Duration
    @ObservationIgnored private var lastStart: ContinuousClock.Instant?

    init(spacing: Duration = RetryPacer.spacing) { self.spacing = spacing }

    func press(_ attempt: @escaping @MainActor () async -> Void) async {
        guard !running else { return }
        running = true
        defer { running = false }
        if let lastStart {
            let left = spacing - (ContinuousClock.now - lastStart)
            if left > .zero { try? await Task.sleep(for: left) }
        }
        lastStart = .now
        await attempt()
    }
}
