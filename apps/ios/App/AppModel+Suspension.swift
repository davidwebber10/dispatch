import SwiftUI
import UIKit
import DispatchKit

/// The thread pages that are open (weak: a page that went away is not kept).
@MainActor final class ThreadPageList {
    private var pages: [WeakPage] = []
    private struct WeakPage { weak var page: ThreadPage? }

    func add(_ page: ThreadPage) {
        pages.removeAll { $0.page == nil || $0.page === page }
        pages.append(WeakPage(page: page))
    }

    var all: [ThreadPage] { pages.compactMap(\.page) }
}

extension AppModel {
    /// A thread page that opened (the background discards it, the foreground opens it again).
    func register(_ page: ThreadPage) { threadPages.add(page) }

    /// The scene's phase changed. `.background`: the open thread pages are discarded and the client's proof is
    /// dropped, inside a background task (security check 3, T2), so nothing that carries the cookie stays alive while
    /// the app is suspended (a web content process can resume before the app's first task after the wake). A wake in
    /// the background (a notification Reply) then proves the address first. `.active`: the normal foreground path
    /// (`sceneBecameActive`: a new proof, and the pages open again). `.inactive` (the app switcher, a system alert,
    /// Face ID) changes nothing: the owner keeps the page. Security check 4, F1: from `.background` until `.active`
    /// the client's gate is not active (it keeps no proof: each request proves first) and the socket does not connect
    /// again on plain http on the direct route. `started`: false before the first start ended (only the gate's state
    /// changes at `.active`).
    @discardableResult
    func scenePhaseChanged(_ phase: ScenePhase, tasks: BackgroundTasks = LiveBackgroundTasks(), started: Bool = true) -> Task<Void, Never> {
        guard !stopped else { return Task {} }      // MARK: Servers (security A4)
        switch phase {
        case .active:
            let activity = setActivity(true)
            guard started else { return activity }
            return Task { await activity.value; await sceneBecameActive() }
        case .background: return sceneEnteredBackground(tasks: tasks)
        default: return Task {}
        }
    }

    /// The app's state at launch: false for a launch in the background.
    static var launchedActive: Bool { UIApplication.shared.applicationState != .background }

    /// The state of the client's gate and of its socket, in the order of the phases (one change after the other).
    @discardableResult
    func setActivity(_ value: Bool) -> Task<Void, Never> {
        appActive = value
        let client = client, socket = socket, previous = activity
        let task = Task {
            await previous?.value
            await client?.setProofActive(value)
            if client?.proofNeeded == true { await socket?.setActive(value) }
        }
        activity = task
        return task
    }

    private func sceneEnteredBackground(tasks: BackgroundTasks) -> Task<Void, Never> {
        let pages = threadPages.all
        pages.forEach { $0.willSuspend() }          // at once: no page opens from now
        let inactive = setActivity(false)
        return Task {
            await BackgroundWork.run(tasks, name: "dispatch.background", onExpire: { pages.forEach { $0.dropNow() } }) {
                await inactive.value                    // not active (the proof drops) before the pages are discarded
                for p in pages { await p.suspend() }
            }
        }
    }

    /// The foreground: each page that the background discarded opens again (a proof first).
    func resumeThreadPages() {
        for p in threadPages.all { Task { await p.resume() } }
    }
}
