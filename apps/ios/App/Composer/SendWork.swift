import Foundation
import DispatchKit

/// A send must not stop when the owner locks the phone (final review R2): each path that sends (a text, a send with
/// attachments, "Send again") runs inside a background task. When the system's time is up the send is interrupted
/// (`Outbox.interrupt`): a request that runs becomes "Not confirmed", one that had not started "Not sent". It is not lost
/// (its file stays) and not sent twice (a Retry carries the same `clientId`).
@MainActor enum SendWork {
    static let name = "dispatch.send"

    /// The work of one send from the tap: `body` puts the send in the Outbox and delivers it. It tells `started` the
    /// `clientId` as soon as it has one, so an expiry interrupts that send (an expiry before then interrupts it at once).
    static func run(tasks: BackgroundTasks, _ body: @MainActor (_ started: @escaping @MainActor (String, Outbox) -> Void) async -> Void) async {
        @MainActor final class Current {
            var send: (id: String, outbox: Outbox)?
            var expired = false
        }
        let current = Current()
        await BackgroundWork.run(tasks, name: name, onExpire: {
            current.expired = true
            if let s = current.send { s.outbox.interrupt(s.id) }
        }) {
            await body { id, outbox in
                current.send = (id, outbox)
                if current.expired { outbox.interrupt(id) }
            }
        }
    }

    /// "Send again" (and Retry): the same body with the same `clientId`, inside a background task.
    static func retry(_ outbox: Outbox, _ clientId: String, tasks: BackgroundTasks = LiveBackgroundTasks()) async {
        await BackgroundWork.run(tasks, name: name, onExpire: { outbox.interrupt(clientId) }) {
            await outbox.retry(clientId)
        }
    }
}
