import SwiftUI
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
    /// Face ID) changes nothing: the owner keeps the page.
    @discardableResult
    func scenePhaseChanged(_ phase: ScenePhase, tasks: BackgroundTasks = LiveBackgroundTasks()) -> Task<Void, Never> {
        switch phase {
        case .active: return Task { await sceneBecameActive() }
        case .background: return sceneEnteredBackground(tasks: tasks)
        default: return Task {}
        }
    }

    private func sceneEnteredBackground(tasks: BackgroundTasks) -> Task<Void, Never> {
        let pages = threadPages.all
        pages.forEach { $0.willSuspend() }          // at once: no page opens from now
        let client = client
        return Task {
            await BackgroundWork.run(tasks, name: "dispatch.background", onExpire: { pages.forEach { $0.dropNow() } }) {
                for p in pages { await p.suspend() }
                await client?.forgetProof()             // after the pages: a drop event must not open a page again
            }
        }
    }

    /// The foreground: each page that the background discarded opens again (a proof first).
    func resumeThreadPages() {
        for p in threadPages.all { Task { await p.resume() } }
    }
}
