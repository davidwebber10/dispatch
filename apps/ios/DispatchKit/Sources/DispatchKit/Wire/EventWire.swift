import Foundation

// The frames of WS /api/events that the app reads (packages/core/src/ws/server-events.ts).
// Each other type decodes to `.unknown(type:)`, and the app ignores it.

public enum DeltaKind: String, Codable, Sendable, Equatable { case text, thinking }

public enum TerminalChange: Sendable, Equatable {
    case created(id: String), status(id: String), exit(id: String), removed(id: String), tabs(sessionId: String)
}

public enum ServerEvent: Sendable, Equatable {
    case message(ChatRow), delta(DeltaKind, String), turn(TurnState), settings(ChatSettings), signedOut([SignedOutEntry])
    case pluginData(id: String, key: String, deleted: Bool), voiceState(id: String, state: VoiceState, reason: String?, error: String?)
    case voiceSend(sessionId: String, item: VoiceCard), terminal(TerminalChange), usageLimits, pong, unknown(type: String)

    /// Never throws. A frame that is not JSON gives `.unknown(type: "")`; a type the app does not read, or a
    /// known type whose fields do not fit, gives `.unknown(type: <type>)`.
    public static func decode(_ frame: Data) -> ServerEvent {
        guard let head = try? JSONDecoder().decode(Head.self, from: frame) else { return .unknown(type: "") }
        let t = head.type
        func fields<T: Decodable>(_: T.Type) -> T? { try? JSONDecoder().decode(T.self, from: frame) }
        switch t {
        case "endless:message": return fields(MessageFrame.self).map { .message($0.message) } ?? .unknown(type: t)
        case "endless:delta": return fields(DeltaFrame.self).map { .delta($0.kind, $0.text) } ?? .unknown(type: t)
        case "endless:turn": return fields(TurnState.self).map { .turn($0) } ?? .unknown(type: t)
        case "endless:settings": return fields(ChatSettings.self).map { .settings($0) } ?? .unknown(type: t)
        case "endless:signed-out": return fields(SignedOutFrame.self).map { .signedOut($0.entries) } ?? .unknown(type: t)
        case "plugin:data": return fields(PluginDataFrame.self).map { .pluginData(id: $0.id, key: $0.key, deleted: $0.deleted ?? false) } ?? .unknown(type: t)
        case "voice:state": return fields(VoiceStateFrame.self).map { .voiceState(id: $0.id, state: $0.state, reason: $0.reason, error: $0.error) } ?? .unknown(type: t)
        case "voice:send": return fields(VoiceSendFrame.self).map { .voiceSend(sessionId: $0.sessionId, item: $0.item) } ?? .unknown(type: t)
        case "terminal:created": return fields(CreatedFrame.self).map { .terminal(.created(id: $0.terminal.id)) } ?? .unknown(type: t)
        case "terminal:status": return fields(TerminalFrame.self).map { .terminal(.status(id: $0.terminalId)) } ?? .unknown(type: t)
        case "terminal:exit": return fields(TerminalFrame.self).map { .terminal(.exit(id: $0.terminalId)) } ?? .unknown(type: t)
        case "terminal:removed": return fields(TerminalFrame.self).map { .terminal(.removed(id: $0.terminalId)) } ?? .unknown(type: t)
        case "session:tabs-changed": return fields(TabsFrame.self).map { .terminal(.tabs(sessionId: $0.sessionId)) } ?? .unknown(type: t)
        case "usage-limits": return .usageLimits
        case "pong": return .pong
        default: return .unknown(type: t)
        }
    }

    private struct Head: Decodable { var type: String }
    private struct MessageFrame: Decodable { var message: ChatRow }
    private struct DeltaFrame: Decodable { var kind: DeltaKind; var text: String }
    private struct SignedOutFrame: Decodable { var entries: [SignedOutEntry] }
    private struct PluginDataFrame: Decodable { var id: String; var key: String; var deleted: Bool? }
    private struct VoiceStateFrame: Decodable { var id: String; var state: VoiceState; var reason: String?; var error: String? }
    private struct VoiceSendFrame: Decodable { var sessionId: String; var item: VoiceCard }
    private struct CreatedFrame: Decodable { struct T: Decodable { var id: String }; var terminal: T }
    private struct TerminalFrame: Decodable { var terminalId: String }
    private struct TabsFrame: Decodable { var sessionId: String }
}
