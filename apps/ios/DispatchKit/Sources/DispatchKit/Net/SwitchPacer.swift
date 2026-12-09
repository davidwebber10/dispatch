import Foundation

/// The pace of the switches between the first and the fallback address: at least 5 s between two switches, then
/// two times longer each time, up to 60 s. An answer of the Mac starts the pace again.
public struct SwitchPacer: Sendable {
    public static let shortest: Duration = .seconds(5)
    public static let longest: Duration = .seconds(60)
    private var last: Duration?
    private var gap: Duration = SwitchPacer.shortest

    public init() {}

    /// True (and the switch counts) when a switch may start at `now` (a monotonic time).
    public mutating func mayStart(at now: Duration) -> Bool {
        if let last {
            guard now - last >= gap else { return false }
            gap = min(gap * 2, Self.longest)
        }
        last = now
        return true
    }

    /// The Mac answered: the next switch may start at once.
    public mutating func reset() {
        last = nil
        gap = Self.shortest
    }
}

/// The URL errors of a phone with no network (no path, mobile data off, roaming off): another address does not
/// help, so the app waits for the path to come back.
public func meansNoNetwork(_ code: URLError.Code) -> Bool {
    [.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff].contains(code)
}
