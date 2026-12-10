import XCTest
import UIKit
import Synchronization
import DispatchKit
@testable import DispatchApp

final class MarkdownRendererTests: XCTestCase {
    func testBlocks() {
        let b = MarkdownRenderer.blocks("Make a **code**.\n\n```bash\n./bin/dispatch access --link\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |")
        XCTAssertEqual(b.count, 3)
        guard case .text(let s) = b[0], case .code(let lang, let code) = b[1], case .table(let h, let rows) = b[2] else { return XCTFail() }
        XCTAssertEqual(s.string, "Make a code.");  XCTAssertEqual(lang, "bash");  XCTAssertEqual(code, "./bin/dispatch access --link");  XCTAssertEqual(h, ["a", "b"]);  XCTAssertEqual(rows, [["1", "2"]])
        let bold = s.attributes(at: 7, effectiveRange: nil)
        XCTAssertEqual((bold[.foregroundColor] as? UIColor)?.hex, "#EFEFF2")
    }

    /// The live bubble gives text that is cut at any place.
    func testHalfWrittenMarkdownDoesNotBreak() {
        for cut in ["```bash\n./bin", "| a | b |\n|--", "**bo", "1. ", "[link](http://"] { XCTAssertFalse(MarkdownRenderer.blocks(cut).isEmpty, cut) }
    }

    func testParagraphsListsAndHeadingsJoinIntoOneTextBlock() {
        let b = MarkdownRenderer.blocks("## Title\n\nThe menu is done.\n\n1. One\n2. Two\n\nEnd.")
        XCTAssertEqual(b.count, 1)
        guard case .text(let s) = b[0] else { return XCTFail() }
        XCTAssertEqual(s.string, "Title\nThe menu is done.\n1\tOne\n2\tTwo\nEnd.")
        let number = s.attributes(at: (s.string as NSString).range(of: "1\t").location, effectiveRange: nil)
        XCTAssertEqual((number[.foregroundColor] as? UIColor)?.hex, Theme.Color.accent.hex)
    }

    func testInlineCodeAndLinks() {
        guard case .text(let s) = MarkdownRenderer.blocks("Run `pnpm test` or see [the docs](https://example.com).")[0] else { return XCTFail() }
        let code = s.attributes(at: (s.string as NSString).range(of: "pnpm").location, effectiveRange: nil)
        XCTAssertEqual((code[.font] as? UIFont)?.fontDescriptor.symbolicTraits.contains(.traitMonoSpace), true)
        XCTAssertNotNil(code[.backgroundColor])
        let link = s.attributes(at: (s.string as NSString).range(of: "the docs").location, effectiveRange: nil)
        XCTAssertEqual(link[.link] as? URL, URL(string: "https://example.com"))
    }

    /// Inline code that starts near the end of a line: no line has a code box with no code text in it (the box of the
    /// padding alone at the end of a line, the code on the next line). Each width from 200 to 400 pt is laid out as the
    /// text view lays it out (TextKit 1, no line fragment padding).
    func testInlineCodeThatWrapsLeavesNoEmptyBox() {
        let md = "The list shows the Dispatch threads that Chat started (`startedBy === 'chat'`). A tap on a row opens the thread page, and `bin/dispatch` runs."
        guard case .text(let s)? = MarkdownRenderer.blocks(md).first else { return XCTFail() }
        let blank = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{2060}\u{FEFF}"))
        var empty: [String] = []
        for width in 200...400 {
            let storage = NSTextStorage(attributedString: s)
            let manager = NSLayoutManager()
            let container = NSTextContainer(size: CGSize(width: CGFloat(width), height: .greatestFiniteMagnitude))
            container.lineFragmentPadding = 0
            manager.addTextContainer(container)
            storage.addLayoutManager(manager)
            manager.ensureLayout(for: container)
            manager.enumerateLineFragments(forGlyphRange: NSRange(location: 0, length: manager.numberOfGlyphs)) { _, _, _, glyphs, _ in
                let chars = manager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
                storage.enumerateAttribute(.backgroundColor, in: chars) { value, range, _ in
                    guard value != nil else { return }
                    let text = (storage.string as NSString).substring(with: range)
                    if text.trimmingCharacters(in: blank).isEmpty { empty.append("\(width) pt: \((storage.string as NSString).substring(with: chars).debugDescription)") }
                }
            }
        }
        XCTAssertEqual(empty, [], "a code box with no code text at the end of a line")
    }

    func testARuleAndAnEmptyText() {
        XCTAssertEqual(MarkdownRenderer.blocks("a\n\n---\n\nb").count, 3)
        XCTAssertTrue(MarkdownRenderer.blocks("").isEmpty)
    }

    /// The measured height of a text block is the height that the text view draws.
    func testTheMeasuredHeightIsTheDrawnHeight() {
        guard case .text(let s) = MarkdownRenderer.blocks("The menu is done. **Two things are left:** a test of Grok usage with a second account, and the release note for 4.22.0.\n\n1. One\n2. Two")[0] else { return XCTFail() }
        let width: CGFloat = 362
        let measured = RowMeasurer().height(of: s, width: width)
        let view = TranscriptTextView()
        view.attributedText = s
        let fitted = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        XCTAssertEqual(measured, ceil(fitted), accuracy: 1)
    }

    /// Review D1: `Document(parsing:)` uses the stack for each level of nesting (75 quote levels end a 512 KB stack).
    /// A deep text gives blocks (plain text is good) and no crash, on a thread with the stack of a worker.
    func testDeepNestingDoesNotEndTheApp() {
        let texts = [
            String(repeating: "> ", count: 75) + "x",
            String(repeating: "> ", count: 500) + "x",
            (0..<75).map { String(repeating: "  ", count: $0) + "- a" }.joined(separator: "\n"),
            String(repeating: "- ", count: 75) + "x",
            (0..<80).map { k in String(repeating: k % 2 == 0 ? "> " : "- ", count: 1) }.joined() + "x",
            "Fine text\n\n" + (0..<60).map { k in String(repeating: "  ", count: k) + (k % 3 == 0 ? "> " : "1. ") + "a" }.joined(separator: "\n"),
        ]
        for text in texts {
            let done = expectation(description: "parsed")
            let count = Mutex(0)
            let t = Thread { let n = MarkdownRenderer.blocks(text).count; count.withLock { $0 = n }; done.fulfill() }
            t.stackSize = 512 * 1024
            t.start()
            wait(for: [done], timeout: 5)
            XCTAssertGreaterThan(count.withLock { $0 }, 0, String(text.prefix(40)))
        }
        // A text of normal depth keeps its Markdown.
        guard case .text(let s)? = MarkdownRenderer.blocks("> > quoted **bold**").first else { return XCTFail() }
        XCTAssertEqual(s.string, "quoted bold")
    }

    /// Review D3: the highlight of a code block runs on the main thread (a new row, the live bubble). Whatever the text,
    /// it takes under 20 ms (a debug build) for each language that the highlighter knows.
    func testTheHighlightIsLinearForEachLanguage() {
        let hostile: [String] = [
            String(repeating: "\n", count: 10_000) + "=x",                 // `^\s*` ran over the blank lines from each line start
            String(repeating: "\n", count: 19_990) + "=x",
            String(repeating: "`\\", count: 9_990),                         // backticks that never close, each escaped
            "\"" + String(repeating: "\\\\", count: 9_990),                   // one string that never closes
            String(repeating: "\"\\", count: 9_990),
            String(repeating: "'\\", count: 9_990),
            String(repeating: "\"k\": true, \n", count: 1_600),               // a string and a keyword on each line
            String(repeating: "echo done && cd /tmp\n", count: 900),
            String(repeating: "$ ", count: 9_990) + "x",
            String(repeating: " ", count: 19_990) + "x",
            String(repeating: "a", count: 19_990),
            String(repeating: "`a\n", count: 6_600),
            String(repeating: "\"\"", count: 9_990),
            String(repeating: "\"k\": true, \n", count: 8_300),               // 100,000 characters: plain mono
            String(repeating: "\n", count: 29_000) + "=x",
        ]
        for lang in ["bash", "sh", "js", "ts", "tsx", "swift", "json"] {
            for code in hostile {
                let t = CACurrentMediaTime()
                _ = MarkdownRenderer.highlight(code, language: lang)
                let ms = (CACurrentMediaTime() - t) * 1000
                XCTAssertLessThan(ms, 20, "\(lang), \(code.utf16.count) characters, starts \(String(code.prefix(8)).debugDescription): \(Int(ms)) ms")
            }
        }
    }

    /// The colours of the highlight: the command of a shell line, strings, and keywords outside strings.
    func testTheHighlightColours() {
        func colour(_ s: NSAttributedString, _ word: String, from: Int = 0) -> String? {
            let r = (s.string as NSString).range(of: word, range: NSRange(location: from, length: s.length - from))
            return (s.attribute(.foregroundColor, at: r.location, effectiveRange: nil) as? UIColor)?.hex
        }
        let sh = MarkdownRenderer.highlight("  $ pnpm test \"if x\"\nFOO=1 make\nif true; then echo 'a\\'b'; fi", language: "bash")
        XCTAssertEqual(colour(sh, "pnpm"), Theme.Color.accent.hex)
        XCTAssertEqual(colour(sh, "\"if x\""), Theme.Color.syntaxString.hex)
        XCTAssertEqual(colour(sh, "if x"), Theme.Color.syntaxString.hex, "a keyword in a string keeps the string's colour")
        XCTAssertEqual(colour(sh, "FOO"), Theme.Color.text.hex, "an assignment is not a command")
        XCTAssertEqual(colour(sh, "if true"), Theme.Color.syntaxKeyword.hex)
        XCTAssertEqual(colour(sh, "echo"), Theme.Color.syntaxKeyword.hex)
        XCTAssertEqual(colour(sh, "'a\\'b'"), Theme.Color.syntaxString.hex)
        let js = MarkdownRenderer.highlight("const a = `x\n${y}` // classy\nlet b = \"open", language: "ts")
        XCTAssertEqual(colour(js, "const"), Theme.Color.syntaxKeyword.hex)
        XCTAssertEqual(colour(js, "${y}"), Theme.Color.syntaxString.hex, "a backtick string crosses lines")
        XCTAssertEqual(colour(js, "classy"), Theme.Color.text.hex, "a keyword inside a word is no keyword")
        XCTAssertEqual(colour(js, "\"open"), Theme.Color.text.hex, "a string with no end is no string")
        XCTAssertEqual(colour(js, "let"), Theme.Color.syntaxKeyword.hex)
        let plain = MarkdownRenderer.highlight("true", language: "python")
        XCTAssertEqual(colour(plain, "true"), Theme.Color.text.hex)
    }

    /// Review D6: a reply (or an Inbox doc) can hold a link to any scheme. Only http, https and mailto become links; any
    /// other target shows as the link's text with the target in parentheses, and opens nothing.
    func testOnlyWebLinksAreLinks() {
        let cases: [(String, Bool)] = [
            ("[a](https://example.com)", true), ("[a](HTTP://example.com/x)", true), ("[a](mailto:owner@example.com)", true),
            ("[a](javascript:alert(1))", false), ("[a](file:///etc/passwd)", false), ("[a](shortcuts://run-shortcut?name=x)", false),
            ("[a](tel:+15551234)", false), ("[a](dispatch://pair?code=1)", false), ("[a](docs/page.md)", false), ("[a](//example.com)", false),
            ("<https://example.com>", true), ("<sms:+15551234>", false),
        ]
        for (md, want) in cases {
            var found = false
            for case .text(let s) in MarkdownRenderer.blocks(md) {
                s.enumerateAttribute(.link, in: NSRange(location: 0, length: s.length)) { v, _, _ in if v != nil { found = true } }
            }
            XCTAssertEqual(found, want, md)
        }
        guard case .text(let s)? = MarkdownRenderer.blocks("Run [Docs](shortcuts://run-shortcut?name=x) now.").first else { return XCTFail() }
        XCTAssertEqual(s.string, "Run Docs (shortcuts://run-shortcut?name=x) now.")
    }

    /// The text view opens a link only through the one function that checks the scheme again.
    func testTheTextViewOpensOnlyWebLinks() {
        XCTAssertTrue(LinkPolicy.allows(URL(string: "https://example.com")!))
        XCTAssertTrue(LinkPolicy.allows(URL(string: "MAILTO:a@b.c")!))
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "shortcuts://x", "tel:1", "docs/a.md", "//example.com"] {
            XCTAssertFalse(LinkPolicy.allows(URL(string: bad)!), bad)
        }
        let v = TranscriptTextView()
        XCTAssertTrue(v.delegate === v, "the text view is its own delegate")
        // The delegate's action for a link (a tap): none for a scheme that is not on the list.
        XCTAssertNil(v.linkAction(URL(string: "tel:1")!))
        XCTAssertNotNil(v.linkAction(URL(string: "https://example.com")!))
    }

    /// Review D11g: VoiceOver reads a row as one text, so each link of the row is a custom action ("Open <link>").
    /// A target that may not open (D6) gives no action.
    func testEachLinkOfARowIsAVoiceOverAction() throws {
        let v = TranscriptTextView()
        guard case .text(let s)? = MarkdownRenderer.blocks("See [the docs](https://example.com/docs), [mail](mailto:a@b.c) and [x](tel:1).").first else { return XCTFail() }
        v.attributedText = s
        let actions = try XCTUnwrap(v.accessibilityCustomActions)
        XCTAssertEqual(actions.map { $0.name }, ["Open the docs", "Open mail"])
        XCTAssertNil(TranscriptTextView().accessibilityCustomActions.flatMap { $0.isEmpty ? nil : $0 })
    }

    /// The Copy of a code block puts the whole code (also the part that is scrolled away) on the pasteboard.
    @MainActor func testCopyPutsTheCodeOnThePasteboard() throws {
        let code = CodeLayout.make(language: "bash", raw: "./bin/dispatch access --link mini.tail1a2b.ts.net", measurer: RowMeasurer())
        let v = CodeBlockView(frame: CGRect(x: 0, y: 0, width: 200, height: code.height))
        v.configure(code)
        v.layoutIfNeeded()
        UIPasteboard.general.string = ""
        let button = try XCTUnwrap(v.subviews.flatMap(\.subviews).compactMap { $0 as? UIButton }.first)
        XCTAssertEqual(button.accessibilityLabel, "Copy")
        button.sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(UIPasteboard.general.string, "./bin/dispatch access --link mini.tail1a2b.ts.net")
        XCTAssertEqual(button.accessibilityLabel, "Copied")
    }
}
