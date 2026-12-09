import XCTest
import UIKit
import DispatchKit
@testable import DispatchApp

/// The second line of the fold row, as the web client draws it (`toolLookViews.tsx`): the edit figure in one green
/// (`C_ADD`), and the failed badge before the meta text while the fold runs.
@MainActor
final class FoldRowCellTests: XCTestCase {
    private func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil, error: Bool? = nil) -> ChatRow {
        ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: nil, ref: ref, media: [],
                createdAt: 1_796_810_400_000 + Int64(i) * 1000, isError: error, projectName: nil, clientId: nil)
    }

    private func fold(_ rows: [ChatRow]) throws -> Fold {
        let nodes = Timeline.build(ConvItems.build(rows), liveText: "", liveThinking: "", calendar: .current, now: Date(), createdAt: { _ in nil })
        return try XCTUnwrap(nodes.compactMap { if case .fold(let f) = $0 { f } else { nil } }.first)
    }

    private func cell(_ s: FoldRowState) -> FoldRowCell {
        let c = FoldRowCell(frame: CGRect(x: 0, y: 0, width: 402, height: 59))
        c.show(s)
        c.layoutIfNeeded()
        return c
    }

    /// D11a: "+16 −4" is one green, as `C_ADD` of the web client (no red for the removed lines).
    func testBothFiguresOfTheEditAreGreen() throws {
        let f = try fold([row(1, .tool, #"Edit {"file_path":"/a.swift","old_string":"a\nb\nc\nd","new_string":"x"}"#, ref: "e1"),
                          row(2, .echo, "The file was updated.", ref: "e1")])
        let s = FoldRowState.make(fold: f, open: false, turn: .idle, seconds: nil)
        XCTAssertNotNil(s.diff)
        let colors = cell(s).diffColorsForTests
        XCTAssertEqual(colors.add, Theme.Color.addText)
        XCTAssertEqual(colors.del, Theme.Color.addText)
    }

    /// D11b: a fold that runs and has a failed call shows the badge, then the meta text after it.
    func testTheFailedBadgeShowsWhileTheFoldRuns() throws {
        let f = try fold([row(1, .tool, #"Bash {"command":"pnpm test"}"#, ref: "b1"), row(2, .echo, "Exit code 1\nFAIL", ref: "b1", error: true),
                          row(3, .tool, #"Bash {"command":"pnpm test again"}"#, ref: "b3")])
        let s = FoldRowState.make(fold: f, open: false, turn: .running, seconds: 12)
        XCTAssertTrue(s.running);  XCTAssertNotNil(s.badge)
        let c = cell(s)
        let badge = try XCTUnwrap(c.badgeFrameForTests, "the badge shows while the fold runs")
        XCTAssertLessThanOrEqual(badge.maxX, c.metaTextFrameForTests.minX, "the badge comes before the meta text")
        XCTAssertEqual(badge.minY, c.metaTextFrameForTests.minY, accuracy: 0.5)
        // Settled, the badge stays, with no meta text.
        let done = cell(FoldRowState.make(fold: f, open: false, turn: .idle, seconds: 12))
        XCTAssertNotNil(done.badgeFrameForTests)
    }
}
