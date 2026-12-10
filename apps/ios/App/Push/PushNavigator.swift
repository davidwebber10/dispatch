import Foundation
import DispatchKit

/// What a tap opens on the screen (ChatSideButtons shows it).
enum PushTarget: Equatable, Sendable {
    /// Chat, with no cover over it.
    case chat
    /// The page of a thread.
    case thread(PaneThread)
    /// The Inbox; `item`: the drop that the tap opened (it is marked read).
    case inbox(item: String?)
}

/// One request to open a place. A new id each time, so the same place opens again after a second tap.
struct PushOpen: Equatable, Sendable {
    let id = UUID()
    let target: PushTarget
}

/// The places of the app that a tap reaches. `AppModel` is the real one (`AppModel+Push.swift`).
@MainActor protocol PushPlaces: AnyObject {
    /// The app has a credential and an address. False: a tap opens nothing and is not kept.
    var pushPaired: Bool { get }
    /// Chat at the row `i`; the tail when `i` is nil, or when that row is not there any more.
    func showChat(at i: Int?) async
    /// The thread of a notification; nil when it is not there any more.
    func threadPage(terminalId: String, sessionId: String?) async -> PaneThread?
    /// False when the Inbox item is not there any more.
    func dropExists(_ id: String) async -> Bool
    func present(_ target: PushTarget)
    /// The handler of a Reply (nil: not paired).
    func replyHandler() async -> ReplyHandler?
}

/// Where a tap on a notification goes, and when. A tap from a cold start waits (in memory only) until the app
/// drew its cache and checked the pairing; a tap while the app is not paired opens nothing and is dropped.
@MainActor final class PushNavigator {
    weak var places: PushPlaces?
    /// The tap of a cold start, until the app is ready.
    private(set) var pending: PushPayload?
    private var ready = false

    func tapped(_ payload: PushPayload) async {
        guard let places, places.pushPaired else { pending = nil; return }
        guard ready else { pending = payload; return }
        await go(payload, places)
    }

    /// The app drew the cache, checked the pairing and loaded the tail.
    func becameReady() async {
        ready = true
        guard let p = pending else { return }
        pending = nil
        guard let places, places.pushPaired else { return }
        await go(p, places)
    }

    /// The pairing ended (a revoke, a disconnect, a new pairing): the tap that waits goes too.
    func forget() {
        pending = nil
        ready = false
    }

    private func go(_ payload: PushPayload, _ places: PushPlaces) async {
        switch destination(for: payload) {
        case .chat(let i):
            await chat(i, places)
        case .threads(let terminalId?, let sessionId):
            if let t = await places.threadPage(terminalId: terminalId, sessionId: sessionId) { places.present(.thread(t)) }
            else { await chat(nil, places) }
        case .threads(nil, _):
            await chat(nil, places)
        case .inboxItem(let id):
            if await places.dropExists(id) { places.present(.inbox(item: id)) }
            else { await chat(nil, places) }
        case .inbox:
            places.present(.inbox(item: nil))
        }
    }

    private func chat(_ i: Int?, _ places: PushPlaces) async {
        places.present(.chat)
        await places.showChat(at: i)
    }
}
