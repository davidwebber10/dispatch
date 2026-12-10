import XCTest
import UIKit
import Synchronization
import DispatchKit
@testable import DispatchApp

/// The scene `chat`, with a send route that a test sets: accepted (202), no network, or gated until `release()`.
/// It counts the sends, the retries and the stops, and keeps each send body.
final class SendTransport: HTTPTransport {
    enum Mode { case accept, offline, gated }
    struct State { var mode: Mode = .accept; var bodies: [SendBody] = []; var retries = 0; var stops = 0; var stopStatus = 202; var retryStatus = 202
        var waiting: [CheckedContinuation<Void, Never>] = [] }
    private let scene: FixtureTransport
    let box = Mutex(State())
    init(scene: URL) { self.scene = FixtureTransport(directory: scene) }
    var bodies: [SendBody] { box.withLock { $0.bodies } }
    func release() { let w = box.withLock { s in defer { s.waiting = [] }; return s.waiting }; w.forEach { $0.resume() } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, request.httpMethod == "POST" else { return try await scene.send(request) }
        func answer(_ status: Int, _ json: String) -> (Data, HTTPURLResponse) {
            (Data(json.utf8), HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
        }
        switch url.path {
        case "/api/endless/send":
            let body = try JSONDecoder().decode(SendBody.self, from: request.httpBody ?? Data())
            let mode = box.withLock { s in s.bodies.append(body); return s.mode }
            switch mode {
            case .offline: throw URLError(.notConnectedToInternet)
            case .gated: await withCheckedContinuation { c in box.withLock { $0.waiting.append(c) } }
            case .accept: break
            }
            return answer(202, #"{"ok":true}"#)
        case "/api/endless/retry":
            let status = box.withLock { s in s.retries += 1; return s.retryStatus }
            return status == 202 ? answer(202, #"{"ok":true}"#) : answer(status, #"{"error":"a turn is running, or there is no message to retry"}"#)
        case "/api/endless/stop":
            let status = box.withLock { s in s.stops += 1; return s.stopStatus }
            return status == 202 ? answer(202, #"{"ok":true}"#) : answer(status, #"{"error":"no turn is running"}"#)
        default:
            return try await scene.send(request)
        }
    }
}

/// A model on the scene `chat` with `SendTransport`, its transcript in a window of the size of an iPhone 17 Pro, and a
/// composer of the model.
@MainActor
struct ChatInWindow {
    let model: AppModel
    let controller: TranscriptController
    let composer: ComposerModel
    let transport: SendTransport
    let window: UIWindow

    static func make() async throws -> ChatInWindow {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat"))
        let dir = try XCTUnwrap(Bundle.main.url(forResource: "Scenes", withExtension: nil)?.appendingPathComponent("chat"))
        let transport = SendTransport(scene: dir)
        env.transport = transport
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("send-\(UUID().uuidString).sqlite")
        let model = AppModel(environment: env)
        await model.start()
        let c = TranscriptController(model: model)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let w = UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        w.rootViewController = c
        w.makeKeyAndVisible()
        c.view.layoutIfNeeded()
        c.render()
        c.scrollToLatest(animated: false)
        try await Task.sleep(for: .milliseconds(60))
        return ChatInWindow(model: model, controller: c, composer: ComposerModel(model: model), transport: transport, window: w)
    }

    /// Waits until `condition` holds (at most 2 s).
    func until(_ condition: @MainActor () -> Bool) async {
        for _ in 0..<200 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    func close() { window.isHidden = true }
}

@MainActor
final class SendBudgetTests: XCTestCase {
    /// Spec 8: the tap on Send to the row on screen in one frame.
    func testTheRowIsOnScreenInOneFrame() async throws {
        let chat = try await ChatInWindow.make();  defer { chat.close() }
        let (c, composer, meter) = (chat.controller, chat.composer, FrameMeter())
        composer.text = "hello";  meter.reset();  meter.start()
        await composer.submit();  let framesAtCell = c.framesUntilVisible(idPrefix: "pending:")
        meter.stop()
        XCTAssertLessThanOrEqual(framesAtCell, 1)
        print("SendBudgetTests: framesUntilVisible=\(framesAtCell) ms=\(String(format: "%.2f", c.msUntilSendVisible ?? -1))")
    }

    /// Ten sends in a row, each measured.
    func testEachSendOfARowIsOnScreenInOneFrame() async throws {
        let chat = try await ChatInWindow.make();  defer { chat.close() }
        var worst = 0.0
        for n in 0..<10 {
            chat.composer.text = "message \(n)"
            await chat.composer.submit()
            XCTAssertLessThanOrEqual(chat.controller.framesUntilVisible(idPrefix: "pending:"), 1, "send \(n)")
            worst = max(worst, chat.controller.msUntilSendVisible ?? .infinity)
        }
        print("SendBudgetTests: worst of 10 sends ms=\(String(format: "%.2f", worst))")
    }
}
