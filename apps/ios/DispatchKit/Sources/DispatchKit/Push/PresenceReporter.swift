import Foundation

/// Tells the daemon that the app is in the foreground and whether Chat is on screen, so it does not push what
/// the owner looks at. A report lives 90 s at the daemon; while the app is in the foreground one timer sends it
/// again each 60 s. The timer exists only while the app is in the foreground.
public actor PresenceReporter {
    public static let renew: Duration = .seconds(60)

    private let api: PushAPI
    private let deviceId: @Sendable () async -> String?
    private let sleep: @Sendable (Duration) async -> Void
    private var current: (foreground: Bool, chat: Bool)?
    private var timer: Task<Void, Never>?
    private var generation = 0

    public init(api: PushAPI, deviceId: @escaping @Sendable () async -> String?, sleep: @escaping @Sendable (Duration) async -> Void) {
        self.api = api
        self.deviceId = deviceId
        self.sleep = sleep
    }

    /// Sends at each change, and each 60 s while `foreground` is true. With no `deviceId` it sends nothing.
    public func set(foreground: Bool, chatOnScreen: Bool) async {
        let chat = foreground && chatOnScreen
        if let c = current, c.foreground == foreground, c.chat == chat { return }
        current = (foreground, chat)
        generation += 1
        let gen = generation
        timer?.cancel()
        timer = nil
        await post(foreground: foreground, chat: chat)
        guard foreground, gen == generation else { return }
        let sleep = sleep
        timer = Task { [weak self] in
            while !Task.isCancelled {
                await sleep(Self.renew)
                guard let self, !Task.isCancelled, await self.isCurrent(gen) else { return }
                await self.post(foreground: true, chat: chat)
            }
        }
    }

    /// The pairing ended: no more reports until the next `set`.
    public func stop() {
        generation += 1
        timer?.cancel()
        timer = nil
        current = nil
    }

    private func isCurrent(_ gen: Int) -> Bool { gen == generation }

    private func post(foreground: Bool, chat: Bool) async {
        guard let id = await deviceId() else { return }
        try? await api.presence(deviceId: id, foreground: foreground, chat: chat)
    }
}
