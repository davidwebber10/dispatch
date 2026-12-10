import Foundation
import DispatchKit

/// The places that a tap on a notification reaches, and the client of a Reply.
extension AppModel: PushPlaces {
    /// A credential that cannot be read now (a locked Keychain) counts as paired: a tap waits for the app and a
    /// Reply keeps its text in the draft. Only "no credential" or no address is "not paired".
    var pushPaired: Bool {
        guard address != nil else { return false }
        do { return try environment.credentials.read() != nil } catch { return true }
    }

    func showChat(at i: Int?) async {
        if let i {
            await chat.open(at: i)
            if chat.rows.contains(where: { $0.i == i }) { return }
        }
        // No row (it is gone, or no answer): the tail.
        if !chat.atTail || chat.focus != nil { await chat.backToLatest() }
    }

    func threadPage(terminalId: String, sessionId: String?) async -> PaneThread? {
        struct Terminal: Decodable, Sendable { var sessionId: String?; var label: String? }
        let known = side.threads.groups.flatMap(\.threads).first { $0.id == terminalId }
        var session = sessionId ?? known?.project
        var label = known?.label
        if let client {
            do {
                // The id passed PushPayload's check ([A-Za-z0-9_.:-], not "." or ".."): it cannot change the route.
                let t: Terminal = try await client.get("/api/terminals/\(terminalId)", limit: Self.shortAnswerLimit)
                session = t.sessionId ?? session
                label = t.label ?? label
            } catch DaemonError.http(status: 404, _, _) {
                return nil                                       // the thread is not there any more
            } catch DaemonError.notProven {
                // The address did not prove that it is the Mac (security review 2, B1): the thread screen opens with
                // the app's error state and makes no web view (`ThreadPage` loads nothing before a good proof).
            } catch {}
        }
        guard let session else { return nil }
        return PaneThread(id: terminalId, project: session, label: (label?.isEmpty ?? true) ? "Thread" : label!, harness: "",
                          state: .idle, startedBy: "", startedAt: "", lastActivityAt: nil, question: nil, structured: false)
    }

    func dropExists(_ id: String) async -> Bool {
        guard let client else { return true }
        do { _ = try await client.drop(id); return true }
        catch DaemonError.http(status: 404, _, _) { return false }
        catch { return true }                                    // no answer: the Inbox opens and says why
    }

    func present(_ target: PushTarget) { push.present(target) }

    /// The Inbox unread count again, then the app icon's badge set to it: after each refresh and at each
    /// foreground, also when the count did not change (an older badge would stay on the icon).
    func refreshUnread() async {
        guard let client, !stopped else { return }
        side.attach(connection)
        await side.inbox.refreshUnread()
        guard !stopped else { return }              // MARK: Servers (A2: only the active server sets the badge)
        await push.badge(side.inbox.unread)
    }

    /// A Reply with the client of the moment, or (a launch in the background, before the app connected) a client
    /// made from the address and the Keychain. Not paired: no client, and the text goes to the draft.
    func replyHandler() async -> ReplyHandler? {
        var api: ChatAPI? = client
        if api == nil, pushPaired, address != nil, !stopped {
            // Its own client with a plan of its own (one read of the route), behind its own gate (security A1): on plain
            // http on the direct route the Reply proves the address first.
            if let plan = try? await makePlan(route) {
                api = environment.makeClient(.first, plan: plan, proofActive: appActive)
            }
        }
        let note = namesServerInNotes() ? LocalNote(title: "Not sent", body: "Your reply is in the draft of \(macName).") : ReplyHandler.notSent
        return ReplyHandler(api: api, cache: composerCache, notify: push.system, credential: environment.credentials.read, notSent: note)
    }
}
