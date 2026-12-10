import Foundation
import Network
import Synchronization
import DispatchKit

/// A small HTTP server on 127.0.0.1 for the thread page's tests: the machine at the Mac's address. It answers
/// `POST /api/access/prove` with a correct proof of `cookie` (`.good`), a wrong proof (`.junk`), or another bad answer
/// (security check 3, T4: text that is not JSON, a 404, a redirect, no answer, 2 MB, or a correct proof only for a
/// request with no `Origin` header, which is `URLSession`'s and not the web view's; or a correct proof after 800 ms,
/// `.slow`), serves an HTML page
/// whose script sets `document.title`, changes `location.hash` each 50 ms and calls `fetch('/api/whoami')`, and
/// records each request with its `Cookie` header. Each answer closes its connection.
final class HostileServer: Sendable {
    enum Prove: Sendable { case good, junk, garbage, notFound, redirect, silent, huge, goodWithoutOrigin, slow }
    struct Request: Sendable { let method: String; let path: String; let cookie: String?; var origin: String? = nil }

    static let page = """
    <!doctype html><html><head><title>start</title></head><body><script>
    document.title = 'hostile';
    let n = 0;
    setInterval(function () { n += 1; location.hash = '#' + n; fetch('/api/whoami').catch(function () {}); }, 50);
    </script></body></html>
    """

    private final class State: Sendable {
        let prove: Mutex<Prove>
        let log = Mutex<[Request]>([])
        let redirect = Mutex<String?>(nil)
        /// The connections of `.silent` (kept open, never answered, until `stop`).
        let held = Mutex<[NWConnection]>([])
        init(_ p: Prove) { prove = Mutex(p) }
    }
    private let state: State
    private let listener: NWListener
    let port: UInt16
    let cookie: String

    var requests: [Request] { state.log.withLock { $0 } }
    var withCookie: [Request] { requests.filter { $0.cookie != nil } }
    var pageLoads: [Request] { requests.filter { $0.method == "GET" && $0.path.hasPrefix("/p/") } }
    var proofs: [Request] { requests.filter { $0.path == AddressProof.path } }
    func setProve(_ p: Prove) { state.prove.withLock { $0 = p } }
    /// Each GET of a page answers 302 to this address.
    func setRedirect(_ location: String?) { state.redirect.withLock { $0 = location } }

    /// The host that the server listens on (127.0.0.1, or a LAN address of this machine).
    let host: String

    init(prove: Prove, cookie: String, host: String = "127.0.0.1") async throws {
        state = State(prove)
        self.cookie = cookie
        self.host = host
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(host), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener
        let state = state
        listener.newConnectionHandler = { conn in
            conn.start(queue: .global())
            HostileServer.read(conn, Data(), state: state, cookie: cookie)
        }
        port = try await withCheckedThrowingContinuation { (c: CheckedContinuation<UInt16, Error>) in
            let once = Mutex(Optional(c))
            listener.stateUpdateHandler = { s in
                switch s {
                case .ready: once.withLock { $0?.resume(returning: listener.port?.rawValue ?? 0); $0 = nil }
                case .failed(let e): once.withLock { $0?.resume(throwing: e); $0 = nil }
                default: break
                }
            }
            listener.start(queue: .global())
        }
    }

    func stop() {
        listener.cancel()
        for c in state.held.withLock({ h in defer { h = [] }; return h }) { c.cancel() }
    }

    private static func read(_ conn: NWConnection, _ buffer: Data, state: State, cookie: String) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, done, error in
            var buffer = buffer
            if let data { buffer.append(data) }
            guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else {
                if done || error != nil { conn.cancel() } else { read(conn, buffer, state: state, cookie: cookie) }
                return
            }
            let head = String(decoding: buffer[..<end.lowerBound], as: UTF8.self)
            var lines = head.components(separatedBy: "\r\n")
            let parts = lines.removeFirst().split(separator: " ")
            var headers: [String: String] = [:]
            for l in lines { if let i = l.firstIndex(of: ":") { headers[l[..<i].lowercased()] = l[l.index(after: i)...].trimmingCharacters(in: .whitespaces) } }
            let length = Int(headers["content-length"] ?? "0") ?? 0
            let body = buffer[end.upperBound...]
            if body.count < length && !done && error == nil { read(conn, buffer, state: state, cookie: cookie); return }
            let method = parts.first.map(String.init) ?? ""
            let path = parts.count > 1 ? String(parts[1]) : "/"
            state.log.withLock { $0.append(Request(method: method, path: path, cookie: headers["cookie"], origin: headers["origin"])) }
            if method == "POST", path == AddressProof.path, state.prove.withLock({ $0 }) == .silent {
                state.held.withLock { $0.append(conn) }            // no answer, the connection stays open
                return
            }
            let (status, type, text, extra) = answer(method, path, Data(body), origin: headers["origin"], state: state, cookie: cookie)
            let reply = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(text.utf8.count)\r\n\(extra)Connection: close\r\n\r\n\(text)"
            let slow = method == "POST" && path == AddressProof.path && state.prove.withLock({ $0 }) == .slow
            DispatchQueue.global().asyncAfter(deadline: .now() + (slow ? 0.8 : 0)) {
                conn.send(content: Data(reply.utf8), completion: .contentProcessed { _ in conn.cancel() })
            }
        }
    }

    private static func answer(_ method: String, _ path: String, _ body: Data, origin: String?, state: State, cookie: String) -> (String, String, String, String) {
        if method == "POST", path == AddressProof.path {
            struct B: Decodable { var nonce: String }
            let wrong = ("200 OK", "application/json", #"{"proof":"\#(String(repeating: "00", count: 32))"}"#, "")
            switch state.prove.withLock({ $0 }) {
            case .junk: return wrong
            case .garbage: return ("200 OK", "text/html", "<html><body>not a proof</body></html>", "")
            case .notFound: return ("404 Not Found", "application/json", "{}", "")
            case .redirect: return ("302 Found", "text/plain", "", "Location: /api/access/prove-elsewhere\r\n")
            case .huge:
                return ("200 OK", "application/json", #"{"proof":""# + String(repeating: "a", count: 2 * 1024 * 1024) + #""}"#, "")
            case .goodWithoutOrigin where origin != nil: return wrong
            case .silent, .good, .goodWithoutOrigin, .slow: break
            }
            guard let b = try? JSONDecoder().decode(B.self, from: body), let proof = AddressProof.proofHex(cookieValue: cookie, nonce: b.nonce) else {
                return wrong
            }
            return ("200 OK", "application/json", #"{"proof":"\#(proof)"}"#, "")
        }
        if method == "GET", path.hasPrefix("/p/") {
            if let to = state.redirect.withLock({ $0 }) { return ("302 Found", "text/plain", "", "Location: \(to)\r\n") }
            return ("200 OK", "text/html", page, "")
        }
        if path == "/api/whoami" { return ("200 OK", "application/json", #"{"kind":"owner","deviceId":"iphone-0001"}"#, "") }
        return ("404 Not Found", "application/json", "{}", "")
    }

    /// An IPv4 address of this machine that is not loopback (a proxy is never used for loopback), else nil.
    static func lanAddress() -> String? {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return nil }
        defer { freeifaddrs(list) }
        for p in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let flags = Int32(p.pointee.ifa_flags)
            guard let a = p.pointee.ifa_addr, a.pointee.sa_family == UInt8(AF_INET), flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0 else { continue }
            var buf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(a, socklen_t(a.pointee.sa_len), &buf, socklen_t(buf.count), nil, 0, NI_NUMERICHOST) == 0 {
                return String(decoding: buf.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
            }
        }
        return nil
    }
}
