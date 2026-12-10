import Foundation
import Synchronization
import DispatchKit

/// The Reply action of a Chat notification (`CHAT_REPLY`, the text input `REPLY`). It sends the text through the
/// Chat send route with a client id, so a second try cannot send it two times.
///
/// The text is never lost: it goes into the draft before the send (so an app that the system ends in the middle
/// keeps it), and leaves the draft only when the daemon took it. When the send fails (no answer, a 401, a
/// credential that cannot be read), the text stays in the draft and a local notification says so.
@MainActor final class ReplyHandler {
    /// The composer reads the draft again (the Reply changed it in the cache).
    nonisolated static let draftChanged = Notification.Name("dispatch.replyDraftChanged")
    static let notSent = LocalNote(title: "Not sent", body: "Your reply is in the draft.")
    /// The cache key of the draft (`ComposerModel.draftKey`).
    static let draftKey = ComposerModel.draftKey

    /// The whole Reply: the background time is about 30 s, and the owner must learn the result inside it.
    nonisolated static let limit: Duration = .seconds(20)
    /// The first try; the one retry has what is left of `limit`.
    nonisolated static let firstTry: Duration = .seconds(10)

    private let api: ChatAPI?
    private let cache: ChatCache
    private let notify: LocalNotifier
    private let credential: () throws -> String?
    private let clientId: () -> String
    private let sleep: @Sendable (Duration) async -> Void
    /// The send in flight (cancelled at the limit: the cancel reaches the URL session task).
    private var sending: Task<Bool, Never>?
    /// The reply waits here for the first of: the send's end, the limit, `expire()`.
    private var waiter: CheckedContinuation<Bool, Never>?
    private var expired = false

    /// `credential`: the read of the Keychain. A read that throws (a locked Keychain) or gives nil: no send.
    /// The "Not sent" note of this Reply (with several servers it names the server: multi-server review A3).
    private let notSentNote: LocalNote

    init(api: ChatAPI?, cache: ChatCache, notify: LocalNotifier, credential: @escaping () throws -> String? = { "" },
         clientId: @escaping () -> String = ReplyHandler.newClientId,
         sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }, notSent: LocalNote = ReplyHandler.notSent) {
        self.notSentNote = notSent
        self.api = api
        self.cache = cache
        self.notify = notify
        self.credential = credential
        self.clientId = clientId
        self.sleep = sleep
    }

    /// `r-` and a UUID: 38 characters of `[A-Za-z0-9-]`.
    nonisolated static func newClientId() -> String { "r-" + UUID().uuidString }

    /// The background task's time is up: the send is cancelled and the Reply ends as "Not sent" (its text is in
    /// the draft). Nothing is sent after this.
    func expire() {
        expired = true
        finish(false)
    }

    /// True when the daemon took the text inside the limit. A text of only white space does nothing. The text is
    /// in the draft before the send; at the limit, at `expire()`, or at a failure it stays there and "Not sent" shows.
    @discardableResult func reply(_ raw: String) async -> Bool {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return false }
        let before = cache.value(Self.draftKey)
        let withReply = (before?.isEmpty ?? true) ? text : "\(before!)\n\(text)"
        setDraft(withReply)

        guard !expired, let api, (try? credential()).flatMap({ $0 }) != nil else { return await failed() }
        let body = SendBody(text: text, project: nil, images: [], files: [], clientId: clientId())
        let sleep = sleep
        let send = Task { await Self.send(body, api: api, sleep: sleep) }
        sending = send
        let limit = Task { [weak self] in
            await sleep(Self.limit)
            if !Task.isCancelled { self?.finish(false) }
        }
        Task { [weak self] in
            let ok = await send.value
            self?.finish(ok)
        }
        let ok = await withCheckedContinuation { waiter = $0 }
        limit.cancel()
        guard ok else { return await failed() }
        // The daemon took it: the draft goes back to what it was, unless the owner changed it meanwhile.
        if cache.value(Self.draftKey) == withReply { setDraft(before) }
        return true
    }

    /// The first of the send's end, the limit and the expiry: one time. Any other result ends the send in flight.
    private func finish(_ ok: Bool) {
        guard let w = waiter else { return }
        waiter = nil
        if !ok { sending?.cancel() }
        sending = nil
        w.resume(returning: ok)
    }

    /// A first try with a limit of 10 s, then (no answer) one retry with the same client id. A cancel (the limit
    /// of the whole Reply) ends it, and no retry starts after a cancel.
    nonisolated private static func send(_ body: SendBody, api: ChatAPI, sleep: @escaping @Sendable (Duration) async -> Void) async -> Bool {
        switch await attempt(body, api: api, within: firstTry, sleep: sleep) {
        case .accepted: return true
        case .refused: return false
        case .noAnswer:
            guard !Task.isCancelled else { return false }
            return await attempt(body, api: api, within: nil, sleep: sleep) == .accepted
        }
    }

    private enum Attempt: Sendable { case accepted, refused, noAnswer }

    /// One send. `within` ends it with no answer, and a cancel of the caller ends it: either one cancels the
    /// request (URLSession cancels its task) and returns at once, also when the request does not end.
    nonisolated private static func attempt(_ body: SendBody, api: ChatAPI, within: Duration?,
                                            sleep: @escaping @Sendable (Duration) async -> Void) async -> Attempt {
        let request = Task<Attempt, Never> {
            do {
                _ = try await api.send(body)
                return .accepted
            } catch DaemonError.unreachable(let code) where code != .cancelled {
                return .noAnswer
            } catch DaemonError.notProven(.unreachable(let code)) where code != .cancelled {
                return .noAnswer
            } catch {
                return .refused
            }
        }
        let race = Race()
        let result = await withTaskCancellationHandler {
            await withCheckedContinuation { (c: CheckedContinuation<Attempt, Never>) in
                race.set(c)
                Task { race.win(await request.value) }
                if let within { Task { await sleep(within); race.win(.noAnswer) } }
                if Task.isCancelled { race.win(.noAnswer) }
            }
        } onCancel: {
            race.win(.noAnswer)
        }
        request.cancel()
        return result
    }

    /// The first of the request's end, its limit and a cancel.
    private final class Race: Sendable {
        private let waiter = Mutex<CheckedContinuation<Attempt, Never>?>(nil)
        func set(_ c: CheckedContinuation<Attempt, Never>) { waiter.withLock { $0 = c } }
        func win(_ a: Attempt) { waiter.withLock { w in defer { w = nil }; return w }?.resume(returning: a) }
    }

    private func failed() async -> Bool {
        await notify.show(notSentNote)
        return false
    }

    private func setDraft(_ value: String?) {
        cache.set(Self.draftKey, (value?.isEmpty ?? true) ? nil : value)
        NotificationCenter.default.post(name: Self.draftChanged, object: nil)
    }
}
