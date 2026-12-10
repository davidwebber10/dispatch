import XCTest
@testable import DispatchApp

/// Review D11i: the DEBUG request log of the scenes never holds the body of a request to a path with `/secrets` or
/// `/login`, and never a header (a Cookie).
final class SceneTransportTests: XCTestCase {
    private func request(_ method: String, _ path: String, body: String?, cookie: Bool = true) -> URLRequest {
        var r = URLRequest(url: URL(string: "https://mac.example\(path)")!)
        r.httpMethod = method
        r.httpBody = body.map { Data($0.utf8) }
        if cookie { r.setValue("dispatch_session=SECRET-COOKIE", forHTTPHeaderField: "Cookie") }
        return r
    }

    func testTheLogHoldsNoSecretAndNoCookie() {
        let secret = SceneTransport.logLine(request("POST", "/api/inbox/secrets/abc", body: #"{"value":"hunter2"}"#))
        XCTAssertEqual(secret, "POST /api/inbox/secrets/abc")
        let login = SceneTransport.logLine(request("POST", "/api/auth/login", body: #"{"code":"123456"}"#))
        XCTAssertEqual(login, "POST /api/auth/login")
        let send = SceneTransport.logLine(request("POST", "/api/endless/send", body: #"{"text":"hi"}"#))
        XCTAssertEqual(send, #"POST /api/endless/send {"text":"hi"}"#)
        for line in [secret, login, send, SceneTransport.logLine(request("GET", "/api/endless/messages", body: nil))] {
            XCTAssertFalse(line.contains("SECRET-COOKIE"));  XCTAssertFalse(line.contains("Cookie"))
        }
        XCTAssertFalse(secret.contains("hunter2"));  XCTAssertFalse(login.contains("123456"))
    }
}
