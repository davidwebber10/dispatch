import Testing
@testable import DispatchKit

/// The marks of a search snippet: `\u{2}` opens a hit and `\u{3}` closes it (the daemon's FTS snippet).
struct SearchSnippetTests {
    @Test func snippetParts() {
        let p = SearchSnippet.parts("run the \u{2}menu\u{3} tests")
        #expect(p.map(\.text) == ["run the ", "menu", " tests"]);  #expect(p.map(\.hit) == [false, true, false])
        #expect(SearchSnippet.parts("no mark").map(\.hit) == [false]);  #expect(SearchSnippet.parts("open \u{2}only").map(\.text).joined() == "open only")
    }

    @Test func twoHitsAndEdges() {
        let p = SearchSnippet.parts("\u{2}pair\u{3} a \u{2}phone\u{3}")
        #expect(p.map(\.text) == ["pair", " a ", "phone"]);  #expect(p.map(\.hit) == [true, false, true])
        #expect(SearchSnippet.parts("").isEmpty)
        #expect(SearchSnippet.parts("a \u{3}b").map(\.text).joined() == "a b")          // a close with no open is dropped
        #expect(SearchSnippet.parts("open \u{2}only").map(\.hit) == [false, true])
    }
}
