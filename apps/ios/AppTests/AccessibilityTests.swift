import XCTest
import SwiftUI
import UIKit
import DispatchKit
@testable import DispatchApp

/// Task 34: the layout rules at the largest text size, Reduce Motion, and what VoiceOver reads.
@MainActor
final class AccessibilityTests: XCTestCase {
    private let largest = UITraitCollection(preferredContentSizeCategory: .accessibilityExtraExtraExtraLarge)
    private let normal = UITraitCollection(preferredContentSizeCategory: .large)

    private func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil, error: Bool? = nil) -> ChatRow {
        ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: nil, ref: ref, media: [],
                createdAt: 1_796_810_400_000 + Int64(i) * 1000, isError: error, projectName: nil, clientId: nil)
    }

    /// The fold of screen 14 in small: a failed run, an edit with a figure, a read, a search.
    private func fold() throws -> Fold {
        let rows = [row(1, .tool, #"Read {"file_path":"/a/b/SearchSelect.tsx"}"#, ref: "r1"), row(2, .echo, "x\ny", ref: "r1"),
                    row(3, .tool, #"Grep {"pattern":"usage"}"#, ref: "g1"), row(4, .echo, "a.ts:1", ref: "g1"),
                    row(5, .tool, #"Bash {"command":"pnpm test"}"#, ref: "b1"), row(6, .echo, "Exit code 1\nFAIL", ref: "b1", error: true),
                    row(7, .tool, #"Edit {"file_path":"/a.swift","old_string":"a\nb\nc\nd","new_string":"x"}"#, ref: "e1"),
                    row(8, .echo, "The file was updated.", ref: "e1")]
        let nodes = Timeline.build(ConvItems.build(rows), liveText: "", liveThinking: "", calendar: .current, now: Date(), createdAt: { _ in nil })
        return try XCTUnwrap(nodes.compactMap { if case .fold(let f) = $0 { f } else { nil } }.first)
    }

    // MARK: - The fold row

    func testTheSecondLineIsOneLineWhenItsPartsFit() {
        XCTAssertEqual(FoldLayout.lines([80, 60, 70], width: 300).map(\.line), [0, 0, 0])
        XCTAssertEqual(FoldLayout.lineCount([80, 60, 70], width: 300), 1)
    }

    func testEachPartTakesItsOwnLineWhenTheyDoNotFit() {
        let l = FoldLayout.lines([180, 120, 90], width: 300)
        XCTAssertEqual(l.map(\.line), [0, 1, 2])
        XCTAssertEqual(FoldLayout.lineCount([180, 120, 90], width: 300), 3)
        // A part wider than the column wraps and takes the lines it needs.
        XCTAssertEqual(FoldLayout.lines([100, 700], width: 300).map(\.count), [1, 3])
        XCTAssertEqual(FoldLayout.lineCount([100, 700], width: 300), 4)
    }

    func testTheFoldRowKeepsItsHeightAtTheDefaultSize() throws {
        let f = try fold()
        let l = FoldLayout.make(fold: f, open: false, width: 402, traits: normal)
        XCTAssertEqual(l.metaLines, 1)
        XCTAssertEqual(l.height, FoldLayout.height(metaLines: 1, traits: normal))
    }

    func testTheFoldRowGrowsAtTheLargestSize() throws {
        let f = try fold()
        let l = FoldLayout.make(fold: f, open: false, width: 402, traits: largest)
        XCTAssertGreaterThan(l.metaLines, 1, "the badge, the figure and the icons do not fit on one line at AccessibilityXXXL")
        XCTAssertEqual(l.height, FoldLayout.height(metaLines: l.metaLines, traits: largest))
        // Each part fits in the column: no text of the second line is cut.
        let stats = foldStats(f.calls)
        let widths = FoldLayout.partWidths(badge: failedBadge(stats), meta: nil, diff: stats.diff.map(diffText), kinds: kindStack(f.calls).count, traits: largest)
        for w in widths { XCTAssertLessThanOrEqual(w, FoldLayout.textWidth(402)) }
    }

    // MARK: - The step row

    private func call(_ i: Int, _ name: String, _ input: String, result: String? = nil, error: Bool = false) -> ToolCall {
        ToolCall(id: "chat:t\(i)", i: i, name: name, input: input, result: result.map { ToolResult(text: $0, isError: error, i: i + 1) }, project: nil)
    }

    func testTheStepRowIs38AtTheDefaultSize() {
        let c = call(1, "Read", #"{"file_path":"/a/b/SearchSelect.tsx"}"#, result: "x\ny")
        let s = StepLayout.make(callID: c.id, view: describeCall(c), rail: .both, width: 402, traits: normal)
        XCTAssertEqual(s.height, 38)
        XCTAssertNil(s.stacked)
    }

    func testTheStepRowHeightIsTheScaledLinePlus16() {
        let c = call(1, "Read", #"{"file_path":"/a.ts"}"#, result: "x")
        let s = StepLayout.make(callID: c.id, view: describeCall(c), rail: .both, width: 402, traits: largest)
        let line = ceil(Theme.Text.stepTitle.font(compatibleWith: largest).lineHeight)
        XCTAssertNil(s.stacked, "a short title and its chip fit on one line")
        XCTAssertEqual(s.height, max(38, line + 16))
        XCTAssertGreaterThan(s.height, 38)
    }

    func testAChipThatDoesNotFitGoesUnderTheTitle() {
        let c = call(5, "Bash", #"{"command":"pnpm vitest run","description":"Run the account menu tests again"}"#, result: "Exit code 1\nFAIL", error: true)
        let s = StepLayout.make(callID: c.id, view: describeCall(c), rail: .both, width: 402, traits: largest)
        let st = try? XCTUnwrap(s.stacked)
        XCTAssertNotNil(st)
        guard let st else { return }
        // The title wraps at the full width: its height holds the whole text.
        let column = StepLayout.textWidth(402)
        let need = ceil(s.title.boundingRect(with: CGSize(width: column, height: 10_000), options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil).height)
        XCTAssertGreaterThanOrEqual(st.titleHeight, need)
        XCTAssertEqual(s.height, StepLayout.stackPadding * 2 + st.titleHeight + StepLayout.stackGap + st.chipLine)
        // The cell puts the chip under the title, and the icon at the title's first line (the rail follows it).
        let cell = StepRowCell(frame: CGRect(x: 0, y: 0, width: 402, height: s.height))
        cell.configure(RowLayout(height: s.height, body: .step(s)), actions: nil)
        cell.show(StepRowState(open: false, runningText: nil))
        cell.layoutIfNeeded()
        XCTAssertEqual(cell.titleFrame.width, column, accuracy: 0.5)
        XCTAssertEqual(cell.titleFrame.height, st.titleHeight, accuracy: 0.5)
        XCTAssertGreaterThan(cell.chipFrames.first?.minY ?? 0, cell.titleFrame.maxY)
        XCTAssertEqual(cell.railFrames.first?.maxY ?? 0, s.iconCenterY - Theme.Metric.stepIconBoxHeight / 2, accuracy: 0.5)
    }

    // MARK: - Reduce Motion

    func testTheSpinnerFadesWithReduceMotion() {
        defer { Motion.forcedForTests = nil }
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        Motion.forcedForTests = false
        let turning = SpinnerView(frame: CGRect(x: 0, y: 0, width: 17, height: 17))
        window.addSubview(turning)
        XCTAssertEqual(turning.motionForTests, "turn")
        Motion.forcedForTests = true
        let fading = SpinnerView(frame: CGRect(x: 0, y: 0, width: 17, height: 17))
        window.addSubview(fading)
        XCTAssertEqual(fading.motionForTests, "fade")
    }

    func testMotionCrossFadesWithReduceMotion() {
        defer { Motion.forcedForTests = nil }
        Motion.forcedForTests = true
        XCTAssertEqual(Motion.animation(.snappy(duration: 0.3)), Motion.fade)
        XCTAssertEqual(Motion.duration(0.2), 0)
        Motion.forcedForTests = false
        XCTAssertEqual(Motion.animation(.snappy(duration: 0.3)), .snappy(duration: 0.3))
    }

    // MARK: - The theme

    func testIncreaseContrastMakesDimTheNextStrongerToken() {
        XCTAssertEqual(Theme.Color.dim.resolvedColor(with: UITraitCollection(accessibilityContrast: .normal)).hex, "#5F5F67")
        XCTAssertEqual(Theme.Color.dim.resolvedColor(with: UITraitCollection(accessibilityContrast: .high)).hex, Theme.Color.sec.hex)
    }

    func testBoldTextTakesTheNextHeavierWeight() {
        XCTAssertEqual(UIFont.Weight.regular.bolder, .semibold)
        XCTAssertEqual(UIFont.Weight.medium.bolder, .bold)
        XCTAssertEqual(UIFont.Weight.semibold.bolder, .bold)
        XCTAssertEqual(UIFont.Weight.bold.bolder, .heavy)
    }

    // MARK: - VoiceOver

    func testAReplyThatEndsIsAnnouncedOnce() {
        XCTAssertEqual(ChatScreen.announcement(from: .running, to: .idle), "Chat replied")
        XCTAssertNil(ChatScreen.announcement(from: .idle, to: .idle))
        XCTAssertNil(ChatScreen.announcement(from: .idle, to: .running))
        XCTAssertNil(ChatScreen.announcement(from: .running, to: .failed))
    }

    func testADiffLineSaysAddedOrRemoved() {
        let m = MonoLines.diff(file: "a.swift", lines: [DiffLine(kind: .add, text: "let x = 1"), DiffLine(kind: .del, text: "let x = 0")], width: 300, more: 0)
        XCTAssertEqual(m.lines.map(\.text), ["+ let x = 1", "\u{2212} let x = 0"])            // the sign in the visible column
        XCTAssertTrue(m.spoken.contains("added: let x = 1"), m.spoken)
        XCTAssertTrue(m.spoken.contains("removed: let x = 0"), m.spoken)
    }

    func testAReplyIsOneElementWithCopyAndItsLinks() {
        let text = "Run it:\n\n```bash\n./bin/dispatch access\n```\n\nSee [the guide](https://example.com/guide)."
        let l = RowSizer.layout(for: .item(.reply(i: 1, text: text, media: [])), width: 402)
        let cell = ReplyCell(frame: CGRect(x: 0, y: 0, width: 402, height: l.height))
        cell.configure(l, actions: nil)
        cell.layoutIfNeeded()
        XCTAssertTrue(cell.isAccessibilityElement)
        let label = cell.accessibilityLabel ?? ""
        XCTAssertTrue(label.hasPrefix("Run it:"), label)
        XCTAssertTrue(label.contains("Code, bash. ./bin/dispatch access"), label)
        XCTAssertTrue(label.contains("See the guide."), label)
        let names = (cell.accessibilityCustomActions ?? []).map(\.name)
        XCTAssertTrue(names.contains("Copy"), "\(names)")
        XCTAssertTrue(names.contains("Open the guide"), "\(names)")
    }

    func testAUserBubbleReadsYou() {
        let u = UserItem(i: 1, text: "Notify me when it is done.", projectName: nil, voice: false, images: [], files: [], clientId: nil)
        let l = RowSizer.layout(for: .item(.user(u)), width: 402)
        let cell = UserBubbleCell(frame: CGRect(x: 0, y: 0, width: 402, height: l.height))
        cell.configure(l, actions: nil)
        XCTAssertTrue(cell.isAccessibilityElement)
        XCTAssertEqual(cell.accessibilityLabel, "You: Notify me when it is done.")
    }

    func testTheLiveReplyIsNotReadPieceByPiece() {
        let cell = LiveBubbleCell(frame: CGRect(x: 0, y: 0, width: 402, height: 80))
        XCTAssertTrue(cell.isAccessibilityElement)
        XCTAssertEqual(cell.accessibilityLabel, "Chat is replying")
        XCTAssertFalse(cell.accessibilityTraits.contains(.updatesFrequently))
    }

    func testTheStatusDotHasWords() {
        XCTAssertEqual(StatusDot.words(.connected(mac: "Mac mini")), "Connected")
        XCTAssertEqual(StatusDot.words(.unreachable(mac: "Mac mini", .noAnswer)), "Not connected")
    }
}
