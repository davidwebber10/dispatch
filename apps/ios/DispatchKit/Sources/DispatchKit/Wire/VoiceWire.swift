import Foundation

// Voice: GET /api/voice/status, POST /api/voice/session, the voice:* frames
// (packages/core/src/voice/types.ts, service.ts, routes/voice.ts).

/// A state that a newer daemon sends decodes to `.unknown` (the frame is kept).
public enum VoiceState: String, Codable, Sendable, Equatable {
    case connecting, listening, hearing, thinking, speaking, confirming, ended, unknown
    public init(from decoder: Decoder) throws {
        self = VoiceState(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

/// An item that the voice put on the owner's screen (the `voice:send` frame).
public struct VoiceCard: Decodable, Sendable, Equatable {
    public var id: String
    public var kind: String
    public var title: String
    public var url: String?
    public var body: String?
    /// Milliseconds since 1970.
    public var at: Int64
    public init(id: String, kind: String, title: String, url: String?, body: String?, at: Int64) {
        self.id = id; self.kind = kind; self.title = title; self.url = url; self.body = body; self.at = at
    }

    private enum CodingKeys: String, CodingKey { case id, kind, title, url, body, at }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decode(String.self, forKey: .kind)
        title = try c.decode(String.self, forKey: .title)
        url = try c.decodeIfPresent(String.self, forKey: .url)
        body = try c.decodeIfPresent(String.self, forKey: .body)
        at = try c.decodeMillis(forKey: .at)
    }
}

public struct VoiceProvider: Decodable, Sendable, Equatable {
    public var id: String
    public var label: String
    /// "webrtc" or "pipeline".
    public var kind: String
    /// The name of the key the provider needs ("openai", "cartesia", ...). The daemon always sends one.
    public var needsKey: String
    /// "none", "set", ...
    public var keyState: String
    public init(id: String, label: String, kind: String, needsKey: String, keyState: String) {
        self.id = id; self.label = label; self.kind = kind; self.needsKey = needsKey; self.keyState = keyState
    }
}

public struct VoiceStatus: Decodable, Sendable, Equatable {
    public var keySet: Bool
    public var settings: JSONValue
    public var providers: [VoiceProvider]
    /// The daemon ends a silent session after this many seconds (the line of an idle end).
    public var idleEndSeconds: Int?
    public init(keySet: Bool, settings: JSONValue, providers: [VoiceProvider], idleEndSeconds: Int? = nil) {
        self.keySet = keySet; self.settings = settings; self.providers = providers; self.idleEndSeconds = idleEndSeconds
    }
}

/// `POST /api/voice/session` (201). A WebRTC provider answers `sdp`; a pipeline provider answers `transport: "ws"` and no `sdp`.
public struct VoiceAnswer: Decodable, Sendable, Equatable {
    public var id: String
    public var sdp: String?
    public var provider: String
    public var model: String
    public init(id: String, sdp: String?, provider: String, model: String) { self.id = id; self.sdp = sdp; self.provider = provider; self.model = model }
}
