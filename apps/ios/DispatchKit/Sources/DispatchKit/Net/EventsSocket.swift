import Foundation
import Synchronization

/// One open WebSocket. `receive` gives the next frame (a text frame as its UTF-8 bytes) and throws when the
/// connection ends. `cancel` ends it; a `receive` that waits then throws.
public protocol SocketConnection: Sendable {
    func send(text: String) async throws
    func receive() async throws -> Data
    func cancel()
}

/// Opens a connection. Returns when the connection is open; throws when it fails. It must stop when its task is cancelled.
public protocol SocketConnector: Sendable {
    func connect(_ request: URLRequest) async throws -> SocketConnection
}

public enum LinkState: Sendable, Equatable { case connecting, open, closed }

/// One item of the socket's ordered stream: a change of the link, or a frame.
public enum SocketSignal: Sendable, Equatable { case link(LinkState), event(ServerEvent) }

extension DaemonClient {
    /// The upgrade request of `WS /api/events`: the app's headers (the cookie, the User-Agent, no Origin) on the ws:// or
    /// wss:// URL. Like each request, it waits for the gate: on plain http no upgrade goes before a proof (it throws).
    public func eventsRequest() async throws -> URLRequest {
        var r = try await request("GET", "/api/events")
        r.url = address.eventsURL
        return r
    }
}

/// The events socket (`WS /api/events`) with the web client's reconnect rules (`ReconnectPolicy`).
/// `signals` gives each change of the link and each frame but the pong, in one stream, in the order in which they
/// happened: the app reads this one. A `.closed` that is followed by an `.open` means frames were lost: the app then
/// resyncs (deltas are not replayed). `events` and `states` give the same items in two streams (their order against
/// each other is not sure); each keeps only its newest `unreadLimit` items when nobody reads it.
public actor EventsSocket {
    public nonisolated let signals: AsyncStream<SocketSignal>
    public nonisolated let events: AsyncStream<ServerEvent>
    public nonisolated let states: AsyncStream<LinkState>
    public static let unreadLimit = 1024
    private let signalsOut: AsyncStream<SocketSignal>.Continuation
    private let eventsOut: AsyncStream<ServerEvent>.Continuation
    private let statesOut: AsyncStream<LinkState>.Continuation

    /// The upgrade request; a throw (the address did not prove that it is the Mac) counts as a failed connect.
    private let makeRequest: @Sendable () async throws -> URLRequest
    private let connector: SocketConnector
    private let sleep: @Sendable (Duration) async -> Void
    /// A connect that failed or timed out, or an open connection that ended: a transport error of the client (the app
    /// drops the client's proof, security A1). Not called for a request that the gate refused, nor for `stop`/`reconnect`.
    private let transportFailed: @Sendable () async -> Void

    private var policy = ReconnectPolicy()
    private var running = false
    /// Bumped by each start, reconnect and stop: a loop of an older generation does nothing more.
    private var generation = 0
    private var loop: Task<Void, Never>?
    private var connection: SocketConnection?
    private var state: LinkState = .closed
    /// The checks that wait for the pong (`checkAlive`).
    private var aliveWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]
    private var aliveTimers: [UUID: Task<Void, Never>] = [:]
    /// False while the app is not active (security check 4, F1): no connect until `.active` (each connect on plain http
    /// costs a proof). An open connection stays open.
    private var active: Bool
    private var activeWaiters: [CheckedContinuation<Void, Never>] = []

    public init(request: @escaping @Sendable () async throws -> URLRequest, connector: SocketConnector,
                sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) },
                active: Bool = true, transportFailed: @escaping @Sendable () async -> Void = {}) {
        self.makeRequest = request
        self.active = active
        self.connector = connector
        self.sleep = sleep
        self.transportFailed = transportFailed
        (signals, signalsOut) = AsyncStream.makeStream(of: SocketSignal.self, bufferingPolicy: .unbounded)
        (events, eventsOut) = AsyncStream.makeStream(of: ServerEvent.self, bufferingPolicy: .bufferingNewest(Self.unreadLimit))
        (states, statesOut) = AsyncStream.makeStream(of: LinkState.self, bufferingPolicy: .bufferingNewest(Self.unreadLimit))
    }

    deinit {
        loop?.cancel()
        connection?.cancel()
        signalsOut.finish()
        eventsOut.finish()
        statesOut.finish()
    }

    public func start() {
        guard !running else { return }
        running = true
        policy = ReconnectPolicy()
        begin()
    }

    /// Ends the socket. It reports nothing more and does not connect again until `start`.
    public func stop() {
        running = false
        generation += 1
        loop?.cancel(); loop = nil
        connection?.cancel(); connection = nil
        state = .closed
        finishAliveWaiters(false)
        releaseActiveWaiters()
    }

    /// The app's state: not active, the next connect waits for `setActive(true)`.
    public func setActive(_ value: Bool) {
        active = value
        if value { releaseActiveWaiters() }
    }

    private func releaseActiveWaiters() {
        let w = activeWaiters
        activeWaiters = []
        w.forEach { $0.resume() }
    }

    /// Drops the connection (it may be dead with no close: iOS kills sockets in the background), reports
    /// `.closed` (when it was not closed already), and connects again at once.
    public func reconnect() {
        guard running else { return }
        generation += 1
        loop?.cancel(); loop = nil
        connection?.cancel(); connection = nil
        policy.opened()
        if state != .closed { report(.closed) }
        finishAliveWaiters(false)
        releaseActiveWaiters()
        begin()
    }

    /// Sends the text `ping`. The pong (`{"type":"pong"}`) in 4 s means alive; another frame does not (it can be an
    /// old one from the buffer). No pong, or a socket that is not open, gives `reconnect()`. Returns whether the
    /// connection was alive.
    @discardableResult
    public func checkAlive() async -> Bool {
        guard running else { return false }
        guard state == .open, let conn = connection else { reconnect(); return false }
        let gen = generation
        let id = UUID()
        let wait = sleep
        let alive = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            aliveWaiters[id] = c
            aliveTimers[id] = Task { await wait(ReconnectPolicy.aliveTimeout); if !Task.isCancelled { self.finishAlive(id, false) } }
            Task {
                do { try await conn.send(text: "ping") } catch { self.finishAlive(id, false) }
            }
        }
        if !alive && gen == generation && running { reconnect() }
        return alive
    }

    // MARK: - The loop

    private func begin() {
        generation += 1
        let gen = generation
        loop = Task { await self.run(gen) }
    }

    private func report(_ s: LinkState) {
        state = s
        signalsOut.yield(.link(s))
        statesOut.yield(s)
    }

    private func current(_ gen: Int) -> Bool { running && gen == generation && !Task.isCancelled }

    private enum Outcome: Sendable { case open(SocketConnection), timedOut, failed, notAllowed }

    private func run(_ gen: Int) async {
        while current(gen) {
            if !active {
                await withCheckedContinuation { activeWaiters.append($0) }
                continue
            }
            report(.connecting)
            let outcome: Outcome
            do { outcome = await open(try await makeRequest()) } catch { outcome = .notAllowed }
            guard current(gen) else { if case .open(let c) = outcome { c.cancel() }; return }
            switch outcome {
            case .timedOut:
                // Not open after 8 s: report the loss and try again at once (no wait, the wait does not grow).
                await transportFailed()
                guard current(gen) else { return }
                report(.closed)
                continue
            case .failed:
                await transportFailed()
                guard current(gen) else { return }
                report(.closed)
            case .notAllowed:
                // The gate refused the cookie (no proof): no connect; the next try proves again, with the usual wait.
                report(.closed)
            case .open(let conn):
                connection = conn
                policy.opened()
                report(.open)
                await receiveAll(conn, gen)
                guard current(gen) else { return }
                await transportFailed()
                guard current(gen) else { return }
                connection = nil
                conn.cancel()
                report(.closed)
                finishAliveWaiters(false)
            }
            await sleep(policy.nextDelay())
        }
    }

    /// Races the connect against the 8 s timeout. A connection that opens after the race is lost is closed.
    private func open(_ request: URLRequest) async -> Outcome {
        let connector = self.connector, sleep = self.sleep
        return await withTaskGroup(of: Outcome?.self) { group in
            group.addTask {
                do { return .open(try await connector.connect(request)) } catch { return Task.isCancelled ? nil : .failed }
            }
            group.addTask {
                await sleep(ReconnectPolicy.connectTimeout)
                return Task.isCancelled ? nil : .timedOut
            }
            var chosen: Outcome?
            for await outcome in group {
                guard let outcome else { continue }
                if chosen == nil { chosen = outcome; group.cancelAll() }
                else if case .open(let late) = outcome { late.cancel() }
            }
            return chosen ?? .failed
        }
    }

    private func receiveAll(_ conn: SocketConnection, _ gen: Int) async {
        while current(gen) {
            guard let frame = try? await conn.receive() else { return }
            guard current(gen) else { return }
            let event = ServerEvent.decode(frame)
            // Only the pong ends a wait of `checkAlive`: a frame that waited in the buffer says nothing of the link now.
            if event == .pong { finishAliveWaiters(true) }
            if event != .pong { signalsOut.yield(.event(event)); eventsOut.yield(event) }
        }
    }

    private func finishAlive(_ id: UUID, _ value: Bool) {
        aliveTimers.removeValue(forKey: id)?.cancel()
        aliveWaiters.removeValue(forKey: id)?.resume(returning: value)
    }

    private func finishAliveWaiters(_ value: Bool) {
        for id in Array(aliveWaiters.keys) { finishAlive(id, value) }
    }
}

/// A queue of frames for a connection: `next` waits for a frame and throws once the queue is finished.
actor FrameQueue {
    private var buffer: [Data] = []
    private var waiter: CheckedContinuation<Data, Error>?
    private var finished = false

    func push(_ frame: Data) {
        guard !finished else { return }
        if let w = waiter { waiter = nil; w.resume(returning: frame) } else { buffer.append(frame) }
    }

    func finish() {
        finished = true
        waiter?.resume(throwing: URLError(.networkConnectionLost)); waiter = nil
    }

    func next() async throws -> Data {
        if !buffer.isEmpty { return buffer.removeFirst() }
        if finished { throw URLError(.networkConnectionLost) }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { c in
                if finished { c.resume(throwing: URLError(.networkConnectionLost)) } else { waiter = c }
            }
        } onCancel: {
            Task { await self.finish() }
        }
    }
}

/// The real connector: `URLSessionWebSocketTask` on the route's configuration, with no cookie storage
/// (the request has the cookie). `connect` returns when the server accepted the upgrade.
public struct URLSessionConnector: SocketConnector {
    private let configuration: URLSessionConfiguration

    public init(configuration: URLSessionConfiguration) {
        let c = configuration.copy() as! URLSessionConfiguration
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        self.configuration = c
    }

    public func connect(_ request: URLRequest) async throws -> SocketConnection {
        let opener = Opener()
        let session = URLSession(configuration: configuration, delegate: opener, delegateQueue: nil)
        let task = session.webSocketTask(with: request)
        // A Chat row can be long; the default limit is 1 MB.
        task.maximumMessageSize = 16 * 1024 * 1024
        let connection = WebSocketConnection(task: task, session: session)
        do {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                    opener.set(c)
                    task.resume()
                }
            } onCancel: {
                connection.cancel()
            }
        } catch {
            connection.cancel()
            throw error
        }
        return connection
    }

    /// Resumes the connect when the upgrade is done, or fails it when the task ends first.
    private final class Opener: NSObject, URLSessionWebSocketDelegate, Sendable {
        private let waiter = Mutex<CheckedContinuation<Void, Error>?>(nil)
        func set(_ c: CheckedContinuation<Void, Error>) { waiter.withLock { $0 = c } }
        private func finish(_ result: Result<Void, Error>) { waiter.withLock { w in w?.resume(with: result); w = nil } }
        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) { finish(.success(())) }
        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
            finish(.failure(URLError(.networkConnectionLost)))
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            finish(.failure(error ?? URLError(.networkConnectionLost)))
        }
        /// No redirect: the upgrade (with the cookie) never goes to another address.
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private final class WebSocketConnection: SocketConnection, @unchecked Sendable {
        // URLSessionWebSocketTask and URLSession are thread-safe; they are only read after init.
        private let task: URLSessionWebSocketTask
        private let session: URLSession
        init(task: URLSessionWebSocketTask, session: URLSession) { self.task = task; self.session = session }

        func send(text: String) async throws { try await task.send(.string(text)) }

        func receive() async throws -> Data {
            switch try await task.receive() {
            case .string(let s): return Data(s.utf8)
            case .data(let d): return d
            @unknown default: return Data()
            }
        }

        func cancel() {
            task.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
        }
    }
}
