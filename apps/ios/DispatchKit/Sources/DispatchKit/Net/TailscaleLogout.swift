import Foundation
import Synchronization

/// The logout of the built-in node at the control server (review F10e). The logout needs a running node: a stopped
/// node is started for it first. The start and the logout have one limit together (10 s). True only when the
/// control server took the logout; the caller then stops the node and deletes its state folder either way.
public func tailscaleLogout(nodeRunning: Bool,
                            startForLogout: @escaping @Sendable () async throws -> Void,
                            logout: @escaping @Sendable () async -> Bool,
                            limit: Duration = .seconds(10),
                            sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }) async -> Bool {
    let first = FirstAnswer()
    let work = Task {
        if !nodeRunning {
            do { try await startForLogout() } catch { first.give(false); return }
        }
        guard !Task.isCancelled else { first.give(false); return }
        first.give(await logout())
    }
    let timer = Task {
        await sleep(limit)
        first.give(false)
    }
    let ok = await first.value()
    work.cancel()
    timer.cancel()
    return ok
}

/// The first of several answers; the others are dropped.
private final class FirstAnswer: Sendable {
    private struct Box { var answer: Bool?; var waiter: CheckedContinuation<Bool, Never>? }
    private let box = Mutex(Box())

    func give(_ ok: Bool) {
        let w: CheckedContinuation<Bool, Never>? = box.withLock { b in
            guard b.answer == nil else { return nil }
            b.answer = ok
            defer { b.waiter = nil }
            return b.waiter
        }
        w?.resume(returning: ok)
    }

    func value() async -> Bool {
        await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let ready: Bool? = box.withLock { b in
                if let a = b.answer { return a }
                b.waiter = c
                return nil
            }
            if let ready { c.resume(returning: ready) }
        }
    }
}
