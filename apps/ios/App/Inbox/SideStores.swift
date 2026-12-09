import Foundation
import Synchronization
import DispatchKit

/// The stores beside the conversation: the Inbox (Task 27) and the Threads sheet (Task 30).
/// `AppModel.side` holds them; the events of the socket come in through `apply(_:)`.
@MainActor final class SideStores {
    let api = ClientBox()
    let inbox: InboxStore
    let threads: ThreadsStore
    /// Where the Inbox is (Task 28): open, the item page, Send a secret.
    let nav = InboxNavigation()

    init() {
        // The files of Inbox items that an earlier run left (a crash, a kill in the background) go at each start.
        InboxFileLoader.removeAll()
        inbox = InboxStore(api: api)
        threads = ThreadsStore(api: api, sleep: { try? await Task.sleep(for: $0) })
    }

    /// The client of the moment (ChatSideButtons sets it when Chat shows). A new client (a new pairing)
    /// drops what the stores held for the old one.
    func attach(_ client: DaemonClient?) {
        guard api.set(client) else { return }
        inbox.clear()
        threads.clear()
    }

    // MARK: Voice
    /// The voice call takes the voice:* events (Task 29; VoiceLayer sets it).
    var onVoice: ((ServerEvent) -> Void)?

    /// Each event of the socket, after Chat took it.
    func apply(_ event: ServerEvent) {
        onVoice?(event)
        switch event {
        case .pluginData:
            let inbox = inbox
            Task { await inbox.apply(event) }
            nav.apply(event)
        case .terminal:
            threads.apply(event)
        default:
            break
        }
    }
}

/// The routes of the Inbox and of the threads, on the client of the moment. With no client each call
/// fails as if there were no network.
final class ClientBox: Sendable {
    private let current = Mutex<DaemonClient?>(nil)

    /// True when the client changed.
    @discardableResult func set(_ client: DaemonClient?) -> Bool {
        current.withLock { c in
            defer { c = client }
            return c !== client
        }
    }

    func client() throws -> DaemonClient {
        guard let c = current.withLock({ $0 }) else { throw DaemonError.unreachable(.notConnectedToInternet) }
        return c
    }
}

extension ClientBox: InboxAPI {
    func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage { try await client().inbox(unreadOnly: unreadOnly, limit: limit, before: before) }
    func unread() async throws -> InboxUnread { try await client().unread() }
    func drop(_ id: String) async throws -> InboxDrop { try await client().drop(id) }
    func markRead(_ id: String) async throws -> InboxDrop { try await client().markRead(id) }
    func markAllRead() async throws { try await client().markAllRead() }
    func delete(_ id: String) async throws { try await client().delete(id) }
    func secret(_ id: String) async throws -> String { try await client().secret(id) }
}

/// The time that the lists show. A DEBUG build takes `-now <ISO time>`, so a scene looks like its mockup.
enum SceneClock {
    static var now: Date {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-now"), i + 1 < args.count, let d = InboxPreview.parse(args[i + 1]) { return d }
        #endif
        return Date()
    }
}

extension ClientBox: ThreadsAPI {
    func projects() async throws -> ProjectsPage { try await client().projects() }
    func bell(_ id: String) async throws -> Bool { try await client().bell(id) }
    func setBell(_ id: String, on: Bool) async throws { try await client().setBell(id, on: on) }
    func archive(_ id: String) async throws { try await client().archive(id) }
}
