import Foundation

/// Sends one request. The client adds the headers; a transport only moves bytes.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// The same, but the body stops at `limit` bytes: a longer body throws `AnswerTooLarge` (security review 2, B4).
    func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse)
    /// The same, and `sent` gets the part of the body that has left the phone (0 to 1) as it goes (an upload).
    func send(_ request: URLRequest, sent: @escaping @Sendable (Double) -> Void) async throws -> (Data, HTTPURLResponse)
}

/// A body over the limit of the read. `taken`: the bytes that the phone read before it stopped.
public struct AnswerTooLarge: Error, Sendable, Equatable {
    public let limit: Int
    public let taken: Int
}

extension HTTPTransport {
    /// A transport with no stream (a test double, the scene transport) reads the whole body, then checks it.
    public func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await send(request)
        guard data.count <= limit else { throw AnswerTooLarge(limit: limit, taken: data.count) }
        return (data, response)
    }

    /// A transport with no upload events (a test double, the scene transport) tells nothing while it sends.
    public func send(_ request: URLRequest, sent: @escaping @Sendable (Double) -> Void) async throws -> (Data, HTTPURLResponse) {
        try await send(request)
    }
}

/// The real transport. No cookie storage (the client sends the cookie itself), no cache, and no redirect: a 3xx
/// answer comes back as it is (the client throws `DaemonError.redirected`).
public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(configuration: URLSessionConfiguration) {
        let c = configuration.copy() as! URLSessionConfiguration
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.timeoutIntervalForRequest = 15
        session = URLSession(configuration: c, delegate: NoRedirects(), delegateQueue: nil)
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    /// An upload: the body of the request goes as an upload task, and its delegate tells each part that is sent.
    public func send(_ request: URLRequest, sent: @escaping @Sendable (Double) -> Void) async throws -> (Data, HTTPURLResponse) {
        var r = request
        let body = r.httpBody ?? Data()
        r.httpBody = nil
        let (data, response) = try await session.upload(for: r, from: body, delegate: UploadEvents(sent: sent))
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    /// Streams the body and cancels the task at the first byte past `limit` (or at once for a Content-Length over it).
    public func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) {
        let (bytes, response) = try await session.bytes(for: request)
        let task = bytes.task
        guard let http = response as? HTTPURLResponse else { task.cancel(); throw URLError(.badServerResponse) }
        if http.expectedContentLength > Int64(limit) { task.cancel(); throw AnswerTooLarge(limit: limit, taken: 0) }
        return try await withTaskCancellationHandler {
            var data = Data()
            for try await b in bytes {
                data.append(b)
                if data.count > limit { task.cancel(); throw AnswerTooLarge(limit: limit, taken: data.count) }
            }
            return (data, http)
        } onCancel: { task.cancel() }
    }
}

/// The upload events of one task. It refuses each redirect itself, as the session's delegate (`NoRedirects`) does:
/// the audio and the cookie never go to another address, whichever delegate the system asks.
final class UploadEvents: NSObject, URLSessionTaskDelegate, Sendable {
    let sent: @Sendable (Double) -> Void
    init(sent: @escaping @Sendable (Double) -> Void) { self.sent = sent }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        sent(min(1, max(0, Double(totalBytesSent) / Double(totalBytesExpectedToSend))))
    }
}

/// Refuses every redirect, so the cookie, a body or a pairing code never goes to another address.
final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
