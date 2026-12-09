import Foundation

/// One watch of the built-in node's IPN bus (TailscaleKit's long poll; tests use a stand-in).
public protocol TailscaleBusWatcher: Sendable {
    /// Opens one watch. Its stream ends when the watch ends: an error, or the 60 s idle limit of the session that
    /// TailscaleKit uses (the node sends nothing while nothing changes). The end of a watch is not a node failure.
    func open() async throws -> AsyncStream<TailscaleNodeEvent>
    /// The node's state of now, read one time before a watch opens again (a change in the gap is not missed).
    /// Nil: unknown, or no state to report.
    func readState() async -> TailscaleNodeEvent?
}

/// The delays before the watch opens again: 0.5 s, then two times longer up to 5 s. A watch that gave an event
/// starts the delays again at 0.5 s.
public struct BusWatchBackoff: Sendable {
    public static let first: Duration = .milliseconds(500)
    public static let longest: Duration = .seconds(5)
    private var delay: Duration = BusWatchBackoff.first

    public init() {}

    public mutating func next(gotEvents: Bool) -> Duration {
        if gotEvents { delay = Self.first }
        let d = delay
        delay = min(delay * 2, Self.longest)
        return d
    }
}

/// The node's events for as long as the consumer reads them: the watch of the bus opens again each time that it
/// ends or fails to open, after `BusWatchBackoff`'s delay. Before each new watch the node's state is read one time.
/// The node's last known state stays with the consumer: a gap in the watch gives no event.
public func keepWatching(_ watcher: TailscaleBusWatcher,
                         sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }) -> AsyncStream<TailscaleNodeEvent> {
    let (stream, out) = AsyncStream.makeStream(of: TailscaleNodeEvent.self)
    let loop = Task {
        var backoff = BusWatchBackoff()
        var restart = false
        while !Task.isCancelled {
            if restart, let state = await watcher.readState() { out.yield(state) }
            var got = false
            if let watch = try? await watcher.open() {
                for await e in watch {
                    got = true
                    out.yield(e)
                }
            }
            if Task.isCancelled { break }
            restart = true
            await sleep(backoff.next(gotEvents: got))
        }
        out.finish()
    }
    out.onTermination = { _ in loop.cancel() }
    return stream
}
