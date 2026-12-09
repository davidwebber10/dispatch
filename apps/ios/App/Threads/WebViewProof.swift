import Foundation
import Synchronization
import WebKit
import DispatchKit

/// The proof of the address by the thread page's own web view (security check 3, T4). A proof by `URLSession` does
/// not show which way WebKit goes (directly, or through the built-in route's proxy), so on plain http the web view
/// that will show the page proves the address itself, on its own network path, before its store gets the cookie:
///
/// 1. The new web view (an empty, non-persistent store with no cookie, and the proxy of the client's plan) loads an
///    empty document with the Mac's origin (`loadHTMLString`: no network request, no remote content).
/// 2. A script in the app's own content world sends `POST /api/access/prove {deviceId, nonce}` with
///    `fetch` (`credentials: 'omit'`, `redirect: 'error'`, `cache: 'no-store'`) and returns at most 4097 characters of
///    the answer (more is not a proof). The daemon takes the page's same-origin `Origin` header on this route.
/// 3. The app verifies the answer (`AddressProof.verify`, 32 fresh random bytes as the nonce). The limit is 3 s.
@MainActor enum WebViewProof {
    /// The empty document of step 1: no script, no link, no request.
    static let emptyDocument = "<!doctype html><title></title>"

    /// Step 2. `deviceId` and `nonce` are arguments (never text in the script).
    static let script = """
    const answer = await fetch('/api/access/prove', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({deviceId: deviceId, nonce: nonce}),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store'
    });
    let text = '';
    if (answer.body) {
        const reader = answer.body.getReader();
        const decoder = new TextDecoder();
        while (text.length <= 4096) {
            const part = await reader.read();
            if (part.done) { break; }
            text += decoder.decode(part.value, {stream: true});
        }
        try { await reader.cancel(); } catch (e) {}
    }
    return {status: answer.status, text: text.slice(0, 4097)};
    """

    /// The origin of the address as a base URL (scheme, host and port, path "/").
    static func origin(_ address: DaemonAddress) -> URL? {
        var c = URLComponents()
        c.scheme = address.url.scheme
        c.host = address.url.host(percentEncoded: false)
        c.port = address.url.port
        c.path = "/"
        return c.url
    }

    /// True for the URL of the empty document (the origin; no other path, no query).
    static func isEmptyDocument(_ url: URL?, address: DaemonAddress) -> Bool {
        guard let url, let origin = origin(address) else { return false }
        return url.absoluteString == origin.absoluteString
    }

    /// Steps 1 to 3 in `web` (whose navigation delegate lets the empty document load). Nil failure: a good proof.
    static func prove(in web: WKWebView, address: DaemonAddress, cookieValue: String) async -> ProofFailure? {
        guard let deviceId = AddressProof.deviceId(cookieValue: cookieValue) else { return .oldPairing }
        guard let origin = origin(address) else { return .unreachable(.badURL) }
        let nonce = AddressProof.randomNonce().map { String(format: "%02x", $0) }.joined()   // 32 fresh random bytes
        let answer = await withLimit(AddressProof.timeout) {
            web.loadHTMLString(emptyDocument, baseURL: origin)
            let end = ContinuousClock.now + AddressProof.timeout
            while ContinuousClock.now < end, web.isLoading || web.url?.absoluteString != origin.absoluteString {
                try? await Task.sleep(for: .milliseconds(10))
            }
            guard web.url?.absoluteString == origin.absoluteString, !web.isLoading else { return Answer.failed }
            do {
                let value = try await web.callAsyncJavaScript(script, arguments: ["deviceId": deviceId, "nonce": nonce],
                                                              in: nil, contentWorld: .defaultClient)
                guard let map = value as? [String: Any], let status = map["status"] as? Int, let text = map["text"] as? String else {
                    return Answer.failed
                }
                return Answer.answered(status: status, text: text)
            } catch {
                return Answer.failed                    // no answer, a redirect (`redirect: 'error'`), a refused fetch
            }
        }
        return verdict(answer, cookieValue: cookieValue, nonce: nonce)
    }

    enum Answer: Sendable, Equatable { case answered(status: Int, text: String), failed, timedOut }

    /// The same rules as the gate's proof (`ProofGate`): a 404 is an old daemon, a 429 is "not reachable now", an answer
    /// over 4096 characters or not a proof of this credential is not the Mac.
    static func verdict(_ answer: Answer, cookieValue: String, nonce: String) -> ProofFailure? {
        switch answer {
        case .timedOut: return .unreachable(.timedOut)
        case .failed: return .unreachable(.cannotConnectToHost)
        case .answered(404, _): return .oldDaemon
        case .answered(429, _): return .unreachable(AddressProof.tooManyTriesCode)
        case .answered(200, let text):
            guard text.utf8.count <= AddressProof.answerLimit else { return .notMyMac }
            struct Body: Decodable { var proof: String }
            guard let body = try? JSONDecoder().decode(Body.self, from: Data(text.utf8)),
                  AddressProof.verify(proofHex: body.proof, cookieValue: cookieValue, nonce: nonce) else { return .notMyMac }
            return nil
        case .answered:
            return .notMyMac
        }
    }

    /// The work, or `.timedOut` after `limit` (the work is not waited for: the page releases the web view).
    private static func withLimit(_ limit: Duration, _ work: @escaping @MainActor @Sendable () async -> Answer) async -> Answer {
        let once = Once()
        return await withCheckedContinuation { (k: CheckedContinuation<Answer, Never>) in
            once.set(k)
            Task { @MainActor in once.resume(await work()) }
            Task { try? await Task.sleep(for: limit); once.resume(.timedOut) }
        }
    }

    private final class Once: Sendable {
        private let k = Mutex<CheckedContinuation<Answer, Never>?>(nil)
        func set(_ c: CheckedContinuation<Answer, Never>) { k.withLock { $0 = c } }
        func resume(_ a: Answer) { k.withLock { c in c?.resume(returning: a); c = nil } }
    }
}
