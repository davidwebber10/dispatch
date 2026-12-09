import Foundation
import Observation

/// The conversation: the rows that are shown, the turn, the live text of a reply, and Chat's settings.
/// The rules of `apply` are those of `applyEvent` in packages/web/src/stores/endless.ts.
///
/// The rows are a window: the tail (`atTail`), or a window around a row after a search jump. A row of the
/// daemon never changes, so a row with a known `i` is the same row and is never added two times.
///
/// Deltas are not replayed after a reconnect. So after a reconnect the live text is dropped, and while a turn
/// still runs the deltas wait for the next row (a reply, a tool call, its result or a message): the owner never
/// sees a half reply that misses its start, and the row brings the whole reply one time.
@MainActor @Observable public final class ChatStore {
    public static let page = 60
    /// A page of older rows: larger than the tail, so a fast scroll up applies fewer pages (each costs one snapshot).
    public static let olderPage = 200
    public static let unavailableText = "Chat is unavailable"
    /// The window limit (memory): over `holdLimit` rows, with the screen in the newest `screenZone`, the rows above the newest
    /// `keepAfterDrop` go (`dropOlder`). A memory warning uses the `warning` limits.
    public struct HoldLimits: Sendable, Equatable {
        public var holdLimit: Int; public var screenZone: Int; public var keepAfterDrop: Int
        public init(holdLimit: Int, screenZone: Int, keepAfterDrop: Int) { self.holdLimit = holdLimit; self.screenZone = screenZone; self.keepAfterDrop = keepAfterDrop }
        public static let normal = HoldLimits(holdLimit: 3000, screenZone: 1000, keepAfterDrop: 1500)
        public static let warning = HoldLimits(holdLimit: 600, screenZone: 300, keepAfterDrop: 600)
    }
    /// The most rows of the socket that a window keeps for the moment it reaches the tail (more: a resync fills the gap).
    static let laterLimit = 1000

    public private(set) var rows: [ChatRow] = []
    public private(set) var hasMore = false
    /// A window (a search jump) with rows after its last row: `loadNewer` takes the next page. False at the tail.
    public private(set) var hasMoreAfter = false
    public private(set) var atTail = true
    public private(set) var focus: Int?
    /// One more for each jump (`open(at:)`): a second pick of the same search hit is a new jump (review D10g).
    public private(set) var jumps = 0
    public private(set) var turn = TurnState(status: .idle, error: nil)
    public private(set) var liveText = "" { didSet { if liveText != oldValue { liveRevision &+= 1 } } }
    public private(set) var liveThinking = "" { didSet { if liveThinking != oldValue { liveRevision &+= 1 } } }
    /// One more for each change of the live texts (each delta, each clear). The transcript reads it once for
    /// each frame and draws the live bubble when it moved; it is not observed (a delta must not render the list).
    @ObservationIgnored public private(set) var liveRevision = 0
    public private(set) var settings: ChatSettings?
    /// "Chat is unavailable" while the daemon answers 503; nil after the next good load.
    public private(set) var unavailable: String?
    public private(set) var signedOut: [SignedOutEntry] = []
    /// A page of the daemon was taken (the tail or a window). False until then, and after `clear`.
    public private(set) var loaded = false

    /// The time of the last page of older rows: the request with its decode (off the main actor), and the main actor's
    /// part (the join, the cache's write is queued). The transcript's stage log reads it.
    public struct PageTiming: Sendable, Equatable { public var fetchMs: Double; public var mainMs: Double }
    @ObservationIgnored public private(set) var lastPageTiming: PageTiming?

    /// Each user row of an event or of a loaded page (Task 26 confirms its sends with them).
    @ObservationIgnored public var onUserRows: (@MainActor ([ChatRow]) -> Void)?
    /// The `createdAt` of the oldest send that waits for its row (`Outbox.oldestWaiting`): nil when no send waits, or when
    /// the daemon writes no `clientId`. After a tail page the store loads older pages until it has passed that time (R1).
    @ObservationIgnored public var waitingSince: (@MainActor () -> Date?)?
    /// True when the search for the rows of waiting sends starts, false when it ends (the Outbox shows no "Not confirmed"
    /// in between).
    @ObservationIgnored public var onSendSearch: (@MainActor (Bool) -> Void)?
    /// The search for the rows of waiting sends loads at most this many older pages (of `olderPage` rows).
    public static let sendSearchPages = 5
    /// A row older than a send by this margin cannot be its row: the search stops there.
    public static let sendSearchMargin: TimeInterval = 60

    @ObservationIgnored private let api: ChatAPI
    @ObservationIgnored private let cache: ChatCache
    /// Bumped by each load that replaces the window: a load that started under an older value is dropped.
    @ObservationIgnored private var gen = 0
    @ObservationIgnored private var loadingOlder = false
    @ObservationIgnored private var loadingNewer = false
    /// The daemon answered a newer page with rows that are not after the window (it does not know `after`): this window
    /// asks no more; "Back to latest" is the way to the tail.
    @ObservationIgnored private var newerRefused = false
    /// Rows of the socket that came while the window was not the tail. They are not shown in the window; when the window
    /// reaches the tail, those after its last row join it (with a gap, a resync fills it).
    @ObservationIgnored private var laterRows: [ChatRow] = []
    /// After a reconnect, deltas of a reply that is still running miss their start: drop them until the next row.
    @ObservationIgnored private var textGap = false
    @ObservationIgnored private var thinkingGap = false
    /// Rows of the socket that do not follow the shown rows with no gap (frames were lost). They wait for the
    /// next tail page, which fills the gap; they are never shown with a hole before them.
    @ObservationIgnored private var pending: [ChatRow] = []
    /// The tail loads in flight (`loadTail`, `resyncAfterReconnect`).
    @ObservationIgnored private var tailLoads = 0
    /// The resync that a row after a gap or a reopen of the socket started.
    @ObservationIgnored private var autoResync: Task<Void, Never>?
    @ObservationIgnored private var autoResyncs = 0
    /// The search for the rows of waiting sends that runs (one at a time: a second caller waits for it).
    @ObservationIgnored private var sendSearch: Task<Void, Never>?
    /// The socket was open once: a later `.open` is a reconnect.
    @ObservationIgnored private var sawOpen = false
    // The settings arrive three ways (a GET, a save, the `endless:settings` broadcast); see stores/endless.ts.
    @ObservationIgnored private var getGen = 0
    @ObservationIgnored private var writeGen = 0
    @ObservationIgnored private var broadcastGen = 0
    @ObservationIgnored private var putGen = 0
    @ObservationIgnored private var putInstalled = 0
    /// The `endless:turn` events taken. A state answer that was asked before a newer turn event is older: its turn
    /// is dropped (the wire has no generation for a turn, so the store counts the events).
    @ObservationIgnored private var turnEvents = 0

    public init(api: ChatAPI, cache: ChatCache) {
        self.api = api
        self.cache = cache
    }

    /// The last rows of the cache, with no network: the app draws them before any answer.
    public func openFromCache() {
        rows = cache.tail(limit: Self.page)
        hasMore = (rows.first?.i ?? 0) > 0
        atTail = true
        focus = nil
    }

    /// The tail page, the state and the settings together.
    public func loadTail() async {
        gen += 1
        let g = gen
        loadingOlder = false
        loadingNewer = false
        let turnsBefore = turnEvents
        async let state = guarded { try await self.api.state() }
        async let settings: Void = loadSettings()
        tailLoads += 1
        let page = await guarded { try await self.api.messages(limit: Self.page, before: nil, around: nil) }
        tailLoads -= 1
        if let page, g == gen {
            // A log that started again (its newest row is below the cache's newest): the cache goes, with its values,
            // before the new rows are drawn or kept.
            if let cachedNewest = cache.tail(limit: 1).last?.i, (page.messages.last?.i ?? -1) < cachedNewest {
                cache.wipe()
                rows = []
                pending = []
            }
            rows = Reconcile.tail(current: withPending(atTail ? rows : []), fetched: page.messages)
            pending = []
            laterRows = []
            hasMore = page.hasMore
            hasMoreAfter = false
            atTail = true
            focus = nil
            loaded = true
            cacheTail(rows)
            announce(page.messages)
        }
        if let s = await state { take(s, turnsBefore: turnsBefore) }
        await settings
        await findWaitingSends()
    }

    /// The page before the first row that is shown.
    public func loadOlder() async {
        guard hasMore, !loadingOlder, let first = rows.first else { return }
        let g = gen
        loadingOlder = true
        defer { if g == gen { loadingOlder = false } }
        let t0 = ContinuousClock.now
        guard let page = await guarded({ try await self.api.messages(limit: Self.olderPage, before: first.i, around: nil) }), g == gen,
              rows.first?.i == first.i else { return }       // the rows above were dropped meanwhile (`dropOlder`): a hole
        let t1 = ContinuousClock.now
        rows = Reconcile.older(current: rows, fetched: page.messages)
        hasMore = page.hasMore
        if atTail { cache.prepend(page.messages) }
        announce(page.messages)
        lastPageTiming = PageTiming(fetchMs: Self.ms(t1 - t0), mainMs: Self.ms(ContinuousClock.now - t1))
    }

    /// A window around the row `i` (a search hit, a notification). New rows are not added until `backToLatest`.
    public func open(at i: Int) async {
        gen += 1
        let g = gen
        loadingOlder = false
        loadingNewer = false
        guard let page = await guarded({ try await self.api.messages(limit: Self.page, before: nil, around: i) }), g == gen else { return }
        rows = page.messages
        hasMore = page.hasMore
        hasMoreAfter = page.hasMoreAfter
        newerRefused = false
        laterRows = []
        atTail = !page.hasMoreAfter
        focus = i
        jumps &+= 1
        loaded = true
        if atTail { cacheTail(rows) }
        announce(page.messages)
    }

    /// Drops the rows above the newest `keep` (the window limit, `HoldLimits`): `hasMore` is true again, so a scroll up
    /// loads them again, and the rows that stay are one unbroken run. The caller keeps the rows on screen in place.
    /// Returns the count of rows dropped.
    @discardableResult public func dropOlder(keepingNewest keep: Int) -> Int {
        guard keep > 0, rows.count > keep else { return 0 }
        let n = rows.count - keep
        rows.removeFirst(n)
        hasMore = true
        return n
    }

    /// The page after the last row of a window (`hasMoreAfter`): appended to it. The page that has no rows after it makes
    /// the window the tail: the socket's rows apply again (those that came while it was a window join it), the live text
    /// and a running fold show, and the rows already shown stay as they are. An answer with a row at or before the last
    /// row, or that does not follow it (a daemon that does not know `after` answers the tail), is dropped, and the window
    /// asks no more.
    public func loadNewer() async {
        guard !atTail, hasMoreAfter, !newerRefused, !loadingNewer, let last = rows.last else { return }
        let g = gen
        loadingNewer = true
        defer { if g == gen { loadingNewer = false } }
        guard let page = await guarded({ try await self.api.messages(after: last.i, limit: Self.olderPage) }), g == gen, !atTail else { return }
        // The daemon's pages are one unbroken run of row numbers: an answer with a row at or before `after`, or whose first
        // row does not follow the window (the tail of a daemon that does not know `after`, far from the window), is not a
        // newer page.
        guard rows.last?.i == last.i else { return }
        if page.messages.contains(where: { $0.i <= last.i }) || page.messages.first.map({ $0.i != last.i + 1 }) == true {
            newerRefused = true
            return
        }
        rows += page.messages
        hasMoreAfter = page.hasMoreAfter
        announce(page.messages)
        if !page.hasMoreAfter { joinTail() }
    }

    /// The window reached the newest row: it is the tail from now on.
    private func joinTail() {
        atTail = true
        hasMoreAfter = false
        let after = rows.last?.i ?? -1
        let later = laterRows.filter { $0.i > after }.sorted { $0.i < $1.i }
        laterRows = []
        cacheTail(rows)
        for row in later { place(row) }
    }

    /// Leaves a window and shows the tail. The window stays until the tail comes (review D10c): `loadTail` puts the
    /// tail in its place (a window is not part of the tail, so none of its rows is kept).
    public func backToLatest() async {
        await loadTail()
    }

    public func apply(_ event: ServerEvent) {
        switch event {
        case .message(let row):
            if row.kind == .unii { liveText = ""; textGap = false }
            if row.kind == .unii || row.kind == .tool { liveThinking = ""; thinkingGap = false }
            // A reply that starts after a tool call, its result or a message is whole from its first delta.
            if row.kind == .tool || row.kind == .echo || row.kind == .user { textGap = false; thinkingGap = false }
            if atTail { place(row) } else if !laterRows.contains(where: { $0.i == row.i }) {
                laterRows.append(row)
                if laterRows.count > Self.laterLimit { laterRows.removeFirst(laterRows.count - Self.laterLimit) }
            }
            announce([row])
        case .delta(.text, let text):
            if !textGap { liveText += text }
        case .delta(.thinking, let text):
            if !thinkingGap { liveThinking += text }
        case .turn(let t):
            turnEvents += 1
            take(t)
        case .settings(let s):
            broadcastGen += 1; writeGen += 1
            settings = s
        case .signedOut(let entries):
            signedOut = entries
        default:
            break
        }
    }

    /// One item of the socket's ordered stream (`EventsSocket.signals`). An `.open` after the first one is a
    /// reconnect: the live text goes at once (before the next frame), and a resync starts.
    public func take(_ signal: SocketSignal) {
        switch signal {
        case .event(let e):
            apply(e)
        case .link(.open):
            if sawOpen {
                liveText = ""; liveThinking = ""
                textGap = true; thinkingGap = true
                startResync()
            }
            sawOpen = true
        case .link:
            break
        }
    }

    /// After a socket reconnect (frames were lost): the live text goes, then the settings, the tail and the
    /// state load again. A window of a search jump stays as it is ("Back to latest" goes to the tail).
    public func resyncAfterReconnect() async {
        liveText = ""; liveThinking = ""
        textGap = true; thinkingGap = true
        let turnsBefore = turnEvents
        async let settings: Void = loadSettings()
        async let state = guarded { try await self.api.state() }
        if unavailable != nil || !loaded || atTail || rows.isEmpty {
            gen += 1
            let g = gen
            // A page of the older generation is dropped when it comes: it no longer holds the flags.
            loadingOlder = false
            loadingNewer = false
            tailLoads += 1
            let page = await guarded { try await self.api.messages(limit: Self.page, before: nil, around: nil) }
            tailLoads -= 1
            if let page, g == gen, let fetchedFirst = page.messages.first?.i {
                let joined = Reconcile.refresh(current: withPending(atTail ? rows : []), fetched: page.messages)
                // Older rows that join the page stay, and so does what the owner knew about rows before them.
                if joined.first?.i == fetchedFirst || !atTail { hasMore = page.hasMore }
                rows = joined
                pending = []
                laterRows = []
                hasMoreAfter = false
                atTail = true
                focus = nil
                loaded = true
                cacheTail(joined.filter { $0.i >= fetchedFirst })
                announce(page.messages)
            } else if let page, g == gen {
                laterRows = []
                hasMoreAfter = false
                atTail = true
                focus = nil
                loaded = true
                hasMore = page.hasMore
            }
        }
        if let s = await state { take(s, turnsBefore: turnsBefore) } else if turn.status != .running && turn.status != .waiting { textGap = false; thinkingGap = false }
        await settings
        await findWaitingSends()
    }

    /// A send that the daemon took can have its row behind a full tail page (the phone slept while the turn wrote more
    /// rows than a page): the store loads older pages, joined as `loadOlder` joins them, until a row is older than the
    /// oldest waiting send by `sendSearchMargin`, no send waits, or `sendSearchPages` pages came. The rows confirm their
    /// sends through `onUserRows`. One search runs at a time; a second call waits for it. Only at the tail.
    func findWaitingSends() async {
        if let running = sendSearch { await running.value; return }
        guard atTail, hasMore, waitingSince?() != nil else { return }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.searchOlderPages()
        }
        sendSearch = task
        onSendSearch?(true)
        await task.value
        sendSearch = nil
        onSendSearch?(false)
    }

    private func searchOlderPages() async {
        var pages = 0, tries = 0
        while pages < Self.sendSearchPages, tries < 2 * Self.sendSearchPages {
            guard atTail, hasMore, let since = waitingSince?(), let first = rows.first else { return }
            if TimeInterval(first.createdAt) / 1000 < since.timeIntervalSince1970 - Self.sendSearchMargin { return }
            tries += 1
            let g = gen
            await loadOlder()
            if rows.first?.i != first.i { pages += 1 } else if g == gen { return }   // no page (an error): stop
        }
    }

    /// Empties the store (a revoke). The caller wipes the cache.
    public func clear() {
        gen += 1
        autoResync?.cancel(); autoResync = nil; pending = []; sawOpen = false
        sendSearch?.cancel()
        rows = []; hasMore = false; hasMoreAfter = false; atTail = true; focus = nil; loaded = false; loadingOlder = false
        loadingNewer = false; newerRefused = false; laterRows = []
        turn = TurnState(status: .idle, error: nil); liveText = ""; liveThinking = ""; textGap = false; thinkingGap = false
        settings = nil; unavailable = nil; signedOut = []
        writeGen += 1
    }

    // MARK: - Settings

    /// The latest GET wins; it gives way to a broadcast or a save that came after it was sent.
    public func loadSettings() async {
        getGen += 1
        let mine = getGen, wrote = writeGen
        guard let next = await guarded({ try await self.api.settings() }) else { return }
        if mine == getGen && wrote == writeGen { settings = next }
    }

    /// Saves a change, then reads what the daemon holds. A broadcast that came while the save was in flight is newer
    /// (maybe from another device): the save does not put its older answer back.
    public func saveSettings(_ patch: SettingsPatch) async throws {
        putGen += 1
        let mine = putGen, heard = broadcastGen
        try await api.putSettings(patch)
        let next = try await api.settings()
        if heard == broadcastGen && mine > putInstalled {
            putInstalled = mine
            writeGen += 1
            settings = next
        }
    }

    // MARK: - Inside

    /// A state answer. Its turn is dropped when a turn event came after the request (`turnsBefore`): that event is newer.
    private func take(_ state: ChatState, turnsBefore: Int) {
        if turnEvents == turnsBefore { take(state.turn) }
        if let s = state.signedOut { signedOut = s }
    }

    private func take(_ t: TurnState) {
        turn = t
        switch t.status {
        case .idle, .failed, .interrupted:
            liveText = ""; liveThinking = ""
            textGap = false; thinkingGap = false
        case .running, .waiting:
            break
        case .unknown:
            break
        }
    }

    /// The rows of the tail go to the cache. With a gap after the cached rows (or a log that started again), they replace them.
    private func cacheTail(_ newRows: [ChatRow]) { cache.extend(with: newRows) }

    /// A row of the socket at the tail. A known `i` replaces its row; a row before the first shown one is left out;
    /// the next `i` is added. A row after a gap waits in `pending` and starts one resync, which fills the gap.
    private func place(_ row: ChatRow) {
        if let k = rows.lastIndex(where: { $0.i == row.i }) {
            rows[k] = row
            cache.extend(with: [row])
        } else if let last = rows.last?.i, row.i != last + 1 {
            guard row.i > last else { return }
            if !pending.contains(where: { $0.i == row.i }) { pending.append(row) }
            if tailLoads == 0 && autoResync == nil { startResync() }
        } else {
            rows.append(row)
            cache.extend(with: [row])
        }
    }

    private func startResync() {
        autoResyncs += 1
        let mine = autoResyncs
        autoResync = Task { [weak self] in
            await self?.resyncAfterReconnect()
            if self?.autoResyncs == mine { self?.autoResync = nil }
        }
    }

    /// `current` with the rows of `pending`, in the order of `i`, each `i` one time.
    private func withPending(_ current: [ChatRow]) -> [ChatRow] {
        guard !pending.isEmpty else { return current }
        let known = Set(current.map(\.i))
        return (current + pending.filter { !known.contains($0.i) }).sorted { $0.i < $1.i }
    }

    private static func ms(_ d: Duration) -> Double {
        Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15
    }

    private func announce(_ rows: [ChatRow]) {
        let users = rows.filter { $0.kind == .user }
        if !users.isEmpty { onUserRows?(users) }
    }

    /// Runs a load. A 503 sets `unavailable`; a good answer clears it; any other error gives nil and changes nothing.
    private func guarded<T: Sendable>(_ body: @escaping @Sendable () async throws -> T) async -> T? {
        do {
            let v = try await body()
            unavailable = nil
            return v
        } catch DaemonError.http(status: 503, _, _) {
            unavailable = Self.unavailableText
            return nil
        } catch {
            return nil
        }
    }
}
