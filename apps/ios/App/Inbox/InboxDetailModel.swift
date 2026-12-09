import Foundation
import Observation
import DispatchKit

/// One Inbox item's page: the drop (from the list at once, then fresh from the Mac), its read mark and Delete.
/// It never holds a secret's value (a drop answer has none; `SecretReveal` fetches it on request).
@MainActor @Observable final class InboxDetailModel {
    enum Phase: Equatable { case loading, ready, failed(String), gone, deleted }
    /// Why the last Delete failed; nil after a new try (review G9f).
    private(set) var deleteProblem: String?

    static let goneText = "This item is no longer in the Inbox."

    let id: String
    private(set) var drop: InboxDrop?
    /// The kind to draw, worked out one time for each drop (off the main thread for a drop with no kind: the
    /// detection reads the whole text). Nil until it is known; the views read only this.
    private(set) var kind: InboxKind?
    private(set) var phase: Phase

    @ObservationIgnored private let store: InboxStore
    @ObservationIgnored private let api: InboxAPI

    init(id: String, store: InboxStore, api: InboxAPI) {
        self.id = id
        self.store = store
        self.api = api
        let d = store.drops.first { $0.id == id }
        drop = d
        kind = d.flatMap { $0.kind == .unknown ? nil : $0.kind }
        phase = d == nil ? .loading : .ready
    }

    /// A drop to show, and its kind: the drop's own kind at once, else the detection off the main thread. A detection
    /// that ends after another drop came is dropped.
    private func take(_ d: InboxDrop) async {
        let changed = drop != d
        drop = d
        if d.kind != .unknown { kind = d.kind; return }
        guard changed || kind == nil else { return }
        let k = await Task.detached(priority: .userInitiated) { InboxItem.kind(of: d) }.value
        if drop == d { kind = k }
    }

    /// Marks the item read (the store's optimistic mark when the list has it; else the route and the count again),
    /// then reads it fresh. A 404 closes the page.
    func load() async {
        if let d = store.drops.first(where: { $0.id == id }) {
            if !d.read { await store.open(id) }
            if let now = store.drops.first(where: { $0.id == id }) { await take(now) }
        }
        do {
            var fresh = try await api.drop(id)
            if !fresh.read && !store.drops.contains(where: { $0.id == id }) {
                // Not in the list (a notification, an older page): the route itself, then the badge.
                if let marked = try? await api.markRead(id) { fresh = marked }
                await store.refreshUnread()
            }
            await take(fresh)
            if phase != .deleted { phase = .ready }
        } catch DaemonError.http(status: 404, _, _) {
            if phase != .deleted { phase = .gone }
        } catch {
            if drop == nil { phase = .failed(Self.text(error)) }
        }
    }

    /// A `plugin:data` event for this item: deleted closes the page; a change reads the item again (a 404 closes it).
    func dropChanged(deleted: Bool) async {
        guard phase == .ready || phase == .loading else { return }
        if deleted { phase = .gone; return }
        do { await take(try await api.drop(id)); phase = .ready }
        catch DaemonError.http(status: 404, _, _) { phase = .gone }
        catch {}
    }

    /// Delete (after the owner said yes): the store's delete when the list has the item, else the route.
    /// A Delete that fails keeps the page and gives the reason in `deleteProblem` (review G9f).
    func delete() async {
        deleteProblem = nil
        if store.drops.contains(where: { $0.id == id }) {
            if let reason = await store.delete(id) { deleteProblem = Self.notDeleted(reason) } else { phase = .deleted }
            return
        }
        do { try await api.delete(id); phase = .deleted }
        catch DaemonError.http(status: 404, _, _) { phase = .deleted }
        catch { deleteProblem = Self.notDeleted(Self.text(error)) }
    }

    static func notDeleted(_ reason: String) -> String { "Not deleted. \(reason)" }

    private static func text(_ error: Error) -> String {
        switch error {
        case DaemonError.http(_, let e, _): e
        case DaemonError.unreachable: "No answer from the Mac."
        default: "The item could not load."
        }
    }
}
