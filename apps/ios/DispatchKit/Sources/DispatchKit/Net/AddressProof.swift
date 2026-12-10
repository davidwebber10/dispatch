import Foundation
import CryptoKit
import Security

/// Why an address did not prove that it is the Mac (security A1). No cookie went to it, and the credential stays.
public enum ProofFailure: Error, Sendable, Equatable {
    /// No answer (the URL error code says why), or no answer inside `AddressProof.timeout`.
    case unreachable(URLError.Code)
    /// A 404: a Dispatch older than 4.22.0 (no prove route), or another machine.
    case oldDaemon
    /// A machine answered, but its answer is not a proof of the Mac that made this iPhone's credential.
    case notMyMac
    /// The credential has no device id (a pairing form older than 4.22.0): it cannot be proven. Only the owner's
    /// "Pair again" clears it.
    case oldPairing
}

/// The proof that an address is the Mac: `POST /api/access/prove {deviceId, nonce}`, sent with no cookie. The Mac
/// answers `{proof}` = HMAC-SHA256(key, "dispatch-prove-v1|<nonce>|<deviceId>"), where `key` is the 32 bytes of
/// SHA-256 of the cookie value. Only a machine that holds this iPhone's cookie value can make it.
public enum AddressProof {
    public static let path = "/api/access/prove"
    /// The limit of one attempt.
    public static let timeout: Duration = .seconds(3)
    /// The most bytes of a body that the app reads from an address that has not proven (the proof answer, the
    /// sign-in answer). A longer proof answer is not a proof (security review 2, B4).
    public static let answerLimit = 4096
    /// A good proof is dropped at the latest after this time.
    public static let maxAge: Duration = .seconds(600)
    /// While a holder keeps the proof (an open thread page), the gate proves again this long after a good proof,
    /// so that a good renewal comes before `maxAge` and no drop is needed (security review 2, B6).
    public static let renewAfter: Duration = .seconds(540)
    /// After a failed attempt, the requests of this time get the same failure with no new attempt (the daemon allows
    /// 30 proofs a minute from one caller: a burst of failed loads must not make a burst of proofs). A drop event
    /// (a foreground, a path change, "Try again") ends the wait.
    public static let retryAfter: Duration = .seconds(5)
    /// A 429 (`too_many_tries`): the next attempt waits this long, whatever happens meanwhile.
    public static let tooManyTriesWait: Duration = .seconds(15)
    /// The code of a 429 in `ProofFailure.unreachable`: "not reachable now, try later", with the words of an address
    /// that does not answer (never "not your Mac").
    public static let tooManyTriesCode = URLError.Code.resourceUnavailable

    /// The `deviceId` of a cookie value `v2.<deviceId>.<MAC>` (`deviceId` matches `[A-Za-z0-9_-]{8,64}`); else nil.
    public static func deviceId(cookieValue: String) -> String? {
        let parts = cookieValue.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "v2", !parts[2].isEmpty else { return nil }
        let id = parts[1]
        guard (8...64).contains(id.count), id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }) else { return nil }
        return String(id)
    }

    static func key(_ cookieValue: String) -> SymmetricKey { SymmetricKey(data: Data(SHA256.hash(data: Data(cookieValue.utf8)))) }

    static func message(nonce: String, deviceId: String) -> Data { Data("dispatch-prove-v1|\(nonce)|\(deviceId)".utf8) }

    /// The proof as the Mac makes it, in lower-case hex (a test double and the test vector use it). Nil for a cookie
    /// value that cannot be proven.
    public static func proofHex(cookieValue: String, nonce: String) -> String? {
        guard let id = deviceId(cookieValue: cookieValue) else { return nil }
        let mac = HMAC<SHA256>.authenticationCode(for: message(nonce: nonce, deviceId: id), using: key(cookieValue))
        return hex(Data(mac))
    }

    /// True when `proofHex` (64 lower-case hex characters) is the proof of `nonce` for this cookie value. The
    /// compare is in constant time (CryptoKit).
    public static func verify(proofHex: String, cookieValue: String, nonce: String) -> Bool {
        guard let id = deviceId(cookieValue: cookieValue), let code = bytes(hex: proofHex), code.count == 32 else { return false }
        return HMAC<SHA256>.isValidAuthenticationCode(code, authenticating: message(nonce: nonce, deviceId: id), using: key(cookieValue))
    }

    static func hex(_ data: some Sequence<UInt8>) -> String {
        let digits = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        for b in data { out.append(digits[Int(b >> 4)]); out.append(digits[Int(b & 0xF)]) }
        return String(decoding: out, as: UTF8.self)
    }

    /// 64 lower-case hex characters only (an upper-case or a short text is not a proof).
    static func bytes(hex text: String) -> Data? {
        let u = Array(text.utf8)
        guard u.count == 64 else { return nil }
        func v(_ c: UInt8) -> UInt8? {
            switch c { case 48...57: c - 48; case 97...102: c - 87; default: nil }
        }
        var out = Data(capacity: 32)
        var i = 0
        while i < u.count {
            guard let hi = v(u[i]), let lo = v(u[i + 1]) else { return nil }
            out.append(hi << 4 | lo)
            i += 2
        }
        return out
    }

    /// 32 random bytes from the system's secure generator.
    public static func randomNonce() -> [UInt8] {
        var b = [UInt8](repeating: 0, count: 32)
        if SecRandomCopyBytes(kSecRandomDefault, b.count, &b) != errSecSuccess {
            var g = SystemRandomNumberGenerator()
            for i in b.indices { b[i] = g.next() }
        }
        return b
    }
}

/// The gate of the cookie of one `DaemonClient` (one address, one route). Over https, and over the built-in
/// Tailscale route (Tailscale authenticates the transport), the cookie goes with no question. Over plain http on the
/// direct route (every host: a Wi-Fi address, `.local`, 100.x, `.ts.net`, loopback), the address must hold a good
/// proof first (`AddressProof`). Requests that wait at the same time share one attempt. A proof is dropped at a
/// transport error, at `forget()` (the app calls it at each foreground and each change of the network path), at a
/// renewal that another machine answers, and after `AddressProof.maxAge`. Each drop is announced (`drops()`), the end of the `maxAge` too. A route change makes
/// a new client, so a new gate.
public actor ProofGate {
    public struct Options: Sendable {
        /// 32 random bytes for each attempt.
        public var random: @Sendable () -> [UInt8]
        /// The time of now (only differences count).
        public var now: @Sendable () -> Duration
        /// The wait of the 3 s limit (a test gives a stand-in).
        public var sleep: @Sendable (Duration) async -> Void

        public init(random: @escaping @Sendable () -> [UInt8] = AddressProof.randomNonce,
                    now: @escaping @Sendable () -> Duration = { ContinuousClock.now - ProofGate.origin },
                    sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }) {
            self.random = random; self.now = now; self.sleep = sleep
        }
    }

    public nonisolated static let origin = ContinuousClock.now

    /// True for plain http on either route (one tailnet can hold other machines, so the built-in route proves too:
    /// multi-server security review A9), and for each fallback address (A8): the cookie waits for a proof.
    public nonisolated let needed: Bool
    private let url: URL
    private let transport: HTTPTransport
    private let userAgent: String
    private let options: Options
    private var provenAt: Duration?
    /// Bumped by each drop: an attempt of an older generation does not count.
    private var generation = 0
    private var attempt: (gen: Int, task: Task<Result<Void, ProofFailure>, Never>)?
    /// The last failed attempt: its failure, its time and its wait (`retryAfter`, or `tooManyTriesWait` for a 429).
    private var lastFailure: (failure: ProofFailure, at: Duration, wait: Duration)?
    private var watchers: [UUID: AsyncStream<Void>.Continuation] = [:]
    /// The wait of the good proof's `maxAge`: at its end the proof drops, with a drop event (the thread page discards
    /// its document). A newer proof or a drop ends it.
    private var expiry: Task<Void, Never>?
    /// The holders of the proof (`hold()`; an open thread page) and the wait of the next renewal.
    private var holders: Set<UUID> = []
    private var renewal: Task<Void, Never>?
    /// The credential of the last good proof (in memory only; the renewal proves with it).
    private var provenValue: String?
    /// False from `.background` until `.active` (security check 4, F1): the gate keeps no proof, and each request that
    /// needs one makes its own fresh proof first (it allows only that request; no renewal runs).
    private var active: Bool

    deinit { expiry?.cancel(); renewal?.cancel() }

    init(address: DaemonAddress, route: RouteKind, transport: HTTPTransport, userAgent: String, options: Options, active: Bool = true,
         always: Bool = false, neverForTests: Bool = false) {
        needed = !neverForTests && (address.isPlainHTTP || always)
        self.active = active
        var c = URLComponents(url: address.url, resolvingAgainstBaseURL: false)!
        c.path = AddressProof.path
        url = c.url!
        self.transport = transport
        self.userAgent = userAgent
        self.options = options
    }

    /// True when the cookie may go now with no request (no proof needed, or a proof that is still good).
    public var isGood: Bool { !needed || fresh }

    private var fresh: Bool {
        guard active, let provenAt else { return false }
        return options.now() - provenAt < AddressProof.maxAge
    }

    /// Whether the cookie of `cookieValue` may go: at once when no proof is needed or one is good, else after one
    /// attempt (shared with the other requests that wait).
    func allow(_ cookieValue: String) async -> Result<Void, ProofFailure> {
        guard needed else { return .success(()) }
        while true {
            if fresh { return .success(()) }
            if let f = lastFailure, options.now() - f.at < f.wait { return .failure(f.failure) }
            let gen = generation
            if !active {
                // Not active (security check 4, F1): a fresh proof of its own for this one request; nothing is kept.
                let result = await Self.prove(url: url, cookieValue: cookieValue, transport: transport, userAgent: userAgent, options: options)
                guard gen == generation else { continue }
                failed(result)
                return result
            }
            let task: Task<Result<Void, ProofFailure>, Never>
            if let a = attempt, a.gen == gen {
                task = a.task
            } else {
                let url = url, transport = transport, userAgent = userAgent, options = options
                task = Task { await Self.prove(url: url, cookieValue: cookieValue, transport: transport, userAgent: userAgent, options: options) }
                attempt = (gen, task)
            }
            let result = await task.value
            if let a = attempt, a.gen == gen, a.task == task { attempt = nil }
            // Dropped while it ran (a path change, a foreground): its answer may be of the old network. Again.
            guard gen == generation else { continue }
            failed(result)
            // Each good proof starts its own 10 minutes (an expired time is renewed, security review 2, B3).
            if case .success = result { proven(cookieValue) }
            return result
        }
    }

    /// Keeps the failure of an attempt for the wait of `retryAfter` (`tooManyTriesWait` for a 429); a success clears it.
    private func failed(_ result: Result<Void, ProofFailure>) {
        switch result {
        case .success: lastFailure = nil
        case .failure(let f):
            let busy = f == .unreachable(AddressProof.tooManyTriesCode)
            lastFailure = (f, options.now(), busy ? AddressProof.tooManyTriesWait : AddressProof.retryAfter)
        }
    }

    /// The app's state (security check 4, F1): false at `.background` drops the proof (with the drop event); true at
    /// `.active` starts with no proof (none was kept while not active).
    public func setActive(_ value: Bool) {
        guard value != active else { return }
        active = value
        if !value { forget() }
    }

    /// The client that just completed the sign-in: the same machine just made the credential.
    func markProven(_ cookieValue: String) { if needed, active { proven(cookieValue) } }

    /// A good proof now, the wait of its end, and (while it is held) the wait of its renewal.
    private func proven(_ cookieValue: String) {
        provenAt = options.now()
        provenValue = cookieValue
        expiry?.cancel()
        let gen = generation, sleep = options.sleep
        expiry = Task { [weak self] in
            await sleep(AddressProof.maxAge)
            guard !Task.isCancelled else { return }
            await self?.expired(gen)
        }
        scheduleRenewal()
    }

    /// Keeps the proof good while the handle is held: a new proof at `renewAfter`. Only plain http on the direct route
    /// has a proof; elsewhere, and while the gate is not active, a hold does nothing.
    public func hold() -> UUID {
        let id = UUID()
        holders.insert(id)
        if holders.count == 1 { scheduleRenewal() }
        return id
    }

    /// Ends a hold. With no holder left, no renewal runs (no background work).
    public func release(_ id: UUID) {
        holders.remove(id)
        if holders.isEmpty { renewal?.cancel(); renewal = nil }
    }

    private func scheduleRenewal() {
        renewal?.cancel(); renewal = nil
        guard needed, active, !holders.isEmpty, let provenAt, let value = provenValue else { return }
        let wait = max(.zero, provenAt + AddressProof.renewAfter - options.now())
        let gen = generation, sleep = options.sleep
        renewal = Task { [weak self] in
            await sleep(wait)
            guard !Task.isCancelled else { return }
            await self?.renew(gen, value)
        }
    }

    /// The renewal: a good proof sets the time again and sends no drop. No answer (a 429 too) lets the proof end at
    /// its `maxAge`, with the drop. An answer that is not a proof of the Mac (a wrong proof, junk, a 404) drops the
    /// proof at once, with the drop event (security check 3, T5): another machine holds the address now.
    private func renew(_ gen: Int, _ value: String) async {
        guard gen == generation, !holders.isEmpty else { return }
        let result = await Self.prove(url: url, cookieValue: value, transport: transport, userAgent: userAgent, options: options)
        guard gen == generation else { return }
        switch result {
        case .success:
            lastFailure = nil
            proven(value)
        case .failure(let f):
            let busy = f == .unreachable(AddressProof.tooManyTriesCode)
            let failed = (failure: f, at: options.now(), wait: busy ? AddressProof.tooManyTriesWait : AddressProof.retryAfter)
            switch f {
            case .notMyMac, .oldDaemon, .oldPairing:
                forget()
                // The answer of this machine counts for the next requests (no second proof at once: the limiter).
                lastFailure = failed
            case .unreachable:
                lastFailure = failed
            }
        }
    }

    /// The 10 minutes of the proof of `gen` ended: a drop (security review 2, B1), unless a drop came first.
    private func expired(_ gen: Int) {
        guard gen == generation, provenAt != nil else { return }
        forget()
    }

    /// Drops the proof: the next request proves again.
    public func forget() {
        // No proof here (https, the built-in route): nothing to drop, and no drop event (security review 2, B6).
        guard needed else { return }
        generation += 1
        provenAt = nil
        provenValue = nil
        expiry?.cancel(); expiry = nil
        renewal?.cancel(); renewal = nil
        attempt = nil
        // A drop event may mean another network: try at once. A 429 keeps its wait (the daemon's limiter).
        if let f = lastFailure, f.wait != AddressProof.tooManyTriesWait { lastFailure = nil }
        for w in watchers.values { w.yield(()) }
    }

    /// One item at each `forget()` (the web view removes its cookie).
    public func drops() -> AsyncStream<Void> {
        let (stream, out) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        let id = UUID()
        watchers[id] = out
        out.onTermination = { [weak self] _ in Task { await self?.unwatch(id) } }
        return stream
    }

    private func unwatch(_ id: UUID) { watchers[id] = nil }

    /// One attempt: a fresh nonce, the POST with no cookie (the transport follows no redirect), at most 3 s.
    private static func prove(url: URL, cookieValue: String, transport: HTTPTransport, userAgent: String, options: Options) async -> Result<Void, ProofFailure> {
        guard let deviceId = AddressProof.deviceId(cookieValue: cookieValue) else { return .failure(.oldPairing) }
        let nonce = AddressProof.hex(options.random())
        var r = URLRequest(url: url, timeoutInterval: 3)
        r.httpMethod = "POST"
        r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try? JSONSerialization.data(withJSONObject: ["deviceId": deviceId, "nonce": nonce], options: [.sortedKeys])
        let request = r
        enum Outcome: Sendable { case answer(Data, Int), failed(URLError.Code), timedOut, tooLarge }
        let outcome: Outcome = await withTaskGroup(of: Outcome?.self) { group in
            group.addTask {
                do {
                    let (data, response) = try await transport.send(request, limit: AddressProof.answerLimit)
                    return .answer(data, response.statusCode)
                } catch is AnswerTooLarge {
                    return Task.isCancelled ? nil : .tooLarge
                } catch let e as URLError {
                    return Task.isCancelled ? nil : .failed(e.code)
                } catch {
                    return Task.isCancelled ? nil : .failed(.cannotConnectToHost)
                }
            }
            group.addTask {
                await options.sleep(AddressProof.timeout)
                return Task.isCancelled ? nil : .timedOut
            }
            var first: Outcome?
            for await o in group {
                guard let o else { continue }
                if first == nil { first = o; group.cancelAll() }
            }
            return first ?? .timedOut
        }
        switch outcome {
        case .timedOut: return .failure(.unreachable(.timedOut))
        case .tooLarge: return .failure(.notMyMac)          // the Mac's answer is some 80 bytes
        case .failed(let code): return .failure(.unreachable(code))
        case .answer(_, 404): return .failure(.oldDaemon)
        case .answer(_, 429): return .failure(.unreachable(AddressProof.tooManyTriesCode))
        case .answer(let data, 200):
            struct Body: Decodable { var proof: String }
            guard let body = try? JSONDecoder().decode(Body.self, from: data),
                  AddressProof.verify(proofHex: body.proof, cookieValue: cookieValue, nonce: nonce) else { return .failure(.notMyMac) }
            return .success(())
        case .answer:
            return .failure(.notMyMac)
        }
    }
}
