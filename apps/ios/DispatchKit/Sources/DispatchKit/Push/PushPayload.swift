import Foundation

/// The `dispatch.kind` of an APNs payload (the Contract of the 4.22.0 plans). A kind that a newer daemon adds is `.unknown`.
public enum PushKind: String, Sendable { case chat, notify, thread, inbox, account, plugin, share, role, unknown }

/// The `dispatch` object of a notification: where a tap goes. It holds no text of the notification, and the app
/// never writes it to a log or to the cache.
public struct PushPayload: Sendable, Equatable {
    public var kind: PushKind
    public var i: Int?
    public var terminalId: String?
    public var sessionId: String?
    public var dropId: String?
    public var url: String?
    /// The tag of the pairing that the notification is for (capability `apns-from-v1`): which server of the app sent
    /// it. Exactly 32 lower-case hex characters, else left out. It only picks one of the app's own servers by a
    /// constant-time compare with the tag that the app makes from that server's credential (`pushServer(from:)`).
    public var from: String?

    /// A path on the Mac: one leading "/" (not "//", which names a host), no "\\" (a browser reads it as "/"),
    /// 512 characters at most.
    static func isMacPath(_ s: String) -> Bool {
        s.hasPrefix("/") && !s.hasPrefix("//") && !s.contains("\\") && s.count <= 512
    }

    public init(kind: PushKind, i: Int? = nil, terminalId: String? = nil, sessionId: String? = nil, dropId: String? = nil, url: String? = nil,
                from: String? = nil) {
        self.kind = kind; self.i = i; self.terminalId = terminalId; self.sessionId = sessionId; self.dropId = dropId; self.url = url
        self.from = from
    }

    /// Reads the "dispatch" object; anything else is `.unknown`. A field of the wrong type or form is left out.
    public init(userInfo: [AnyHashable: Any]) {
        guard let d = userInfo["dispatch"] as? [String: Any] else { self.init(kind: .unknown); return }
        let kind = (d["kind"] as? String).flatMap(PushKind.init(rawValue:)) ?? .unknown
        self.init(kind: kind == .unknown ? .unknown : kind,
                  i: Self.row(d["i"]),
                  terminalId: Self.id(d["terminalId"]),
                  sessionId: Self.id(d["sessionId"]),
                  dropId: Self.id(d["dropId"]),
                  url: (d["url"] as? String).flatMap { Self.isMacPath($0) ? $0 : nil },
                  from: (d["from"] as? String).flatMap { PushFromTag.isWellFormed($0) ? $0 : nil })
    }

    /// A row number: a whole number of 0 or more (JSON gives an NSNumber; a Bool or a string is refused).
    private static func row(_ v: Any?) -> Int? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        guard d >= 0, d <= Double(Int32.max), d.rounded() == d else { return nil }
        return n.intValue
    }

    /// An id of the daemon: 1 to 128 characters of `[A-Za-z0-9_.:-]`, and not "." or "..". Anything else is dropped,
    /// so an id cannot change the path of a route.
    private static func id(_ v: Any?) -> String? {
        guard let s = v as? String, (1...128).contains(s.count), s != ".", s != ".." else { return nil }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-")
        guard s.unicodeScalars.allSatisfy(allowed.contains) else { return nil }
        return s
    }
}

/// Where a tap on a notification goes.
public enum PushDestination: Sendable, Equatable {
    /// Chat at the row `i`; nil is the tail.
    case chat(i: Int?)
    /// That thread's page (the web page of the thread, Task 30).
    case threads(terminalId: String?, sessionId: String? = nil)
    case inboxItem(String)
    case inbox
}

/// The place of a tap. An unknown kind, or a kind with no id that it needs, goes to the Chat tail.
public func destination(for p: PushPayload) -> PushDestination {
    switch p.kind {
    case .chat:
        return .chat(i: p.i)
    case .notify:
        // The daemon's web client opens the thread of a notice (push/note.ts THREAD_KINDS); with no thread, its Chat row.
        if let t = p.terminalId { return .threads(terminalId: t, sessionId: p.sessionId) }
        return .chat(i: p.i)
    case .thread, .role, .share:
        if let t = p.terminalId { return .threads(terminalId: t, sessionId: p.sessionId) }
        return .chat(i: nil)
    case .inbox:
        return p.dropId.map(PushDestination.inboxItem) ?? .inbox
    case .account, .plugin, .unknown:
        return .chat(i: nil)
    }
}

/// What is on the screen of the app in the foreground.
public enum ScreenPlace: Sendable, Equatable { case chat, thread(String), inbox, other }

/// A notification that arrives while the app is in the foreground: no banner for the place on screen; a banner
/// (and its sound) for any other place.
public func showsBanner(_ p: PushPayload, on place: ScreenPlace) -> Bool {
    switch (p.kind, place) {
    case (.chat, .chat): return false
    case (.thread, .thread(let id)), (.notify, .thread(let id)), (.role, .thread(let id)), (.share, .thread(let id)):
        return p.terminalId != id
    case (.inbox, .inbox): return false
    default: return true
    }
}

/// The APNs environment of the build, from the `aps-environment` entitlement (G25): "development" is the sandbox.
public enum APSEnvironment: String, Sendable {
    case sandbox, production
    public init(entitlement: String) { self = entitlement == "development" ? .sandbox : .production }
}

/// A device token as lower-case hex. Never write it to a log or to the cache.
public func hexToken(_ token: Data) -> String { token.map { String(format: "%02x", $0) }.joined() }
