import Foundation

// The "/" commands of Chat: packages/core/src/providers/slash-commands.ts (parseSlash, the Chat surface)
// and the rules of packages/web/src/components/composer/slash/useSlashMenu.tsx (interceptSend).

/// A message that starts with `/word`. Chat runs `/model`, `/effort` and `/stop`; any other word is
/// `.other`, which the composer sends as text, as the web client does (but for the commands of a thread,
/// which `slashRefusal` refuses).
public enum SlashCommand: Sendable, Equatable {
    case model(String?), effort(String?), stop, other(name: String)

    /// The commands that Chat lists, in menu order.
    public static let chatCommands = ["model", "effort", "stop"]
    /// Commands of a thread that Chat does not have: they are refused, not sent.
    static let threadOnly: Set<String> = ["compact", "cli", "restart"]
}

/// `^/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$`. Nil for a text that is not a command (a leading space,
/// a path such as `/usr/bin`, `/ stop`). The name is case-free; the argument is trimmed, and empty is nil.
public func parseSlash(_ text: String) -> SlashCommand? {
    guard let (name, args) = slashParts(text) else { return nil }
    switch name {
    case "model": return .model(args)
    case "effort": return .effort(args)
    case "stop": return .stop
    default: return .other(name: name)
    }
}

/// The text that refuses a command before anything is sent, or nil. The texts are the web client's.
public func slashRefusal(_ text: String) -> String? {
    guard let (name, args) = slashParts(text) else { return nil }
    if SlashCommand.threadOnly.contains(name) { return "/\(name) is not available here." }
    if name == "stop", args != nil { return "/stop takes no extra words." }
    return nil
}

private func slashParts(_ text: String) -> (name: String, args: String?)? {
    guard let m = text.wholeMatch(of: /\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?/) else { return nil }
    let args = m.output.2.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
    return (String(m.output.1).lowercased(), args?.isEmpty == false ? args : nil)
}
