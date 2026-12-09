import Foundation
import Testing
@testable import DispatchKit

@Suite struct WireTests {
    @Test func eachRowKindDecodes() throws {
        let page = try Fixture.decode(MessagesPage.self, "messages-tail.json")
        #expect(Set(page.messages.map(\.kind)) == [.user, .unii, .tool, .echo, .work, .note])
        let tool = try #require(page.messages.first { $0.kind == .tool })
        #expect(tool.text.hasPrefix("Read {"));  #expect(tool.ref != nil)
        #expect(page.messages.contains { $0.kind == .echo && $0.ref == tool.ref && $0.i > tool.i })
        #expect(page.messages.first { $0.kind == .user }?.clientId != nil)          // needs chat-client-id in the daemon
    }

    @Test func rowFactsOfTheRecordedTail() throws {
        let rows = try Fixture.decode(MessagesPage.self, "messages-tail.json").messages
        #expect(rows.map(\.i) == Array(rows.first!.i...rows.last!.i))
        #expect(rows.contains { $0.kind == .echo && $0.isError == true })
        #expect(rows.filter { $0.isError == true }.allSatisfy { $0.kind == .echo })
        let withMedia = try #require(rows.first { !$0.media.isEmpty })
        #expect(withMedia.kind == .user && withMedia.projectName == "Reports" && withMedia.project != nil)
        #expect(rows.first?.project == nil && rows.first?.projectName == nil)
        #expect(rows.contains { $0.kind == .work && $0.text.hasPrefix("[Fix login] notice: ") && $0.ref != nil })
        #expect(rows.allSatisfy { $0.createdAt > 1_700_000_000_000 })               // milliseconds
        #expect(rows.first?.id == rows.first?.i)
    }

    @Test func aRowRoundTripsAndOmitsWhatIsNotSet() throws {
        let row = ChatRow(i: 3, kind: .unii, text: "Hi", size: 2, project: nil, ref: nil, media: [], createdAt: 1, isError: nil, projectName: nil, clientId: nil)
        let json = String(decoding: try JSONEncoder().encode(row), as: UTF8.self)
        #expect(!json.contains("isError") && !json.contains("clientId"))
        #expect(try JSONDecoder().decode(ChatRow.self, from: Data(json.utf8)) == row)
    }

    @Test func thePagesAroundAndBeforeDecode() throws {
        let before = try Fixture.decode(MessagesPage.self, "messages-before.json")
        #expect(before.messages.allSatisfy { $0.i < 3 })
        let around = try Fixture.decode(MessagesPage.self, "messages-around.json")
        #expect(around.messages.contains { $0.i == 2 })
    }

    @Test func eachRecordedFrameHasADecoder() throws {
        for line in try Fixture.lines("events.jsonl") { if case .unknown(let t) = ServerEvent.decode(line) { Issue.record("no decoder for \(t)") } }
    }

    @Test func eachEventCaseIsInTheRecording() throws {
        var seen = Set<String>()
        for line in try Fixture.lines("events.jsonl") {
            switch ServerEvent.decode(line) {
            case .message: seen.insert("message")
            case .delta(.text, _): seen.insert("delta.text")
            case .delta(.thinking, _): seen.insert("delta.thinking")
            case .turn: seen.insert("turn")
            case .settings: seen.insert("settings")
            case .signedOut(let e): if !e.isEmpty { seen.insert("signedOut") }
            case .pluginData: seen.insert("pluginData")
            case .voiceState: seen.insert("voiceState")
            case .voiceSend: seen.insert("voiceSend")
            case .terminal(.created): seen.insert("created")
            case .terminal(.status): seen.insert("status")
            case .terminal(.exit): seen.insert("exit")
            case .terminal(.removed): seen.insert("removed")
            case .terminal(.tabs): seen.insert("tabs")
            case .usageLimits: seen.insert("usageLimits")
            case .pong: seen.insert("pong")
            case .unknown: break
            }
        }
        #expect(seen == ["message", "delta.text", "delta.thinking", "turn", "settings", "signedOut", "pluginData", "voiceState", "voiceSend",
                         "created", "status", "exit", "removed", "tabs", "usageLimits", "pong"])
    }

    @Test func framesCarryTheirFields() {
        #expect(ServerEvent.decode(Data(#"{"type":"endless:turn","status":"failed","error":"the turn failed"}"#.utf8)) == .turn(TurnState(status: .failed, error: "the turn failed")))
        #expect(ServerEvent.decode(Data(#"{"type":"endless:delta","kind":"text","text":"Hel"}"#.utf8)) == .delta(.text, "Hel"))
        #expect(ServerEvent.decode(Data(#"{"type":"plugin:data","id":"previews","key":"preview:1","deleted":true}"#.utf8)) == .pluginData(id: "previews", key: "preview:1", deleted: true))
        #expect(ServerEvent.decode(Data(#"{"type":"plugin:data","id":"previews","key":"preview:1"}"#.utf8)) == .pluginData(id: "previews", key: "preview:1", deleted: false))
        #expect(ServerEvent.decode(Data(#"{"type":"voice:state","id":"v1","state":"ended","reason":"hangup"}"#.utf8)) == .voiceState(id: "v1", state: .ended, reason: "hangup", error: nil))
        #expect(ServerEvent.decode(Data(#"{"type":"terminal:created","terminal":{"id":"t1","label":"x"}}"#.utf8)) == .terminal(.created(id: "t1")))
        #expect(ServerEvent.decode(Data(#"{"type":"terminal:status","terminalId":"t1","status":"working"}"#.utf8)) == .terminal(.status(id: "t1")))
        #expect(ServerEvent.decode(Data(#"{"type":"session:tabs-changed","sessionId":"p1"}"#.utf8)) == .terminal(.tabs(sessionId: "p1")))
        #expect(ServerEvent.decode(Data(#"{"type":"endless:message","message":{"i":1,"kind":"unii","text":"x","size":1,"project":null,"ref":null,"media":[],"createdAt":5}}"#.utf8))
                == .message(ChatRow(i: 1, kind: .unii, text: "x", size: 1, project: nil, ref: nil, media: [], createdAt: 5, isError: nil, projectName: nil, clientId: nil)))
    }

    @Test func aFrameThatIsNewOrBrokenIsUnknown() {
        #expect(ServerEvent.decode(Data(#"{"type":"future:thing","x":1}"#.utf8)) == .unknown(type: "future:thing"))
        #expect(ServerEvent.decode(Data("not json".utf8)) == .unknown(type: ""))
        #expect(ServerEvent.decode(Data(#"{"type":"pong"}"#.utf8)) == .pong)
        // A known type with a payload that does not fit is unknown, not a crash.
        #expect(ServerEvent.decode(Data(#"{"type":"endless:delta","kind":"sparkle","text":"x"}"#.utf8)) == .unknown(type: "endless:delta"))
        #expect(ServerEvent.decode(Data(#"{"type":"endless:message","message":{"i":"x"}}"#.utf8)) == .unknown(type: "endless:message"))
        #expect(ServerEvent.decode(Data(#"[1,2]"#.utf8)) == .unknown(type: ""))
    }

    @Test func eachInboxKindDecodes() throws {
        let page = try Fixture.decode(InboxPage.self, "inbox.json")
        #expect(Set(page.drops.map(\.kind)).isSuperset(of: [.command, .link, .code, .secret, .steps, .diff, .table, .doc, .text, .images, .files, .card]))
        #expect(try JSONDecoder().decode(InboxDrop.self, from: Fixture.patched("inbox.json", firstDropKind: "hologram")).kind == .unknown)
    }

    @Test func inboxKindFields() throws {
        let drops = try Fixture.decode(InboxPage.self, "inbox.json").drops
        func drop(_ k: InboxKind) throws -> InboxDrop { try #require(drops.first { $0.kind == k }) }
        #expect(try drop(.command).commands == ["pnpm install", "pnpm build"]);  #expect(try drop(.command).cwd == "~/work")
        #expect(try drop(.code).language == "ts")
        #expect(try drop(.secret).secret == SecretFacts(present: true, expired: false));  #expect(try drop(.secret).text == nil)
        #expect(try drop(.steps).steps == [InboxStep(text: "Open Settings", command: nil), InboxStep(text: "Add a device", command: "dispatch access")])
        #expect(try drop(.link).url == "https://example.com/report")
        #expect(try drop(.table).files.first?.type == "text/csv")
        #expect(try drop(.files).files.count == 3)
        #expect(try drop(.text).read)
        #expect(try drop(.files).files.allSatisfy { $0.url.hasPrefix("/api/inbox/drops/") })
        let unread = try Fixture.decode(InboxUnread.self, "inbox-unread.json")
        #expect(unread.total == drops.filter { !$0.read }.count)
    }

    @Test func theOtherAnswersDecode() throws {
        #expect(try Fixture.decode(WhoAmI.self, "whoami.json").kind == "owner")
        #expect(try Fixture.decode(WhoAmI.self, "whoami.json").deviceId != nil)
        #expect(try Fixture.decode(HostContext.self, "host-context.json").capabilities.contains("inbox-v1"))
        _ = try Fixture.decode(ChatState.self, "state.json");        _ = try Fixture.decode(ChatSettings.self, "settings.json")
        _ = try Fixture.decode(ProjectsPage.self, "projects.json");  _ = try Fixture.decode(VoiceStatus.self, "voice-status.json")
        _ = try Fixture.decode(UsageSummary.self, "usage-summary.json"); _ = try Fixture.decode(AccountsPage.self, "accounts.json")
    }

    @Test func theOtherAnswersHaveTheirFacts() throws {
        let caps = try Fixture.decode(HostContext.self, "host-context.json").capabilities
        #expect(Set(["apns-v1", "notify-v1", "chat-client-id"]).isSubset(of: Set(caps)))
        #expect(!(try Fixture.decode(UpdateState.self, "update.json").currentVersion.isEmpty))
        let ts = try Fixture.decode(TailscaleState.self, "tailscale.json")
        #expect(ts.hostname == "mini.tail1a2b.ts.net" && ts.online == true)
        let state = try Fixture.decode(ChatState.self, "state.json")
        #expect(state.turn == TurnState(status: .idle, error: nil))
        let settings = try Fixture.decode(ChatSettings.self, "settings.json")
        #expect(settings.harness == "claude" && settings.defaultModel == "opus" && settings.model == nil && settings.accountId == nil)
        let projects = try Fixture.decode(ProjectsPage.self, "projects.json")
        #expect(projects.projects.first?.name == "Reports")
        let thread = try #require(projects.threads.first)
        #expect(thread.state == .idle && thread.structured && thread.startedBy == "user" && thread.label == "Fix login")
        let voice = try Fixture.decode(VoiceStatus.self, "voice-status.json")
        #expect(voice.providers.first { $0.id == "realtime" } == VoiceProvider(id: "realtime", label: "OpenAI Realtime", kind: "webrtc", needsKey: "openai", keyState: "none"))
        #expect(voice.keySet == false)
        let accounts = try Fixture.decode(AccountsPage.self, "accounts.json")
        #expect(accounts.claude.first?.isCli == true && accounts.claude.first?.signedIn == nil)
        let hits = try Fixture.decode(SearchPage.self, "search.json").results
        #expect(hits.contains { $0.snippet.contains("\u{2}hosts\u{3}") })
    }

    @Test func aPaneStateThatIsNewIsIdle() throws {
        let json = #"{"id":"t","project":"p","label":"x","harness":"claude-code","state":"daydreaming","startedBy":"chat","startedAt":"2026-12-09T00:00:00Z","lastActivityAt":null,"question":null,"structured":true}"#
        #expect(try JSONDecoder().decode(PaneThread.self, from: Data(json.utf8)).state == .idle)
        let needs = json.replacingOccurrences(of: "daydreaming", with: "needs_you")
        #expect(try JSONDecoder().decode(PaneThread.self, from: Data(needs.utf8)).state == .needs_you)
    }

    /// The recording has no usage account (the isolated daemon has no login): this is the shape of limits/gauge.ts SummaryProvider.
    @Test func aUsageProviderDecodes() throws {
        let json = #"{"type":"usage-limits","warnPercent":80,"providers":[{"provider":"claude","accountId":"cli","label":"Claude","asOf":1796794792112,"windows":{"five_hour":{"usedPercent":42.5,"resetsAt":1796800000000},"seven_day":{"usedPercent":null,"resetsAt":null}}}],"paused":[]}"#
        let s = try JSONDecoder().decode(UsageSummary.self, from: Data(json.utf8))
        #expect(s.providers.first?.windows["five_hour"] == UsageWindow(usedPercent: 42.5, resetsAt: 1_796_800_000_000))
        #expect(s.providers.first?.windows["seven_day"] == UsageWindow(usedPercent: nil, resetsAt: nil))
        #expect(s.providers.first?.asOf == 1_796_794_792_112)
    }

    @Test func theSendAnswersAreRecorded() throws {
        struct Answer: Decodable { var status: Int; var body: JSONValue }
        #expect(try Fixture.decode(Answer.self, "send-accepted.json").status == 202)
        let dup = try Fixture.decode(Answer.self, "send-duplicate.json")
        #expect(dup.status == 200 && dup.body == .object(["ok": .bool(true), "duplicate": .bool(true)]))
        #expect(try Fixture.decode(Answer.self, "send-400.json").status == 400)
        #expect(try Fixture.decode(Answer.self, "stop-409.json").body == .object(["error": .string("no turn is running")]))
    }

    @Test func jsonValueRoundTrips() throws {
        let v: JSONValue = .object(["a": .array([.number(1), .string("x"), .bool(false), .null])])
        #expect(try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(v)) == v)
        #expect(v["a"]?[1] == .string("x"))
    }

    @Test func aVoiceAnswerOfThePipelineHasNoSdp() throws {
        let a = try JSONDecoder().decode(VoiceAnswer.self, from: Data(#"{"id":"v","transport":"ws","provider":"cartesia","model":"sonic-2","target":null}"#.utf8))
        #expect(a.sdp == nil && a.provider == "cartesia")
    }
}
