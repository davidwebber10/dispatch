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

    public static let redirectedText = "The Mac's address sent the app to another address."
}

/// The HTTP client of the daemon. Each request sends `Cookie: dispatch_access=<value>` (when the app has
/// one) and `User-Agent: Dispatch-iOS/<version> (iPhone)`, and never an `Origin` header.
public actor DaemonClient {
    public nonisolated let address: DaemonAddress
    public nonisolated let credentials: CredentialStore
    private let transport: HTTPTransport
    private nonisolated let userAgent: String

    public init(address: DaemonAddress, credentials: CredentialStore, transport: HTTPTransport, appVersion: String) {
        self.address = address
        self.credentials = credentials
        self.transport = transport
        self.userAgent = DispatchKit.userAgent(version: appVersion)
    }

    /// A request with the headers of the app. The query items are sorted by name.
    public nonisolated func request(_ method: String, _ path: String, query: [String: String] = [:]) -> URLRequest {
        var c = URLComponents(url: address.url, resolvingAgainstBaseURL: false)!
        c.path = path
        if !query.isEmpty { c.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
        var r = URLRequest(url: c.url!)
        r.httpMethod = method
        r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let value = try? credentials.read() { r.setValue("dispatch_access=\(value)", forHTTPHeaderField: "Cookie") }
        return r
    }

    public func get<T: Decodable & Sendable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        let (data, _) = try await perform(request("GET", path, query: query))
        return try decode(data, path)
    }

    public func send<T: Decodable & Sendable>(_ method: String, _ path: String, body: some Encodable & Sendable) async throws -> T {
        let (data, _) = try await call(method, path, body: try JSONEncoder().encode(body))
        return try decode(data, path)
    }

    /// Throws `.http` for a status of 400 or more.
    public func call(_ method: String, _ path: String, body: Data? = nil) async throws -> (Data, HTTPURLResponse) {
        var r = request(method, path)
        if let body {
            r.httpBody = body
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return try await perform(r)
    }

    /// `POST /api/access/login {code}`, then keeps `dispatch_access` from `Set-Cookie` in the credential store.
    public func login(code: String) async throws {
        var r = request("POST", "/api/access/login")
        r.setValue(nil, forHTTPHeaderField: "Cookie")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONEncoder().encode(["code": code])
        let (_, response) = try await perform(r)
        guard let value = Self.accessCookie(response) else { throw DaemonError.badAnswer("the sign-in gave no dispatch_access cookie") }
        try credentials.write(value)
    }

    /// The value of `dispatch_access` in the Set-Cookie header(s) of an answer.
    static func accessCookie(_ response: HTTPURLResponse) -> String? {
        let header = response.value(forHTTPHeaderField: "Set-Cookie") ?? ""
        guard let range = header.range(of: #"dispatch_access=([^;,\s]+)"#, options: .regularExpression) else { return nil }
        let value = header[range].dropFirst("dispatch_access=".count)
        return value.isEmpty ? nil : String(value)
    }

    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let data: Data, response: HTTPURLResponse
        do { (data, response) = try await transport.send(request) }
        catch let e as URLError { throw DaemonError.unreachable(e.code) }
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
