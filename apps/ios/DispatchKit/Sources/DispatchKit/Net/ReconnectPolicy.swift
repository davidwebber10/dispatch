import Foundation

/// The reconnect rules of the web client (packages/web/src/api/events-socket.ts and lib/resumeSockets.ts).
/// After a close the socket waits 500 ms, then two times as long after each close, to 5 s at most.
/// An open sets the wait back to 500 ms. A connect that is not open after 8 s is dropped and tried
/// again at once. A ping that gets no frame in 4 s means the connection is dead.
public struct ReconnectPolicy: Sendable {
    public static let connectTimeout: Duration = .seconds(8)
    public static let firstDelay: Duration = .milliseconds(500)
    public static let maxDelay: Duration = .seconds(5)
    public static let aliveTimeout: Duration = .seconds(4)

    private var delay: Duration = ReconnectPolicy.firstDelay

    public init() {}

    /// The wait before the next connect; the wait after it is two times as long (5 s at most).
    public mutating func nextDelay() -> Duration {
        let d = delay
        delay = min(delay * 2, Self.maxDelay)
        return d
    }

    public mutating func opened() { delay = Self.firstDelay }
}
