import XCTest
import SwiftUI
import DispatchKit
@testable import DispatchApp

/// A command with hidden characters (review G8): the screen shows marks, Copy gives the exact text.
@MainActor
final class HiddenTextTests: XCTestCase {
    func testTheScreenShowsAMarkForEachHiddenCharacter() {
        let shown = String(HiddenText.attributed("echo \u{202E}hi\u{200B}", color: Theme.Color.accent).characters)
        XCTAssertEqual(shown, "echo <U+202E>hi<U+200B>")
    }

    func testANewlineShowsAMarkAndTheNextLineIsIndented() {
        let shown = String(HiddenText.attributed("make\ntest", color: Theme.Color.accent).characters)
        XCTAssertEqual(shown, "make\u{21B5}\n  test")
    }

    func testTheMarkHasTheWarnColour() {
        let a = HiddenText.attributed("a\u{202E}b", color: Theme.Color.accent)
        let mark = a.runs.first { String(a[$0.range].characters) == "<U+202E>" }
        XCTAssertEqual(mark?.foregroundColor, Theme.Color.itemHiddenMark.swiftUI)
    }

    func testCopyGivesTheExactText() async {
        let command = "rm -rf \u{202E}fdp.exe\nls"
        let copied = await CopyPill(text: command).copy()
        XCTAssertTrue(copied)
        XCTAssertEqual(UIPasteboard.general.string, command)
    }
}
