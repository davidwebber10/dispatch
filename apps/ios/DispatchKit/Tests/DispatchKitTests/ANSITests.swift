import Testing
@testable import DispatchKit

/// Review D11e: the shelf shows a terminal's output with no escape codes.
@Suite struct ANSITests {
    @Test func theCodesGoAndTheTextStays() {
        #expect(ANSI.strip("plain ünïcode 漢") == "plain ünïcode 漢")
        #expect(ANSI.strip("\u{1B}[1;31mFAIL\u{1B}[0m ok") == "FAIL ok")
        #expect(ANSI.strip("\u{1B}]8;;https://x\u{07}link\u{1B}]8;;\u{1B}\\ end") == "link end")
        #expect(ANSI.strip("a\u{1B}[2Kb\u{1B}(Bc\u{1B}7d") == "abcd")
        #expect(ANSI.strip("cut \u{1B}[3") == "cut ")
        #expect(ANSI.strip("cut \u{1B}") == "cut ")
    }
}
