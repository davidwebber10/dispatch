import Foundation

public enum DaemonError: Error, Equatable, Sendable {
    /// No answer: the URL error code says why (no network, timed out, cannot connect).
    case unreachable(URLError.Code)
    /// A status of 400 or more. `error` is the `error` field of the JSON body, else the status as text. `code` is the
    /// body's `code` field when it has one (a voice start's `key_refused`).
    case http(status: Int, error: String, code: String? = nil)
    /// An answer that the app cannot read.
    case badAnswer(String)
    /// A 3xx answer. The app never follows a redirect: the cookie, a body or a pairing code must not go to another address.
    case redirected(status: Int)
    /// Plain http on the direct route, and the address did not prove that it is the Mac (security A1): the request
    /// that needed the cookie did not leave the phone. The credential stays.
    case notProven(ProofFailure)

    public static let redirectedText = "The Mac's address sent the app to another address."
    /// The `badAnswer` text of a body over the limit of its read.
    public static let tooLargeText = "The answer is too large."
}

/// The HTTP client of the daemon. Each request sends `User-Agent: Dispatch-iOS/<version> (iPhone)`, never an
/// `Origin` header, and `Cookie: dispatch_access=<value>` (when the app has one) only when the client's `ProofGate`
/// allows it: at once over https and over the built-in Tailscale route; over plain http on the direct route only
/// after the address proved that it is the Mac (security A1).
public actor DaemonClient {
    public nonisolated let address: DaemonAddress
    public nonisolated let credentials: CredentialStore
    /// The route that this client's transport takes (the gate asks no proof on the built-in Tailscale route).
    public nonisolated let route: RouteKind
    private let transport: HTTPTransport
    private nonisolated let userAgent: String
    private let proof: ProofGate

    public init(address: DaemonAddress, credentials: CredentialStore, transport: HTTPTransport, appVersion: String,
                route: RouteKind = .direct, proofOptions: ProofGate.Options = .init(), proofActive: Bool = true,
                alwaysProve: Bool = false) {
        self.address = address
        self.credentials = credentials
        self.route = route
        self.transport = transport
        self.userAgent = DispatchKit.userAgent(version: appVersion)
        self.proof = ProofGate(address: address, route: route, transport: transport, userAgent: userAgent, options: proofOptions, active: proofActive,
                               always: alwaysProve)
    }

    /// Tests only (`@testable`): a client whose gate asks for no proof, to test what the transport itself refuses.
    init(noProofForTests address: DaemonAddress, credentials: CredentialStore, transport: HTTPTransport) {
        self.address = address
        self.credentials = credentials
        self.route = .direct
        self.transport = transport
        self.userAgent = DispatchKit.userAgent(version: "1.0")
        self.proof = ProofGate(address: address, route: .direct, transport: transport, userAgent: userAgent, options: .init(), neverForTests: true)
    }

    /// A request with the headers of the app but no cookie. The query items are sorted by name.
    nonisolated func plainRequest(_ method: String, _ path: String, query: [String: String] = [:]) -> URLRequest {
        var c = URLComponents(url: address.url, resolvingAgainstBaseURL: false)!
        c.path = path
        if !query.isEmpty { c.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
        var r = URLRequest(url: c.url!)
        r.httpMethod = method
        r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        return r
    }

    /// A request with the headers of the app and the cookie (when there is one and the gate allows it). Throws
    /// `DaemonError.notProven` when the address did not prove that it is the Mac.
    public func request(_ method: String, _ path: String, query: [String: String] = [:]) async throws -> URLRequest {
        var r = plainRequest(method, path, query: query)
        if let value = try await cookieValue() { r.setValue("dispatch_access=\(value)", forHTTPHeaderField: "Cookie") }
        return r
    }

    /// The credential, when the gate lets it go to this address now (a proof first when one is needed). Nil: no
    /// credential (or a Keychain that cannot be read now). The thread page's web view takes its cookie from here.
    public func cookieValue() async throws -> String? {
        guard let value = (try? credentials.read()).flatMap({ $0 }) else { return nil }
        switch await proof.allow(value) {
        case .success: return value
        case .failure(let f): throw DaemonError.notProven(f)
        }
    }

    /// True for plain http on the direct route: the cookie waits for a proof of the address.
    public nonisolated var proofNeeded: Bool { proof.needed }

    /// True when the cookie may go now with no request (https, the built-in route, or a proof that is still good).
    public var proofIsGood: Bool { get async { await proof.isGood } }

    /// Drops the proof (a foreground, a change of the network path): the next request proves again.
    public func forgetProof() async { await proof.forget() }

    /// The app's state for the gate (security check 4, F1): not active, each request that needs a proof proves first.
    public func setProofActive(_ active: Bool) async { await proof.setActive(active) }

    /// Keeps the proof good while the handle is held (an open thread page): the gate renews it before its end.
    public func holdProof() async -> UUID { await proof.hold() }

    /// Ends a hold of `holdProof`.
    public func releaseProof(_ id: UUID) async { await proof.release(id) }

    /// One item at each drop of the proof.
    public func proofDrops() async -> AsyncStream<Void> { await proof.drops() }

    /// `limit`: the most bytes of the body (security check 3, T7b); nil: no limit but the transport's timeout.
    public func get<T: Decodable & Sendable>(_ path: String, query: [String: String] = [:], limit: Int? = nil) async throws -> T {
        let (data, _) = try await perform(request("GET", path, query: query), limit: limit)
        return try decode(data, path)
    }

    public func send<T: Decodable & Sendable>(_ method: String, _ path: String, body: some Encodable & Sendable) async throws -> T {
        let (data, _) = try await call(method, path, body: try JSONEncoder().encode(body))
        return try decode(data, path)
    }

    /// Throws `.http` for a status of 400 or more. `limit`: the most bytes of the body; nil: no limit.
    /// `contentType`: the type of the body (a multipart upload gives its own). `timeout`: the most seconds with no
    /// data (nil: the transport's own). `sent`: an upload, which tells the part of the body that is sent (0 to 1).
    public func call(_ method: String, _ path: String, body: Data? = nil, contentType: String = "application/json", limit: Int? = nil,
                     timeout: TimeInterval? = nil, sent: (@Sendable (Double) -> Void)? = nil) async throws -> (Data, HTTPURLResponse) {
        var r = try await request(method, path)
        if let body {
            r.httpBody = body
            r.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        if let timeout { r.timeoutInterval = timeout }
        return try await perform(r, limit: limit, sent: sent)
    }

    /// `POST /api/access/login {code}` (no cookie: the phone has no secret yet), then keeps `dispatch_access` from
    /// `Set-Cookie` in the credential store. This client then counts as proven: the machine that answered made the
    /// credential (until the first drop of the proof).
    /// Returns the cookie value (review 2, N7: the caller keeps it, so a close in the next await cannot lose it).
    /// `keep: false` (review 5, R5-5): the credential store is not written; the caller writes the cookie when it is
    /// sure that the sign-in is still wanted (a late answer of a stopped pairing must not replace a newer cookie).
    @discardableResult public func login(code: String, keep: Bool = true) async throws -> String {
        var r = plainRequest("POST", "/api/access/login")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONEncoder().encode(["code": code])
        // The address has not proven yet: the body of its answer stops at 4 KB (security review 2, B4).
        let (_, response) = try await perform(r, limit: AddressProof.answerLimit)
        guard let value = Self.accessCookie(response) else { throw DaemonError.badAnswer("the sign-in gave no dispatch_access cookie") }
        if keep { try credentials.write(value) }
        await proof.markProven(value)
        return value
    }

    /// The value of `dispatch_access` in the Set-Cookie header(s) of an answer.
    static func accessCookie(_ response: HTTPURLResponse) -> String? {
        let header = response.value(forHTTPHeaderField: "Set-Cookie") ?? ""
        guard let range = header.range(of: #"dispatch_access=([^;,\s]+)"#, options: .regularExpression) else { return nil }
        let value = header[range].dropFirst("dispatch_access=".count)
        return value.isEmpty ? nil : String(value)
    }

    /// `limit`: the most bytes of the body (an answer of an address that has not proven); nil: no limit but the
    /// transport's timeout.
    private func perform(_ request: URLRequest, limit: Int? = nil, sent: (@Sendable (Double) -> Void)? = nil) async throws -> (Data, HTTPURLResponse) {
        let data: Data, response: HTTPURLResponse
        do {
            if let limit { (data, response) = try await transport.send(request, limit: limit) }
            else if let sent { (data, response) = try await transport.send(request, sent: sent) }
            else { (data, response) = try await transport.send(request) }
        }
        catch is AnswerTooLarge { throw DaemonError.badAnswer(DaemonError.tooLargeText) }
        catch let e as URLError {
            // Any transport error (no connect, a timeout, a lost connection, TLS, DNS): the next request proves again.
            await proof.forget()
            throw DaemonError.unreachable(e.code)
        }
        catch let e as DaemonError { throw e }
        catch { throw DaemonError.badAnswer(String(describing: error)) }
        if (300..<400).contains(response.statusCode) { throw DaemonError.redirected(status: response.statusCode) }
        if response.statusCode >= 400 {
            struct Body: Decodable { var error: String?; var code: String? }
            let body = try? JSONDecoder().decode(Body.self, from: data)
            throw DaemonError.http(status: response.statusCode, error: body?.error ?? String(response.statusCode), code: body?.code)
        }
        return (data, response)
    }

    private func decode<T: Decodable>(_ data: Data, _ path: String) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw DaemonError.badAnswer("\(path): \(error)") }
    }
}
