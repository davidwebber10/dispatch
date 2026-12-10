import Foundation
import Testing
@testable import DispatchKit

/// A drop of a kind, with the fields that a test names.
func drop(_ kind: InboxKind, id: String = "d1", note: String? = nil, commands: [String]? = nil, url: String? = nil, text: String? = nil,
          files: Int = 0, read: Bool = false, createdAt: String = "2026-12-09T09:38:00.000Z", title: String = "A drop") -> InboxDrop {
    InboxDrop(id: id, threadId: "t1", threadTitle: "iOS build", projectId: "p1", projectName: "Dispatch", title: title, note: note, kind: kind,
              createdAt: createdAt, read: read,
              files: (0..<files).map { InboxFile(id: "f\($0)", name: "f\($0).png", size: 1, type: "image/png", url: "/api/inbox/drops/\(id)/files/f\($0)") },
              text: text, url: url, commands: commands, cwd: nil, language: nil, steps: nil,
              secret: kind == .secret ? SecretFacts(present: true, expired: false) : nil)
}

@Suite struct InboxPreviewTests {
    @Test func previewLines() {
        #expect(InboxPreview.line(drop(.secret, note: "the prod key")) == "A secret. Open it to see it")
        #expect(InboxPreview.line(drop(.command, note: "Two commands, in order", commands: ["a", "b"])) == "Two commands, in order")
        #expect(InboxPreview.line(drop(.command, commands: ["a", "b"])) == "2 commands")
        #expect(InboxPreview.line(drop(.link, url: "https://github.com/releases/v4.21.0")) == "github.com › releases › v4.21.0")
        #expect(InboxPreview.icon(.diff) == .gitDiff);  #expect(InboxPreview.icon(.unknown) == .tray)
    }

    @Test func theOtherKindsAndAnEmptyNote() {
        #expect(InboxPreview.line(drop(.command, commands: ["a"])) == "1 command")
        #expect(InboxPreview.line(drop(.images, files: 4)) == "4 images")
        #expect(InboxPreview.line(drop(.files, files: 3)) == "3 files")
        #expect(InboxPreview.line(drop(.text, note: "  ", text: "\nFirst line\nSecond")) == "First line")
        #expect(InboxPreview.line(drop(.unknown, text: "From a newer daemon")) == "From a newer daemon")
        #expect(InboxPreview.line(drop(.link, url: "https://example.com/")) == "example.com")
        #expect(InboxPreview.line(drop(.link, url: "not a url")) == "not a url")
    }

    @Test func eachKindHasItsIcon() {
        let want: [InboxKind: IconName] = [.command: .terminal, .link: .link, .code: .fileText, .secret: .key, .steps: .listNumbers, .diff: .gitDiff,
                                           .table: .table, .doc: .fileText, .text: .textAlignLeft, .images: .image, .files: .files, .card: .cards, .unknown: .tray]
        for (k, i) in want { #expect(InboxPreview.icon(k) == i, "\(k)") }
    }

    @Test func theTimeOfARow() throws {
        var cal = Calendar(identifier: .gregorian);  cal.timeZone = try #require(TimeZone(identifier: "UTC"))
        let now = try #require(ISO8601DateFormatter().date(from: "2026-12-09T10:00:00Z"))    // a Wednesday
        #expect(InboxPreview.time("2026-12-09T09:38:12.431Z", now: now, calendar: cal) == "9:38")
        #expect(InboxPreview.time("2026-12-07T08:00:00Z", now: now, calendar: cal) == "Mon")
        #expect(InboxPreview.time("2026-12-03T12:00:00.000Z", now: now, calendar: cal) == "Thu")
        // Seven days ago is the same weekday as today: the date, not "Wed".
        #expect(InboxPreview.time("2026-12-02T12:00:00.000Z", now: now, calendar: cal) == "2 Dec")
        #expect(InboxPreview.time("not a time", now: now, calendar: cal) == "")
    }
}
