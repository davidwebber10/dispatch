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
    public var filter: Filter = .all

    private let api: InboxAPI

    public init(api: InboxAPI) { self.api = api }

    public func load() async {
        let f = filter
        do {
            let p = try await api.inbox(unreadOnly: f == .unread, limit: Self.page, before: nil)
            guard f == filter else { return }               // the filter changed while it loaded: that load wins
            drops = p.drops; hasMore = p.hasMore; unread = p.unread; loaded = true; error = nil
        } catch { self.error = Self.text(error) }
    }

    public func loadMore() async {
        guard hasMore, let before = drops.last?.createdAt else { return }
        let f = filter
        guard let p = try? await api.inbox(unreadOnly: f == .unread, limit: Self.page, before: before), f == filter else { return }
        let known = Set(drops.map(\.id))
        drops += p.drops.filter { !known.contains($0.id) }
        hasMore = p.hasMore; unread = p.unread
    }

    /// The count of the badge on the tray button of Chat.
    public func refreshUnread() async {
        if let u = try? await api.unread() { unread = u.total }
    }

    /// `plugin:data` of the Inbox: read that drop again (or remove it) and the unread count. Other events: nothing.
    public func apply(_ event: ServerEvent) async {
        guard case .pluginData(let id, let key, let deleted) = event, id == Self.pluginId, key.hasPrefix(Self.keyPrefix) else { return }
        let dropId = String(key.dropFirst(Self.keyPrefix.count))
        guard !dropId.isEmpty else { return }
        if deleted {
            drops.removeAll { $0.id == dropId }
        } else {
            do { put(try await api.drop(dropId)) }
            catch DaemonError.http(status: 404, _) { drops.removeAll { $0.id == dropId } }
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

    public func markAllRead() async {
        let before = (drops, unread)
        for k in drops.indices { drops[k].read = true }
        unread = 0
        do { try await api.markAllRead() } catch { (drops, unread) = before }
    }

    public func delete(_ id: String) async {
        guard let k = drops.firstIndex(where: { $0.id == id }) else { return }
        let gone = drops.remove(at: k)
        if !gone.read { unread = max(0, unread - 1) }
        do { try await api.delete(id) }
        catch DaemonError.http(status: 404, _) {}
        catch { await load() }
    }

    /// The pairing ended: nothing of the old Mac stays.
    public func clear() { drops = []; unread = 0; hasMore = false; loaded = false; error = nil }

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
        case DaemonError.http(_, let e): e
        case DaemonError.unreachable: "No answer from the Mac."
        default: "The Inbox could not load."
        }
    }
}
