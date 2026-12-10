import SwiftUI
import UIKit

/// Reduce Motion, read at each use (the owner can change it while the app runs). With it on, nothing slides,
/// turns or springs: a sheet, a layer or a menu cross-fades in place, a spinner and the voice orb's rings fade
/// in place of a turn, and the Marquee line does not move by itself (a drag still moves it).
@MainActor enum Motion {
    /// The system setting, or the DEBUG launch argument `-reduceMotion 1` (a UI test cannot set the system's).
    static var reduce: Bool {
        #if DEBUG
        if let forced = forcedForTests { return forced }
        if let i = ProcessInfo.processInfo.arguments.firstIndex(of: "-reduceMotion"), i + 1 < ProcessInfo.processInfo.arguments.count {
            return ProcessInfo.processInfo.arguments[i + 1] == "1"
        }
        #endif
        return UIAccessibility.isReduceMotionEnabled
    }

    #if DEBUG
    /// A unit test sets Reduce Motion here (and back to nil).
    static var forcedForTests: Bool?
    #endif

    /// The cross-fade that takes the place of a move or a spring.
    static let fade = Animation.easeInOut(duration: 0.2)

    /// `a`, or the cross-fade with Reduce Motion. (The plan's signature returned nil there; a sheet then appeared at
    /// once. The task asks for a cross-fade, which needs an animation.)
    static func animation(_ a: Animation) -> Animation { reduce ? fade : a }

    /// `t`, or a cross-fade with Reduce Motion.
    static func transition(_ t: AnyTransition) -> AnyTransition { reduce ? .opacity : t }

    /// The time of a UIKit animation that is a move (0: none) with Reduce Motion.
    static func duration(_ d: TimeInterval) -> TimeInterval { reduce ? 0 : d }
}
