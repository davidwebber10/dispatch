import XCTest
import UIKit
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
