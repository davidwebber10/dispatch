import Foundation
import Testing
@testable import DispatchKit

@MainActor @Suite struct ChatStoreTests {
    @Test func openFromCacheNeedsNoNetwork() throws { let s = store(api: NeverAPI(), cached: rows(1...80));  s.openFromCache();  #expect(s.rows.map(\.i) == Array(21...80)) }

    @Test func loadTailTakesThePageTheStateAndTheSettingsAndCachesThem() async throws {
        let api = FakeAPI(tail: rows(1...100), turn: .init(status: .running, error: nil), settings: FakeAPI.settings(model: "sonnet"))
        let cache = try ChatCache(url: tmp())
        let s = ChatStore(api: api, cache: cache)
        await s.loadTail()
        #expect(s.rows.map(\.i) == Array(41...100));  #expect(s.hasMore);  #expect(s.atTail)
        #expect(s.turn.status == .running);  #expect(s.settings?.model == "sonnet")
        #expect(cache.tail(limit: 60).map(\.i) == Array(41...100))
        #expect(api.messageCalls.first?.limit == 60)
    }

    @Test func appendsABroadcastMessageAtTheTailOnce() {
        let s = store()
        s.apply(.message(row(0, .user, "m0")));  s.apply(.message(row(0, .user, "m0")))
        #expect(s.rows.map(\.i) == [0])
    }

    @Test func aReplyRowReplacesTheLiveText() {
        let s = store();  s.apply(.turn(.init(status: .running, error: nil)));  s.apply(.delta(.thinking, "hm"));  s.apply(.delta(.text, "Hel"));  s.apply(.delta(.text, "lo"))
        #expect(s.liveText == "Hello");  #expect(s.liveThinking == "hm")
        s.apply(.message(row(7, .unii, "Hello")));  #expect(s.liveText == "");  #expect(s.liveThinking == "");  #expect(s.rows.last?.i == 7)
        s.apply(.message(row(7, .unii, "Hello")));  #expect(s.rows.filter { $0.i == 7 }.count == 1)
    }

    @Test func aToolRowClearsTheThinkingOnly() {
        let s = store();  s.apply(.delta(.thinking, "hm"));  s.apply(.delta(.text, "Let me look."))
        s.apply(.message(row(3, .tool, #"Read {"file_path":"/etc/hosts"}"#, ref: "t1")))
        #expect(s.liveThinking == "");  #expect(s.liveText == "Let me look.")
    }

    @Test func aTurnThatEndsClearsTheLiveText() { for st in [TurnStatus.idle, .failed, .interrupted] { let s = store();  s.apply(.delta(.text, "x"));  s.apply(.delta(.thinking, "y"));  s.apply(.turn(.init(status: st, error: nil)));  #expect(s.liveText == "");  #expect(s.liveThinking == "") } }

    @Test func aFailedTurnKeepsItsError() {
        let s = store();  s.apply(.turn(.init(status: .failed, error: "boom")))
        #expect(s.turn == TurnState(status: .failed, error: "boom"))
    }

    @Test func resyncDropsLiveTextAndTakesTheTail() async {
        let api = FakeAPI(tail: rows(1...63), turn: .init(status: .idle, error: nil))
        let s = store(api: api, rows: rows(1...60));  s.apply(.delta(.text, "half a rep"))
        await s.resyncAfterReconnect()
        #expect(s.liveText == "");  #expect(s.rows.map(\.i) == Array(1...63));  #expect(s.turn.status == .idle)
    }

    /// Review Focus 1: the phone slept in the middle of a reply, so the socket lost deltas. The owner sees the
    /// whole reply one time: no half bubble that stays, no row two times.
    @Test func aReplyThatWasCutByASleepShowsOneTimeAndWhole() async {
        let api = FakeAPI(tail: rows(1...60), turn: .init(status: .running, error: nil))
        let s = store(api: api, rows: rows(1...60))
        s.apply(.turn(.init(status: .running, error: nil)));  s.apply(.delta(.text, "The answer is"))
        // The socket was dead for a while; the reply is still running on the Mac.
        await s.resyncAfterReconnect()
        #expect(s.liveText == "");  #expect(s.turn.status == .running)
        // The new socket gives the rest of the reply: a half bubble with no start would be wrong, so it waits for the row.
        s.apply(.delta(.text, " forty-two, because"));  s.apply(.delta(.thinking, "late"))
        #expect(s.liveText == "");  #expect(s.liveThinking == "")
        s.apply(.message(row(61, .unii, "The answer is forty-two, because the question was long.")))
        #expect(s.rows.map(\.i) == Array(1...61));  #expect(s.rows.last?.text.hasPrefix("The answer is") == true);  #expect(s.liveText == "")
        // The next part of the reply streams again from its start.
        s.apply(.delta(.text, "Also"));  #expect(s.liveText == "Also")
        s.apply(.message(row(61, .unii, "dup")));  #expect(s.rows.filter { $0.i == 61 }.count == 1)
    }

    /// Review C3: delta, closed, open, delta. The store learns of the open in order with the frames: the first
    /// delta's text is gone before the second delta is applied, and the open starts the resync by itself.
    @Test func aReopenInTheSignalsDropsTheLiveTextBeforeTheNextDelta() async {
        let api = FakeAPI(tail: rows(1...61), turn: .init(status: .idle, error: nil))
        let s = store(api: api, rows: rows(1...60))
        api.set { $0.gated = true }
        s.take(.link(.connecting));  s.take(.link(.open))
        s.take(.event(.turn(.init(status: .running, error: nil))));  s.take(.event(.delta(.text, "half a rep")))
        #expect(s.liveText == "half a rep")
        #expect(api.messageCalls.isEmpty)                                 // the first open is not a reconnect
        s.take(.link(.closed));  s.take(.link(.connecting));  s.take(.link(.open))
        #expect(s.liveText == "")
        s.take(.event(.delta(.text, "ly that lost its start")))
        #expect(s.liveText == "")
        await waitUntil { api.messageCalls.count == 1 }
        #expect(api.messageCalls.count == 1)
        api.release()
        await waitUntil { s.rows.last?.i == 61 }
        #expect(s.rows.map(\.i) == Array(1...61));  #expect(s.turn.status == .idle)
    }

    /// Review C4: after a reconnect in a running turn, a tool call and its result arrive over the socket. The reply
    /// that follows starts after them: its deltas are whole and must show.
    @Test func aReplyThatStartsAfterAToolRowStreams() async {
        let api = FakeAPI(tail: rows(1...60), turn: .init(status: .running, error: nil))
        let s = store(api: api, rows: rows(1...60))
        s.apply(.turn(.init(status: .running, error: nil)));  s.apply(.delta(.text, "Let me ch"))
        await s.resyncAfterReconnect()
        s.apply(.message(row(61, .tool, #"Read {"file_path":"/etc/hosts"}"#, ref: "t1")))
        s.apply(.message(row(62, .echo, "127.0.0.1 localhost", ref: "t1")))
        s.apply(.delta(.thinking, "The file is short."))
        s.apply(.delta(.text, "The file has "));  s.apply(.delta(.text, "three names."))
        #expect(s.liveText == "The file has three names.", "liveText is \"\(s.liveText)\"")
        #expect(s.liveThinking == "The file is short.")
    }

    /// Review C4: a user row from the socket (a message from another device) also starts a new reply.
    @Test func aReplyAfterAUserRowStreams() async {
        let api = FakeAPI(tail: rows(1...60), turn: .init(status: .running, error: nil))
        let s = store(api: api, rows: rows(1...60))
        s.apply(.turn(.init(status: .running, error: nil)))
        await s.resyncAfterReconnect()
        s.apply(.delta(.text, "end of an old reply"));  #expect(s.liveText == "")
        s.apply(.message(row(61, .user, "And the other file?")))
        s.apply(.delta(.text, "The other file"))
        #expect(s.liveText == "The other file")
    }

    /// Review C5: the state answer says running; the turn ends over the socket before the page arrives.
    @Test func aTurnEventNewerThanTheStateAnswerWins() async {
        let api = FakeAPI(tail: rows(1...60), turn: .init(status: .running, error: nil))
        let s = store(api: api, rows: rows(1...60))
        s.apply(.turn(.init(status: .running, error: nil)))
        api.set { $0.gated = true }
        let t = Task { await s.resyncAfterReconnect() }
        await waitUntil { api.messageCalls.count >= 1 }
        try? await Task.sleep(for: .milliseconds(50))                   // the state answer (running) is in
        s.apply(.message(row(61, .unii, "done")))
        s.apply(.turn(.init(status: .idle, error: nil)))                 // the turn ended on the Mac
        api.set { $0.turn = .init(status: .idle, error: nil) }
        api.release()
        await t.value
        #expect(s.turn.status == .idle, "turn is \(s.turn.status.rawValue)")
    }

    /// Review C5: the same race in loadTail (each launch).
    @Test func loadTailDoesNotPutAnOldTurnBack() async {
        let api = FakeAPI(tail: rows(1...60), turn: .init(status: .running, error: nil))
        let s = store(api: api, rows: rows(1...60))
        api.set { $0.gated = true }
        let t = Task { await s.loadTail() }
        await waitUntil { api.messageCalls.count >= 1 }
        try? await Task.sleep(for: .milliseconds(50))
        s.apply(.turn(.init(status: .idle, error: nil)))
        api.release()
        await t.value
        #expect(s.turn.status == .idle, "turn is \(s.turn.status.rawValue)")
    }

    @Test func aReplyThatEndedDuringTheSleepComesFromTheTail() async {
        let api = FakeAPI(tail: rows(1...60) + [row(61, .unii, "The whole reply.")], turn: .init(status: .idle, error: nil))
        let s = store(api: api, rows: rows(1...60))
        s.apply(.turn(.init(status: .running, error: nil)));  s.apply(.delta(.text, "The who"))
        await s.resyncAfterReconnect()
        #expect(s.liveText == "");  #expect(s.rows.last?.text == "The whole reply.");  #expect(s.rows.filter { $0.i == 61 }.count == 1)
        // The turn is over: a new turn streams at once.
        s.apply(.delta(.text, "Next"));  #expect(s.liveText == "Next")
        // A late copy of the row from the socket is not added again.
        s.apply(.message(row(61, .unii, "The whole reply.")));  #expect(s.rows.count == 61)
    }

    @Test func aRowFromTheSocketDuringTheResyncIsKeptWithTheRowsBeforeIt() async {
        let api = FakeAPI(tail: rows(1...63), turn: .init(status: .running, error: nil))
        api.set { $0.gated = true }
        let s = store(api: api, rows: rows(1...60))
        async let done: Void = s.resyncAfterReconnect()
        await waitUntil { !api.messageCalls.isEmpty }
        s.apply(.message(row(64, .unii, "m64")))
        api.release()
        await done
        #expect(s.rows.map(\.i) == Array(1...64))
    }

    /// Review C1: the phone slept through more than one page. A row of the socket lands before the reload answers.
    @Test func aSocketRowBeforeTheReloadLeavesNoHole() async throws {
        let api = FakeAPI(tail: rows(1...259), turn: .init(status: .running, error: nil))
        let cache = try ChatCache(url: tmp());  cache.upsert(rows(1...60))
        let s = ChatStore(api: api, cache: cache);  s.openFromCache()
        api.set { $0.gated = true }
        let t = Task { await s.resyncAfterReconnect() }
        await waitUntil { api.messageCalls.count >= 1 }
        s.apply(.message(row(260, .tool, "Read {}", ref: "t9")))
        api.release()
        await t.value
        #expect(holes(s.rows).isEmpty, "holes: \(holes(s.rows))");  #expect(s.rows.last?.i == 260)
        let cached = cache.tail(limit: ChatCache.keep)
        #expect(holes(cached).isEmpty, "cache holes: \(holes(cached))");  #expect(cached.last?.i == 260)
    }

    /// Review C1: the same, but the reload fails. A later reload must still heal the hole.
    @Test func aHoleHealsAtTheNextResync() async {
        let api = FakeAPI(tail: rows(1...259), turn: .init(status: .running, error: nil))
        let s = store(api: api, rows: rows(1...60))
        api.set { $0.fail = .unreachable(.timedOut) }
        s.apply(.message(row(260, .tool, "Read {}", ref: "t9")))
        #expect(holes(s.rows).isEmpty, "holes: \(holes(s.rows))")
        await s.resyncAfterReconnect()
        api.set { $0.fail = nil; $0.tail = rows(1...261) }
        await s.resyncAfterReconnect()
        #expect(holes(s.rows).isEmpty, "holes: \(holes(s.rows))");  #expect(s.rows.last?.i == 261)
    }

    /// Review C1: rows that skip numbers start one resync (not one for each row), and the resync fills the hole.
    @Test func socketRowsAfterAHoleStartOneResync() async {
        let api = FakeAPI(tail: rows(1...65))
        let s = store(api: api, rows: rows(1...60))
        api.set { $0.gated = true }
        for i in 63...65 { s.apply(.message(row(i, .unii, "m\(i)"))) }
        #expect(s.rows.map(\.i) == Array(1...60))
        await waitUntil { api.messageCalls.count >= 1 }
        try? await Task.sleep(for: .milliseconds(30))
        #expect(api.messageCalls.count == 1)
        api.release()
        await waitUntil { s.rows.last?.i == 65 }
        #expect(s.rows.map(\.i) == Array(1...65))
    }

    /// Review C1: a row number at or below a shown one replaces that row and never makes a second one.
    /// Review C17 (probe P9): the daemon's log started again (newest `i` below the cache's). No old row is shown, and
    /// the cache keeps no old row and no old draft.
    @Test func aLogThatStartedAgainShowsNoOldRow() async {
        let api = FakeAPI(tail: (0...4).map { row($0, .unii, "new\($0)") })
        let cache = try! ChatCache(url: tmp())
        cache.upsert(rows(1941...2000));  cache.set("draft", "old draft")
        let s = ChatStore(api: api, cache: cache)
        s.openFromCache()
        await s.loadTail()
        #expect(s.rows.map(\.text) == (0...4).map { "new\($0)" }, "rows: \(s.rows.map(\.i))")
        #expect(cache.tail(limit: 100).map(\.i) == Array(0...4))
        #expect(cache.value("draft") == nil)
    }

    /// Review C17: a fetched tail that overlaps the cache (no reset) keeps the draft.
    @Test func aTailThatGoesOnKeepsTheDraft() async {
        let cache = try! ChatCache(url: tmp())
        cache.upsert(rows(1941...2000));  cache.set("draft", "mine")
        let s = ChatStore(api: FakeAPI(tail: rows(1941...2003)), cache: cache)
        s.openFromCache()
        await s.loadTail()
        #expect(cache.value("draft") == "mine")
    }

    @Test func aKnownRowNumberReplacesThatRow() {
        let s = store(rows: rows(1...60))
        s.apply(.message(row(30, .unii, "m30 again")));  s.apply(.message(row(60, .unii, "m60 again")))
        #expect(s.rows.map(\.i) == Array(1...60))
        #expect(s.rows[29].text == "m30 again");  #expect(s.rows[59].text == "m60 again")
        s.apply(.message(row(0, .unii, "m0")))                          // below the first shown row: not added
        #expect(s.rows.map(\.i) == Array(1...60))
    }

    @Test func resyncAfterAGapReplacesTheRows() async {
        let api = FakeAPI(tail: rows(1...300))
        let s = store(api: api, rows: rows(1...60))
        await s.resyncAfterReconnect()
        #expect(s.rows.map(\.i) == Array(241...300));  #expect(s.hasMore)
    }

    @Test func aMessageWhileTheOwnerReadsOldRowsIsNotAdded() async {
        let api = FakeAPI(tail: rows(1...100));  api.set { $0.hasMoreAfter = true; $0.hasMore = true }
        let s = store(api: api)
        await s.open(at: 10)
        #expect(s.atTail == false);  #expect(s.focus == 10);  #expect(api.messageCalls.last?.around == 10)
        let before = s.rows
        s.apply(.message(row(101, .unii, "m101")))
        #expect(s.rows == before)
        await s.backToLatest()
        #expect(s.atTail);  #expect(s.focus == nil);  #expect(s.rows.last?.i == 100)
    }

    /// Review D10c: "Back to latest" keeps the window on screen until the tail comes (no empty list in between).
    @Test func backToLatestKeepsTheWindowUntilTheTailComes() async {
        let api = FakeAPI(tail: rows(1...100));  api.set { $0.hasMoreAfter = true; $0.hasMore = true }
        let s = store(api: api)
        await s.open(at: 10)
        let window = s.rows
        api.set { $0.gated = true }
        let calls = api.messageCalls.count
        async let back: Void = s.backToLatest()
        await waitUntil { api.messageCalls.count > calls }
        #expect(s.rows == window);  #expect(!s.rows.isEmpty)
        api.release()
        await back
        #expect(s.atTail);  #expect(s.focus == nil);  #expect(s.rows.last?.i == 100)
    }

    /// Review D10g: a second pick of the same search hit is a new jump (the list scrolls to it again).
    @Test func aSecondJumpToTheSameRowIsANewJump() async {
        let api = FakeAPI(tail: rows(1...100));  api.set { $0.hasMoreAfter = true; $0.hasMore = true }
        let s = store(api: api)
        await s.open(at: 10)
        let first = s.jumps
        await s.open(at: 10)
        #expect(s.focus == 10);  #expect(s.jumps == first + 1)
    }

    @Test func loadOlderPrependsThePreviousPageWithNoRowTwoTimes() async {
        let api = FakeAPI(tail: rows(1...100))
        let s = store(api: api)
        await s.loadTail()
        #expect(s.rows.first?.i == 41)
        await s.loadOlder()
        #expect(api.messageCalls.last?.before == 41)
        #expect(s.rows.map(\.i) == Array(1...100));  #expect(s.hasMore == false)
        await s.loadOlder()                                              // no more: no call
        #expect(api.messageCalls.count == 2)
    }

    @Test func aLoadThatAnsweredAfterAJumpIsDropped() async {
        let api = FakeAPI(tail: rows(1...100));  api.set { $0.hasMoreAfter = true; $0.gated = true }
        let s = store(api: api)
        async let tail: Void = s.loadTail()
        await waitUntil { !api.messageCalls.isEmpty }
        api.set { $0.gated = false }
        await s.open(at: 10)
        api.release()
        await tail
        #expect(s.focus == 10);  #expect(s.atTail == false);  #expect(!s.rows.contains { $0.i == 100 })
    }

    @Test func a503SaysChatIsUnavailableAndTheNextGoodLoadClearsIt() async {
        let api = FakeAPI(tail: rows(1...3));  api.set { $0.fail = .http(status: 503, error: "Chat is unavailable") }
        let s = store(api: api)
        await s.loadTail()
        #expect(s.unavailable == "Chat is unavailable")
        api.set { $0.fail = nil }
        await s.resyncAfterReconnect()
        #expect(s.unavailable == nil);  #expect(s.rows.map(\.i) == [1, 2, 3])
    }

    @Test func noNetworkKeepsTheRowsThatAreShown() async {
        let s = store(api: NeverAPI(), rows: rows(1...60))
        await s.loadTail();  await s.resyncAfterReconnect()
        #expect(s.rows.count == 60);  #expect(s.unavailable == nil)
    }

    @Test func signedOutAndSettingsEventsAreTaken() {
        let s = store()
        s.apply(.signedOut([SignedOutEntry(provider: "claude", accountId: "cli", signedOut: true, at: 5)]))
        #expect(s.signedOut.first?.signedOut == true)
        s.apply(.settings(FakeAPI.settings(model: "haiku")));  #expect(s.settings?.model == "haiku")
    }

    @Test func aSettingsEventDuringASaveIsNotUndoneByTheSave() async throws {
        let api = FakeAPI();  api.set { $0.putGate = true }
        let s = store(api: api)
        async let save: Void = s.saveSettings(SettingsPatch(model: .some("sonnet")))
        await waitUntil { !api.box.withLock { $0.puts.isEmpty } }
        // Another device changed the model while the save was in flight: the broadcast is newer.
        s.apply(.settings(FakeAPI.settings(model: "haiku")))
        api.set { $0.settings.model = "sonnet-old-answer" }
        api.releasePut()
        try await save
        #expect(s.settings?.model == "haiku")
        // A save with no broadcast in between is taken.
        api.set { $0.putGate = false }
        try await s.saveSettings(SettingsPatch(model: .some("opus")))
        #expect(s.settings?.model == "opus")
    }

    @Test func eachUserRowOfAnEventOrAPageGoesToTheListener() async {
        let api = FakeAPI(tail: [row(1, .user, "a", clientId: "c1"), row(2, .unii, "b")])
        let s = store(api: api)
        var seen: [Int] = []
        s.onUserRows = { seen += $0.map(\.i) }
        await s.loadTail()
        s.apply(.message(row(3, .user, "c", clientId: "c2")));  s.apply(.message(row(4, .unii, "d")))
        #expect(seen == [1, 3])
    }

    @Test func aBroadcastRowGoesToTheCache() throws {
        let cache = try ChatCache(url: tmp())
        let s = ChatStore(api: FakeAPI(), cache: cache)
        s.apply(.message(row(5, .unii, "x")))
        #expect(cache.tail(limit: 5).map(\.i) == [5])
    }

    @Test func clearEmptiesTheStore() async {
        let s = store(api: FakeAPI(tail: rows(1...3)), rows: rows(1...60))
        s.apply(.delta(.text, "x"));  s.clear()
        #expect(s.rows.isEmpty);  #expect(s.liveText == "");  #expect(s.settings == nil)
    }
}

@Suite struct ChatWireBodyTests {
    @Test func theSendBodyHasNullForNoProjectAndNoClientIdKey() throws {
        let b = SendBody(text: "hi", project: nil, images: [], files: [], clientId: nil)
        let json = String(decoding: try JSONEncoder().encode(b), as: UTF8.self)
        #expect(json.contains(#""project":null"#));  #expect(!json.contains("clientId"))
        let c = SendBody(text: "hi", project: "p1", images: [SendImage(media_type: "image/png", data: "AA==")], files: [], clientId: "u-1")
        let o = try JSONSerialization.jsonObject(with: JSONEncoder().encode(c)) as! [String: Any]
        #expect(o["clientId"] as? String == "u-1");  #expect(o["project"] as? String == "p1");  #expect((o["images"] as? [[String: String]])?.first?["media_type"] == "image/png")
    }

    @Test func aSettingsPatchLeavesOutNilAndSendsNullForTheDefault() throws {
        let p = SettingsPatch(model: .some(nil), fast: true)
        let o = try JSONSerialization.jsonObject(with: JSONEncoder().encode(p)) as! [String: Any]
        #expect(Set(o.keys) == ["model", "fast"]);  #expect(o["model"] is NSNull);  #expect(o["fast"] as? Bool == true)
        let q = SettingsPatch(harness: "codex", effort: .some("high"))
        #expect(try JSONSerialization.jsonObject(with: JSONEncoder().encode(q)) as! [String: String] == ["harness": "codex", "effort": "high"])
    }

    @Test func theClientSpeaksTheChatRoutes() async throws {
        let t = RecordingTransport([.json(200, #"{"messages":[],"hasMore":false,"hasMoreAfter":false}"#), .json(202, #"{"ok":true}"#),
                                    .json(200, #"{"ok":true,"duplicate":true}"#), .json(200, "{}"), .json(202, #"{"ok":true}"#),
                                    .json(200, #"{"results":[]}"#)])
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: t, appVersion: "1.0")
        _ = try await c.messages(limit: 60, before: 12, around: nil)
        #expect(try await c.send(SendBody(text: "a", project: nil, images: [], files: [], clientId: "x")) == .accepted)
        #expect(try await c.send(SendBody(text: "a", project: nil, images: [], files: [], clientId: "x")) == .duplicate)
        try await c.putSettings(SettingsPatch(model: .some(nil)))
        try await c.stop()
        _ = try await c.search("hosts", limit: 20)
        let r = t.requests
        #expect(r[0].url?.absoluteString == "http://mini.tail1a2b.ts.net:3456/api/endless/messages?before=12&limit=60")
        #expect(r[1].httpMethod == "POST" && r[1].url?.path == "/api/endless/send")
        #expect(r[3].httpMethod == "PUT" && r[3].url?.path == "/api/endless/settings")
        #expect(r[4].url?.path == "/api/endless/stop")
        #expect(r[5].url?.query?.contains("q=hosts") == true)
    }

    @Test func a409OfStopIsAnHTTPError() async {
        let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.device-01.sig"), transport: RecordingTransport([.json(409, #"{"error":"no turn is running"}"#)]), appVersion: "1.0")
        await #expect(throws: DaemonError.http(status: 409, error: "no turn is running")) { try await c.stop() }
    }
}
