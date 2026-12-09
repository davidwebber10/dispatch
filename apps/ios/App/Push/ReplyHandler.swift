import Foundation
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

    private let api: ChatAPI?
    private let cache: ChatCache
    private let notify: LocalNotifier
    private let credential: () throws -> String?
    private let clientId: () -> String

    /// `credential`: the read of the Keychain. A read that throws (a locked Keychain) or gives nil: no send.
    init(api: ChatAPI?, cache: ChatCache, notify: LocalNotifier, credential: @escaping () throws -> String? = { "" },
         clientId: @escaping () -> String = ReplyHandler.newClientId) {
        self.api = api
        self.cache = cache
        self.notify = notify
        self.credential = credential
        self.clientId = clientId
    }

    /// `r-` and a UUID: 38 characters of `[A-Za-z0-9-]`.
    nonisolated static func newClientId() -> String { "r-" + UUID().uuidString }

    /// True when the daemon took the text. A text of only white space does nothing.
    @discardableResult func reply(_ raw: String) async -> Bool {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return false }
        let before = cache.value(Self.draftKey)
        let withReply = (before?.isEmpty ?? true) ? text : "\(before!)\n\(text)"
        setDraft(withReply)

        guard let api, (try? credential()).flatMap({ $0 }) != nil else { return await failed() }
        let body = SendBody(text: text, project: nil, images: [], files: [], clientId: clientId())
        var tries = 0
        while true {
            tries += 1
            do {
                _ = try await api.send(body)
                break
            } catch DaemonError.unreachable(let code) where tries < 2 && code != .cancelled {
                continue                                         // one more time, with the same client id
            } catch {
                return await failed()
            }
        }
        // The daemon took it: the draft goes back to what it was, unless the owner changed it meanwhile.
        if cache.value(Self.draftKey) == withReply { setDraft(before) }
        return true
    }

    private func failed() async -> Bool {
        await notify.show(Self.notSent)
        return false
    }

    private func setDraft(_ value: String?) {
        cache.set(Self.draftKey, (value?.isEmpty ?? true) ? nil : value)
        NotificationCenter.default.post(name: Self.draftChanged, object: nil)
    }
}
