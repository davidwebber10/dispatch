import Foundation
import Observation

/// A message that the owner sent and that no `user` row confirms yet. Its row shows at once (spec 5.5: the send is
/// optimistic) and goes when the row of the daemon with the same `clientId` arrives.
public struct PendingSend: Sendable, Equatable, Identifiable, Codable {
    public enum State: Sendable, Equatable, Codable {
        /// The request runs, or the daemon took the message (`202`, `duplicate`) and its row is not here yet.
        case sending
        /// The daemon refused it (the text says why).
        case failed(String)
        /// The daemon may have it and no row proves it: no answer, no row 45 s after the answer, or a send of an earlier
        /// launch ("Not confirmed", with "Send again"). A Retry with the same `clientId` is safe for 10 minutes.
        case unknownResult

        /// The line under a row that is not sending: "Not sent", with the daemon's reason when it gave one, or "Not confirmed".
        public var text: String? {
            switch self {
            case .sending: nil
            case .unknownResult: Outbox.notConfirmedText
            case .failed(let why): why == Outbox.notSentText ? why : "\(Outbox.notSentText): \(why)"
            }
        }
    }
    public var clientId: String
    public var body: SendBody
    public var state: State
    public var createdAt: Date
    /// The name of the project of `body.project`, for the line over the bubble (the confirmed row has it too).
    public var projectName: String?
    public var id: String { clientId }

    public init(clientId: String, body: SendBody, state: State, createdAt: Date, projectName: String? = nil) {
        self.clientId = clientId; self.body = body; self.state = state; self.createdAt = createdAt; self.projectName = projectName
    }
}

/// The sends of Chat, from the tap to their `user` row (Task 26).
///
/// Rules:
/// - `enqueue` gives each send one `clientId` (a UUID) and shows it at once. The body always carries the id; a daemon
///   with `chat-client-id` answers `200 duplicate` for an id that it took in the last 10 minutes.
/// - Each send is a file `<folder>/<clientId>.json` until its row arrives (from the socket or a page), or until a
///   Discard. `202` and `200 duplicate` only say that the daemon took it: it writes the row later, and a restart in
///   between loses it. With no row 45 s after the answer the send is `.unknownResult` ("Not confirmed"); at a launch
///   the files load as `.unknownResult`. The app never sends one again by itself.
/// - Sends go one after the other, in the order of the taps.
/// - Only a `user` row with a known `clientId` removes its send. A row's text confirms nothing.
@MainActor @Observable public final class Outbox {
    public nonisolated static let notSentText = "Not sent"
    public nonisolated static let notConfirmedText = "Not confirmed"
    /// How long a send that the daemon took waits for its row before it shows as not confirmed.
    public nonisolated static let rowWaitSeconds: TimeInterval = 45
    public nonisolated static let unavailableText = "Chat is unavailable"
    /// The Retry of a send that the daemon may have, when a second turn is possible (no capability, or past the window).
    public nonisolated static let sendAgainQuestion = "This message may be sent already. Send again?"
    /// The daemon's duplicate window is 10 minutes from its receipt; the app asks from 9 minutes after the tap.
    public nonisolated static let safeRetrySeconds: TimeInterval = 9 * 60

    public private(set) var pending: [PendingSend] = [] { didSet { revision &+= 1 } }
    /// One more for each change of `pending` (the transcript's check that a page it prepared is still current).
    @ObservationIgnored public private(set) var revision = 0
    /// The last sends that a row confirmed (newest last, at most 8), with the time, and no attachment data. The
    /// transcript keeps a bubble until its row is drawn (a row after a gap waits for a resync).
    @ObservationIgnored public private(set) var recentlyConfirmed: [ConfirmedSend] = []
    /// A send ended with `.failed` or `.unknownResult` (the app plays the error haptic).
    @ObservationIgnored public var onFailure: (@MainActor (PendingSend) -> Void)?

    @ObservationIgnored private let api: ChatAPI
    @ObservationIgnored private let disk: OutboxDisk
    @ObservationIgnored private let hasClientId: () -> Bool
    @ObservationIgnored private let newId: () -> String
    @ObservationIgnored private let now: () -> Date
    /// Seconds on a clock that does not go back inside one launch (it counts while the phone sleeps).
    @ObservationIgnored private let uptime: () -> TimeInterval
    /// The sends that the daemon took (`202`, `duplicate`) with the `uptime` of its answer: each waits for its row.
    @ObservationIgnored private var taken: [String: TimeInterval] = [:]
    /// The sends of this launch with the `uptime` of their tap: their age does not trust the wall clock. A send of an
    /// earlier launch has none (its age is the wall time since `createdAt`).
    @ObservationIgnored private var born: [String: TimeInterval] = [:]
    /// The last delivery: the next one waits for it.
    @ObservationIgnored private var chain: Task<Void, Never>?
    /// The store searches older pages for the rows of the waiting sends: no send becomes "Not confirmed" meanwhile.
    @ObservationIgnored private var expiryHeld = false
    /// The requests that run, by `clientId` (`interrupt` cancels one).
    @ObservationIgnored private var requests: [String: Task<SendAnswer, Error>] = [:]
    /// Sends that were interrupted before their request: the delivery chain does not send them when it reaches them.
    @ObservationIgnored private var held: Set<String> = []
    /// `close()` ran: nothing is sent and nothing is written again.
    @ObservationIgnored public private(set) var closed = false

    public init(api: ChatAPI, folder: URL, hasClientId: @escaping () -> Bool, newId: @escaping () -> String = { UUID().uuidString },
                now: @escaping () -> Date = Date.init, uptime: @escaping () -> TimeInterval = Outbox.continuousSeconds) {
        self.api = api
        self.disk = OutboxDisk(folder: folder)
        self.hasClientId = hasClientId
        self.newId = newId
        self.now = now
        self.uptime = uptime
        // A send of an earlier launch: the daemon may have taken it, and no row of this launch proves it.
        // A file of an earlier version may have no id in its body: it gets its own, so a Retry carries it.
        pending = disk.load().map { p in
            var p = p
            p.state = .unknownResult
            if p.body.clientId == nil { p.body.clientId = p.clientId }
            return p
        }
    }

    /// The row is in `pending` when this returns (no await). The file is written off the main thread.
    @discardableResult public func enqueue(_ body: SendBody, projectName: String? = nil) -> PendingSend {
        let id = newId()
        var b = body
        b.clientId = id                                     // always: only a row with this id confirms the send
        let p = PendingSend(clientId: id, body: b, state: .sending, createdAt: now(), projectName: projectName)
        pending.append(p)
        born[id] = uptime()
        if !closed { disk.write(p) }
        return p
    }

    /// `POST /api/endless/send`, after the sends before it. `202` and `200 duplicate` keep `.sending` (the row comes);
    /// a status of the daemon gives `.failed(<its error>)` (its `503`: "Chat is unavailable"); no answer or a gateway error gives `.unknownResult`.
    public func deliver(_ clientId: String) async {
        let previous = chain
        let task = Task { @MainActor [weak self] in
            await previous?.value
            await self?.post(clientId)
        }
        chain = task
        await task.value
    }

    /// The same body with the same `clientId`. The row shows "sending" at once. A Retry of a send that is sending
    /// (a second tap while the first request runs) does nothing.
    public func retry(_ clientId: String) async {
        guard let k = index(clientId), pending[k].state != .sending else { return }
        held.remove(clientId)
        pending[k].state = .sending
        await deliver(clientId)
    }

    /// The app's time in the background ran out while this send was on its way (R2). A request that runs is cancelled:
    /// the daemon may have it, so the send is `.unknownResult` ("Not confirmed"). A send that waits for the one before it
    /// never left the phone: `.failed("Not sent")`, and the chain does not send it later by itself. Its file stays, and
    /// a Retry carries the same `clientId`. A send that the daemon took (its row comes) and one that is not sending are
    /// left as they are.
    public func interrupt(_ clientId: String) {
        guard let k = index(clientId), pending[k].state == .sending, taken[clientId] == nil else { return }
        if let request = requests[clientId] {
            request.cancel()
            return
        }
        held.insert(clientId)
        pending[k].state = .failed(Self.notSentText)
        onFailure?(pending[k])
    }

    /// The Retry may start a second turn: the daemon cannot tell this send from a new one. True with no capability,
    /// 9 minutes after the tap, or when the age is not known (a wall clock before the tap), for a send that the daemon
    /// may have (`.unknownResult`).
    public func retryNeedsConfirmation(_ clientId: String) -> Bool {
        guard let p = pending.first(where: { $0.clientId == clientId }) else { return false }
        guard p.state == .unknownResult else { return false }
        guard let age = age(p) else { return true }
        return !hasClientId() || age > Self.safeRetrySeconds
    }

    /// The seconds since the tap: on `uptime` for a send of this launch; else on the wall clock, nil when the wall
    /// clock is before the tap (it went back: the true age is not known).
    private func age(_ p: PendingSend) -> TimeInterval? {
        if let t = born[p.clientId] { return uptime() - t }
        let wall = now().timeIntervalSince(p.createdAt)
        return wall < 0 ? nil : wall
    }

    public func discard(_ clientId: String) {
        guard let k = index(clientId) else { return }
        pending.remove(at: k)
        born[clientId] = nil
        taken[clientId] = nil
        held.remove(clientId)
        disk.remove(clientId)
    }

    /// The `user` rows of an event or of a page. Only a row with the `clientId` of a send removes that send (a text is
    /// no proof: the same text can come from the web or from the history). A daemon with no capability writes no id:
    /// its sends show "Not confirmed" 45 s after the answer.
    public func confirm(_ rows: [ChatRow]) {
        defer { expireUnconfirmed() }
        for row in rows where row.kind == .user {
            guard let id = row.clientId, let k = index(id) else { continue }
            remember(pending[k])
            remove(at: k)
        }
    }

    /// Connects the store's rows to the sends: each user row confirms its send, and after a tail page the store searches
    /// older pages for the rows of the sends that wait (R1).
    public func watch(_ chat: ChatStore) {
        chat.onUserRows = { [weak self] rows in self?.confirm(rows) }
        chat.waitingSince = { [weak self] in self?.oldestWaiting() }
        chat.onSendSearch = { [weak self] on in self?.holdExpiry(on) }
    }

    /// The `createdAt` of the oldest send whose row may still come (sending, or not confirmed). Nil when no send waits,
    /// or when the daemon writes no `clientId` (no row can confirm a send).
    public func oldestWaiting() -> Date? {
        guard hasClientId() else { return nil }
        return pending.filter { if case .failed = $0.state { false } else { true } }.map(\.createdAt).min()
    }

    /// While `hold` is true no send becomes "Not confirmed"; at the end of the hold the sends that waited too long do.
    public func holdExpiry(_ hold: Bool) {
        expiryHeld = hold
        if !hold { expireUnconfirmed() }
    }

    /// The sends that the daemon took 45 s ago or more and whose row has not come show as `.unknownResult`. Runs at
    /// each `confirm`, 45 s after each answer and at the end of a search of older pages (not during it).
    public func expireUnconfirmed() {
        guard !expiryHeld else { return }
        let t = uptime()
        for (id, at) in taken where t - at >= Self.rowWaitSeconds {
            taken[id] = nil
            guard let k = index(id), pending[k].state == .sending else { continue }
            pending[k].state = .unknownResult
            onFailure?(pending[k])
        }
    }

    private nonisolated static let origin = ContinuousClock.now
    /// The seconds of `ContinuousClock` since the first call (it does not go back, and it counts while the phone sleeps).
    public nonisolated static func continuousSeconds() -> TimeInterval {
        let c = (ContinuousClock.now - origin).components
        return TimeInterval(c.seconds) + TimeInterval(c.attoseconds) * 1e-18
    }

    /// Returns when the files of the sends so far are on the disk (the composer clears the saved draft then).
    public func written() async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in OutboxDisk.queue.async { c.resume() } }
    }

    /// A revoke or a new pairing: no send stays.
    public func wipe() {
        for p in pending { disk.remove(p.clientId) }
        pending = []
        born = [:]
        taken = [:]
        held = []
        recentlyConfirmed = []
    }

    /// The app's model of this server stopped (a switch to another server, a removal): the requests that run are
    /// cancelled, no send goes again, and no file is written again (a removal deletes the folder after this).
    public func close() {
        closed = true
        held.formUnion(pending.map(\.clientId))
        requests.values.forEach { $0.cancel() }
    }

    /// Tests: the disk writes of every Outbox are done.
    public nonisolated static func waitForDisk() { OutboxDisk.queue.sync {} }

    // MARK: - Inside

    private func post(_ clientId: String) async {
        guard !closed, let k = index(clientId), !held.contains(clientId) else { return }
        pending[k].state = .sending
        let body = pending[k].body
        let result: PendingSend.State?
        var answer: SendAnswer?
        let api = api
        let request = Task { try await api.send(body) }
        requests[clientId] = request
        do {
            answer = try await request.value
            result = nil
        } catch {
            result = Self.state(for: error)
        }
        requests[clientId] = nil
        guard !closed else { return }                         // a stopped server: its sends stay as the file keeps them
        guard let k2 = index(clientId) else { return }        // confirmed or discarded while the request ran
        if let result {
            taken[clientId] = nil
            pending[k2].state = result
            onFailure?(pending[k2])
            return
        }
        // The daemon took the message. The file stays until its row comes (the socket, or a page): the daemon writes
        // the row later, and a restart in between loses the message.
        taken[clientId] = uptime()
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(Self.rowWaitSeconds))
            self?.expireUnconfirmed()
        }
        // `duplicate`: the daemon had this id. Its row may be older than the loaded rows: look in the tail once.
        if answer == .duplicate, let page = try? await api.messages(limit: ChatStore.page, before: nil, around: nil) {
            confirm(page.messages)
        }
    }

    /// A gateway error (`502`, `504`, `52x`, or a `503` with no JSON body: a proxy's, not the daemon's) and no answer
    /// may hide a send that the daemon took: `.unknownResult`. Another status is the daemon's refusal.
    nonisolated static func state(for error: Error) -> PendingSend.State {
        switch error {
        case DaemonError.http(let status, let text, _) where status == 503 && text == String(status): return .unknownResult
        case DaemonError.http(status: 503, _, _): return .failed(unavailableText)
        case DaemonError.http(let status, _, _) where status == 502 || status == 504 || (520...529).contains(status): return .unknownResult
        case DaemonError.http(_, let text, _): return .failed(text)
        case DaemonError.redirected: return .failed(DaemonError.redirectedText)
        default: return .unknownResult           // no answer, a broken answer, a cancel: the daemon may have it
        }
    }

    private func remember(_ p: PendingSend) {
        recentlyConfirmed.append(ConfirmedSend(p, at: now()))
        if recentlyConfirmed.count > 8 { recentlyConfirmed.removeFirst(recentlyConfirmed.count - 8) }
    }

    private func index(_ clientId: String) -> Int? { pending.firstIndex { $0.clientId == clientId } }

    private func remove(at k: Int) {
        let id = pending[k].clientId
        held.remove(id)
        pending.remove(at: k)
        born[id] = nil
        taken[id] = nil
        disk.remove(id)
    }
}

/// A send that a row confirmed: its row as the bubble drew it (the text, the project name, the names of its
/// attachments) and its times. It holds no attachment data.
public struct ConfirmedSend: Sendable, Equatable {
    public var row: SendRow
    public var createdAt: Date
    /// When the row confirmed it.
    public var at: Date
    public var clientId: String { row.clientId }

    public init(_ p: PendingSend, at: Date) {
        row = SendRow(p)
        createdAt = p.createdAt
        self.at = at
    }
}

/// The files of the Outbox: one JSON file for each send, written and removed in order on one serial queue.
final class OutboxDisk: Sendable {
    static let queue = DispatchQueue(label: "dispatch.outbox", qos: .userInitiated)
    let folder: URL

    init(folder: URL) {
        self.folder = folder
    }

    func load() -> [PendingSend] {
        Self.queue.sync {
            let fm = FileManager.default
            guard let names = try? fm.contentsOfDirectory(atPath: folder.path) else { return [] }
            var out: [PendingSend] = []
            for name in names where name.hasSuffix(".json") {
                let url = folder.appendingPathComponent(name)
                if let data = try? Data(contentsOf: url), let p = try? JSONDecoder().decode(PendingSend.self, from: data), "\(p.clientId).json" == name {
                    out.append(p)
                } else {
                    try? fm.removeItem(at: url)          // a broken file is only a lost draft of a send: it goes
                }
            }
            return out.sorted { $0.createdAt < $1.createdAt }
        }
    }

    func write(_ p: PendingSend) {
        let folder = folder
        Self.queue.async {
            let fm = FileManager.default
            if !fm.fileExists(atPath: folder.path) {
                try? fm.createDirectory(at: folder, withIntermediateDirectories: true)
                var f = folder
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try? f.setResourceValues(values)
            }
            guard let data = try? JSONEncoder().encode(p) else { return }
            #if os(iOS)
            try? data.write(to: folder.appendingPathComponent("\(p.clientId).json"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try? data.write(to: folder.appendingPathComponent("\(p.clientId).json"), options: .atomic)
            #endif
        }
    }

    func remove(_ clientId: String) {
        let url = folder.appendingPathComponent("\(clientId).json")
        Self.queue.async { try? FileManager.default.removeItem(at: url) }
    }
}

/// What the transcript draws for a send: the fields of its `user` row to be, so the bubble has the size of that row.
/// Images are named `outbox/<clientId>/<k>.<ext>` (the app draws them from the send's own data); a file is its name.
public struct SendRow: Sendable, Equatable {
    public var clientId: String
    public var text: String
    public var projectName: String?
    public var images: [String]
    public var files: [String]
    public var state: PendingSend.State

    public init(_ p: PendingSend) {
        clientId = p.clientId
        text = p.body.text
        projectName = p.projectName
        images = p.body.images.enumerated().map { k, img in "\(SendRow.imagePrefix)\(p.clientId)/\(k).\(SendRow.ext(img.media_type))" }
        files = p.body.files.map(\.name)
        state = p.state
    }

    public static let imagePrefix = "outbox/"

    /// The send and the index of the image of a name of `images`; nil for another name.
    public static func image(of name: String) -> (clientId: String, index: Int)? {
        guard name.hasPrefix(imagePrefix) else { return nil }
        let parts = name.dropFirst(imagePrefix.count).split(separator: "/")
        guard parts.count == 2, let k = Int(parts[1].split(separator: ".").first ?? "") else { return nil }
        return (String(parts[0]), k)
    }

    static func ext(_ mediaType: String) -> String {
        switch mediaType { case "image/jpeg": "jpg"; case "image/gif": "gif"; case "image/webp": "webp"; default: "png" }
    }
}
