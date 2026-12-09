import Foundation

/// The haptics of Chat (spec 5.5): a send, the end of a turn, an error.
public enum Haptic: Sendable, Equatable { case send, turnEnded, error }

/// The haptic of a change of the turn: running to idle is the end of a reply; any other status to failed is an
/// error. Else nil (a turn that starts, a Stop that interrupts it, a status this version does not know).
public func haptic(from old: TurnStatus, to new: TurnStatus) -> Haptic? {
    guard old != new else { return nil }
    switch (old, new) {
    case (.running, .idle): return .turnEnded
    case (_, .failed): return .error
    default: return nil
    }
}
