import Foundation
import Observation

/// The Inbox routes (`packages/core/src/routes/inbox.ts`). Each throws `DaemonError`.
public protocol InboxAPI: Sendable {
    /// `GET /api/inbox?unread=1&limit=&before=<createdAt>`, newest first.
    func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage
    /// `GET /api/inbox/unread`.
    func unread() async throws -> InboxUnread
    /// `GET /api/inbox/drops/<id>` (the answer is `{drop}`).
    func drop(_ id: String) async throws -> InboxDrop
    /// `POST /api/inbox/drops/<id>/read` (the answer is `{drop}`).
    func markRead(_ id: String) async throws -> InboxDrop
    /// `POST /api/inbox/read`.
    func markAllRead() async throws
    /// `DELETE /api/inbox/drops/<id>` (204).
    func delete(_ id: String) async throws
    /// `GET /api/inbox/drops/<id>/secret` gives `{value}`; `410` when it is expired. The value is never kept.
    func secret(_ id: String) async throws -> String
}

private struct DropAnswer: Decodable, Sendable { var drop: InboxDrop }
private struct SecretAnswer: Decodable, Sendable { var value: String }

extension DaemonClient: InboxAPI {
    public func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage {
        var q = ["limit": String(limit)]
        if unreadOnly { q["unread"] = "1" }
        if let before { q["before"] = before }
        return try await get("/api/inbox", query: q)
    }
    public func unread() async throws -> InboxUnread { try await get("/api/inbox/unread") }
    public func drop(_ id: String) async throws -> InboxDrop { (try await get("/api/inbox/drops/\(Self.segment(id))") as DropAnswer).drop }
    public func markRead(_ id: String) async throws -> InboxDrop {
        (try await send("POST", "/api/inbox/drops/\(Self.segment(id))/read", body: [String: String]()) as DropAnswer).drop
    }
    public func markAllRead() async throws { _ = try await call("POST", "/api/inbox/read", body: Data("{}".utf8)) }
    public func delete(_ id: String) async throws { _ = try await call("DELETE", "/api/inbox/drops/\(Self.segment(id))") }
    public func secret(_ id: String) async throws -> String { (try await get("/api/inbox/drops/\(Self.segment(id))/secret") as SecretAnswer).value }

    /// One path segment: an id with a "/" or a "?" cannot change the route.
    nonisolated static func segment(_ id: String) -> String {
        id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.~"))) ?? id
    }
}

/// The Inbox list (screen 5): the drops of one page and more, the unread count, live by `plugin:data`.
/// The store never holds a secret's value: the list has none (`text` is null for a secret).
@MainActor @Observable public final class InboxStore {
    public enum Filter: Sendable, Equatable { case all, unread }
    public static let page = 60
    /// The plugin id and the key prefix of a drop in `plugin:data`.
    public static let pluginId = "previews", keyPrefix = "preview:"

    public private(set) var drops: [InboxDrop] = []
    public private(set) var unread = 0
    public private(set) var hasMore = false
    /// True after the first page arrived.
    public private(set) var loaded = false
    /// The error of the last load; nil after an answer.
    public private(set) var error: String?
    /// Unread hides the read rows at once, before its page comes (review D13): the rows of All never show under it.
    public var filter: Filter = .all {
        didSet { if filter == .unread && oldValue != .unread { drops.removeAll(where: \.read) } }
    }

    private let api: InboxAPI
    /// Goes up at each event that changed a drop; `touched` has the count of the last event of each drop.
    @ObservationIgnored private var running: Running?
    @ObservationIgnored private var events = 0
    @ObservationIgnored private var touched: [String: Int] = [:]
    /// Goes up at each count that the daemon gave: a failed write does not put back an older count over it.
    @ObservationIgnored private var unreadAnswers = 0

    public init(api: InboxAPI) { self.api = api }

    /// The first page. A page made before an event that arrived while it loaded is merged by id (the event's drop
    /// wins, a drop that the event deleted stays out, the count of the event stays), then the page loads again once.
    /// One load of the first page (review G9e): a call while a load of the same filter runs waits for that load, so
    /// the Inbox layer and the Inbox screen, which both ask when the Inbox opens, make one request.
    public func load() async {
        if let r = running, r.filter == filter { await r.task.value; return }
        let r = Running(filter: filter, task: Task { await self.fetch() })
        running = r
        await r.task.value
        if running?.task == r.task { running = nil }
    }

    private struct Running { let filter: Filter; let task: Task<Void, Never> }

    private func fetch() async {
        for attempt in 0..<2 {
            let f = filter
            let seen = events
            do {
                let p = try await api.inbox(unreadOnly: f == .unread, limit: Self.page, before: nil)
                guard f == filter else { return }               // the filter changed while it loaded: that load wins
                let late = events != seen
                let current = drops
                drops = p.drops; hasMore = p.hasMore; loaded = true; error = nil
                guard late else { setUnread(p.unread); return }
                for (id, n) in touched where n > seen {
                    drops.removeAll { $0.id == id }
                    if let d = current.first(where: { $0.id == id }) { put(d) }
                }
                if attempt == 1 { return }
            } catch { self.error = Self.text(error); return }
        }
    }

    /// The first load of the list: nothing when it is loaded, else `load()` (which joins a load that runs).
    public func loadOnce() async { if !loaded { await load() } }

    public func loadMore() async {
        guard hasMore, let before = drops.last?.createdAt else { return }
        let f = filter
        guard let p = try? await api.inbox(unreadOnly: f == .unread, limit: Self.page, before: before), f == filter else { return }
        let known = Set(drops.map(\.id))
        drops += p.drops.filter { !known.contains($0.id) }
        hasMore = p.hasMore; setUnread(p.unread)
    }

    /// The count of the badge on the tray button of Chat.
    public func refreshUnread() async {
        if let u = try? await api.unread() { setUnread(u.total) }
    }

    /// `plugin:data` of the Inbox: read that drop again (or remove it) and the unread count. Other events: nothing.
    public func apply(_ event: ServerEvent) async {
        guard case .pluginData(let id, let key, let deleted) = event, id == Self.pluginId, key.hasPrefix(Self.keyPrefix) else { return }
        let dropId = String(key.dropFirst(Self.keyPrefix.count))
        guard !dropId.isEmpty else { return }
        events += 1
        touched[dropId] = events
        if deleted {
            drops.removeAll { $0.id == dropId }
        } else {
            do { put(try await api.drop(dropId)) }
            catch DaemonError.http(status: 404, _, _) { drops.removeAll { $0.id == dropId } }
            catch {}
        }
        await refreshUnread()
    }

    /// The owner opened a drop: mark it read when it is not. A second open makes no call.
    public func open(_ id: String) async {
        guard let k = drops.firstIndex(where: { $0.id == id }), !drops[k].read else { return }
        drops[k].read = true
        unread = max(0, unread - 1)
        do { put(try await api.markRead(id)) }
        catch {
            if let k = drops.firstIndex(where: { $0.id == id }) { drops[k].read = false }
            unread += 1
        }
    }

    /// A failure puts back only what this call changed: the read mark of the drops that it marked, and the count
    /// when no newer count came from the daemon.
    public func markAllRead() async {
        let marked = Set(drops.filter { !$0.read }.map(\.id))
        let before = unread, answers = unreadAnswers, seen = events
        for k in drops.indices { drops[k].read = true }
        unread = 0
        do { try await api.markAllRead() } catch {
            // A drop that an event brought again meanwhile has the daemon's own read mark: it stays as it is.
            for k in drops.indices where marked.contains(drops[k].id) && (touched[drops[k].id] ?? 0) <= seen { drops[k].read = false }
            if unreadAnswers == answers { unread = before }
        }
    }

    /// Delete: the row goes at once. Nil when the Mac deleted it (or no longer had it); else the reason, and the list
    /// loads again so the item comes back (review G9f).
    @discardableResult
    public func delete(_ id: String) async -> String? {
        guard let k = drops.firstIndex(where: { $0.id == id }) else { return nil }
        let gone = drops.remove(at: k)
        if !gone.read { unread = max(0, unread - 1) }
        do { try await api.delete(id); return nil }
        catch DaemonError.http(status: 404, _, _) { return nil }
        catch {
            let reason = Self.text(error)
            await load()
            return reason
        }
    }

    /// The pairing ended: nothing of the old Mac stays.
    public func clear() { drops = []; unread = 0; hasMore = false; loaded = false; error = nil; touched = [:] }

    private func setUnread(_ n: Int) {
        unread = n
        unreadAnswers += 1
    }

    /// A drop from an answer: in its place when the list has it; else in the order of `createdAt` (newest first).
    private func put(_ d: InboxDrop) {
        if let k = drops.firstIndex(where: { $0.id == d.id }) { drops[k] = d; return }
        if filter == .unread && d.read { return }
        let k = drops.firstIndex { $0.createdAt < d.createdAt } ?? drops.endIndex
        if k == drops.endIndex && hasMore { return }        // older than the loaded page: a later page has it
        drops.insert(d, at: k)
    }

    private static func text(_ error: Error) -> String {
        switch error {
        case DaemonError.http(_, let e, _): e
        case DaemonError.unreachable: "No answer from the Mac."
        default: "The Inbox could not load."
        }
    }
}
