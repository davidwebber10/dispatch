#if DEBUG
import Foundation
import Synchronization
import DispatchKit

/// The transport of a scene, over `FixtureTransport`: Chat's settings keep each `PUT /api/endless/settings`
/// (a later `GET` answers with it, as the daemon does), and with the launch argument `-requestLog <path>` each
/// request line (`<METHOD> <path> <body>`) goes to that file, for the UI tests (Task 25).
final class SceneTransport: HTTPTransport {
    private let inner: HTTPTransport
    private let logURL: URL?
    /// The settings after the last PUT, as JSON.
    private let settings = Mutex<Data?>(nil)
    private let lock = Mutex(())
    // MARK: Send
    /// `-sendFails offline`: each send gets no answer (no network). `-sendFails <status>`: each send answers that status
    /// with an error text. Else the scene's route.
    private let sendFails: String?
    /// `-offline 1` (Task 35): each request fails as with no network, so only the cache draws.
    private let offline: Bool
    // MARK: Dictation
    /// The scene's Mac has a dictation setup and each upload gives `dictationText`. `-dictation failOnce`: the first
    /// upload answers 502 (the provider's error); `-dictation noSetup`: the Mac has no setup.
    private let dictation: String?
    private let uploads = Mutex(0)
    static let dictationText = "Dictated on the phone."
    static let dictationError = "assemblyai 502: the provider did not answer"

    init(_ inner: HTTPTransport, arguments: [String] = ProcessInfo.processInfo.arguments) {
        self.inner = inner
        if let i = arguments.firstIndex(of: "-requestLog"), i + 1 < arguments.count {
            logURL = URL(fileURLWithPath: arguments[i + 1])
        } else {
            logURL = nil
        }
        sendFails = arguments.firstIndex(of: "-sendFails").flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil }
        offline = arguments.firstIndex(of: "-offline").map { $0 + 1 < arguments.count && arguments[$0 + 1] == "1" } ?? false
        dictation = arguments.firstIndex(of: "-dictation").flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil }
    }

    /// The line of a request in the log (review D11i): `<METHOD> <path> <body>`. A request to a path with `/secrets`
    /// or `/login` gives no body (a secret's value, a sign-in code), and no header (a Cookie) is ever in the line.
    static func logLine(_ request: URLRequest) -> String {
        let method = request.httpMethod ?? "GET"
        let path = request.url?.path ?? ""
        let private_ = path.contains("/secrets") || path.contains("/login")
        guard !private_, let data = request.httpBody else { return "\(method) \(path)" }
        return "\(method) \(path) \(String(decoding: data, as: UTF8.self))"
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let method = request.httpMethod ?? "GET"
        let path = request.url?.path ?? ""
        log(Self.logLine(request))
        if offline { throw URLError(.notConnectedToInternet) }
        // MARK: Send
        if method == "POST", path == "/api/endless/send", let fails = sendFails, let url = request.url {
            if fails == "offline" { throw URLError(.notConnectedToInternet) }
            let status = Int(fails) ?? 400
            let body = Data(#"{"error":"unsupported image type: image/tiff"}"#.utf8)
            return (body, HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        // MARK: Dictation
        if path == "/api/settings/dictation" || path == "/api/transcribe", let url = request.url {
            return dictationAnswer(path, url)
        }
        guard path == "/api/endless/settings", let url = request.url else { return try await inner.send(request) }
        if method == "PUT" {
            var current = try await held()
            if let data = request.httpBody, let patch = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                for (k, v) in patch { current[k] = v is NSNull ? nil : v }
            }
            let stored = try JSONSerialization.data(withJSONObject: current)
            settings.withLock { $0 = stored }
            return (stored, HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        if method == "GET", let held = settings.withLock({ $0 }) {
            return (held, HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        return try await inner.send(request)
    }

    private func dictationAnswer(_ path: String, _ url: URL) -> (Data, HTTPURLResponse) {
        func json(_ status: Int, _ object: [String: Any]) -> (Data, HTTPURLResponse) {
            (try! JSONSerialization.data(withJSONObject: object),
             HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        if path == "/api/settings/dictation" {
            let saved = dictation != "noSetup"
            return json(200, ["provider": "assemblyai", "model": "universal-3-pro", "secretName": "ASSEMBLYAI", "saved": saved])
        }
        let n = uploads.withLock { $0 += 1; return $0 }
        if dictation == "failOnce", n == 1 { return json(502, ["error": Self.dictationError]) }
        return json(200, ["text": Self.dictationText, "language": "en"])
    }

    /// The settings as they are: the last PUT, else the scene's file.
    private func held() async throws -> [String: Any] {
        if let s = settings.withLock({ $0 }), let o = try? JSONSerialization.jsonObject(with: s) as? [String: Any] { return o }
        var get = URLRequest(url: URL(string: "http://scene/api/endless/settings")!)
        get.httpMethod = "GET"
        let (data, _) = try await inner.send(get)
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private func log(_ line: String) {
        guard let logURL else { return }
        lock.withLock { _ in
            let data = Data((line + "\n").utf8)
            if let h = try? FileHandle(forWritingTo: logURL) {
                h.seekToEndOfFile(); h.write(data); try? h.close()
            } else {
                try? data.write(to: logURL)
            }
        }
    }
}
#endif
