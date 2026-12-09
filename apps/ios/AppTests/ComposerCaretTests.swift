import XCTest
import SwiftUI
import UIKit
import DispatchKit
@testable import DispatchApp

/// Security review 2, B7: a key in the middle of a draft keeps the caret where the owner put it.
@MainActor final class ComposerCaretTests: XCTestCase {
    @Observable final class Box { var text: String; init(_ t: String) { text = t } }

    private struct Host: View {
        @Bindable var box: Box
        var body: some View { GrowingTextView(text: $box.text).frame(width: 300) }
    }

    private var window: UIWindow?

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    /// A `GrowingTextView` on screen, with the binding of `box`, and its text view first responder.
    private func host(_ box: Box) async throws -> ComposerTextView {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let w = UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 390, height: 300)
        w.rootViewController = UIHostingController(rootView: Host(box: box))
        w.makeKeyAndVisible()
        window = w
        await settle()
        let v = try XCTUnwrap(find(w))
        XCTAssertTrue(v.becomeFirstResponder())
        await settle()
        return v
    }

    private func find(_ view: UIView) -> ComposerTextView? {
        if let v = view as? ComposerTextView { return v }
        for s in view.subviews { if let v = find(s) { return v } }
        return nil
    }

    /// Lets SwiftUI run its update (the binding's write after a key) and lay out.
    private func settle() async {
        for _ in 0..<5 {
            window?.layoutIfNeeded()
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    func testAKeyInTheMiddleKeepsTheCaretThere() async throws {
        let box = Box("Compare this screen with the plan")
        let v = try await host(box)
        v.selectedRange = NSRange(location: 8, length: 0)
        v.insertText("X")
        await settle()
        XCTAssertEqual(box.text, "Compare Xthis screen with the plan")
        XCTAssertEqual(v.selectedRange, NSRange(location: 9, length: 0), "the caret moved after the first key")
        v.insertText("Y")
        await settle()
        XCTAssertEqual(box.text, "Compare XYthis screen with the plan")
        XCTAssertEqual(v.selectedRange, NSRange(location: 10, length: 0))
    }

    /// The evidence of 2026-12-09: after the first key, `updateUIView` ran with the model's text of BEFORE the key
    /// (view 34 characters, model 33), then with the new text; each set put the caret at the end.
    func testTheEchoOfTheOldTextKeepsTheCaret() {
        let box = Box("Compare this screen with the plan")
        let c = GrowingTextView.Coordinator(text: Binding(get: { box.text }, set: { box.text = $0 }))
        let v = ComposerTextView()
        v.delegate = c
        c.apply(box.text, to: v)
        v.selectedRange = NSRange(location: 8, length: 0)
        v.insertText("X")
        c.apply("Compare this screen with the plan", to: v)      // the old text, from an update of before the key
        c.apply(box.text, to: v)                                  // the new text
        XCTAssertEqual(v.text, "Compare Xthis screen with the plan")
        XCTAssertEqual(v.selectedRange, NSRange(location: 9, length: 0), "the caret moved after the first key")
        v.insertText("Y")
        c.apply("Compare Xthis screen with the plan", to: v)
        c.apply(box.text, to: v)
        XCTAssertEqual(box.text, "Compare XYthis screen with the plan")
        XCTAssertEqual(v.selectedRange, NSRange(location: 10, length: 0))
        c.apply("/model", to: v)                                  // a new text from the model: the caret at the end
        XCTAssertEqual(v.text, "/model")
        XCTAssertEqual(v.selectedRange, NSRange(location: 6, length: 0))
    }

    /// While an input method composes (marked text), the model's text is never assigned.
    func testNoSetWhileTextIsMarked() {
        let box = Box("Compare this screen with the plan")
        let c = GrowingTextView.Coordinator(text: Binding(get: { box.text }, set: { box.text = $0 }))
        let v = ComposerTextView()
        v.delegate = c
        c.apply(box.text, to: v)
        v.selectedRange = NSRange(location: 8, length: 0)
        v.setMarkedText("に", selectedRange: NSRange(location: 1, length: 0))
        c.apply("Compare this screen with the plan", to: v)      // the old echo
        c.apply("", to: v)                                        // even a new text waits for the end of the marked text
        XCTAssertNotNil(v.markedTextRange, "the marked text was lost")
        XCTAssertEqual(v.selectedRange, NSRange(location: 9, length: 0))
    }

    func testANewTextFromTheModelPutsTheCaretAtTheEnd() async throws {
        let box = Box("Compare this screen with the plan")
        let v = try await host(box)
        v.selectedRange = NSRange(location: 3, length: 0)
        box.text = "/model"                                    // a picked slash command
        await settle()
        XCTAssertEqual(v.text, "/model")
        XCTAssertEqual(v.selectedRange, NSRange(location: 6, length: 0))
        box.text = ""                                          // a send clears the field
        await settle()
        XCTAssertEqual(v.text, "")
        XCTAssertEqual(v.selectedRange, NSRange(location: 0, length: 0))
    }

    /// The real composer bar and its model (the draft's save 300 ms after a key, the attachments of the demo).
    func testTheComposerBarKeepsTheCaret() async throws {
        let api = ComposerFakeAPI()
        let cache = try ChatCache(url: composerCacheURL())
        let m = ComposerModel(chat: ChatStore(api: api, cache: cache), api: api, cache: cache)
        m.add(data: Data("%PDF-1.4\n".utf8), name: "q4-plan.pdf", mediaType: "application/pdf")
        m.text = "Compare this screen with the plan"
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let w = UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 390, height: 400)
        w.rootViewController = UIHostingController(rootView: ComposerView(composer: m, menuOpen: false, onPlus: {}, onModel: {}))
        w.makeKeyAndVisible()
        window = w
        await settle()
        let v = try XCTUnwrap(find(w))
        XCTAssertTrue(v.becomeFirstResponder())
        await settle()
        v.selectedRange = NSRange(location: 0, length: 0)
        for (i, k) in ["T", "w", "o", " "].enumerated() {
            v.insertText(k)
            await settle()
            XCTAssertEqual(v.selectedRange, NSRange(location: i + 1, length: 0), "after \(k)")
        }
        try await Task.sleep(for: .milliseconds(400))          // the draft's save
        await settle()
        XCTAssertEqual(m.text, "Two Compare this screen with the plan")
        XCTAssertEqual(v.selectedRange, NSRange(location: 4, length: 0))
    }

    /// An input method that composes (marked text): the model's echo of the same text never assigns the text.
    func testMarkedTextIsNotReplaced() async throws {
        let box = Box("Compare this screen with the plan")
        let v = try await host(box)
        v.selectedRange = NSRange(location: 8, length: 0)
        v.setMarkedText("に", selectedRange: NSRange(location: 1, length: 0))
        await settle()
        XCTAssertNotNil(v.markedTextRange, "the marked text was lost")
        XCTAssertEqual(v.selectedRange, NSRange(location: 9, length: 0))
        v.unmarkText()
        await settle()
        XCTAssertEqual(box.text, "Compare にthis screen with the plan")
    }
}
