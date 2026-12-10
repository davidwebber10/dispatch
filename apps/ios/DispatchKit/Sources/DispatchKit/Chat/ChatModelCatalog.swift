import Foundation

/// One model of the model sheet. `id` nil is the harness's default.
public struct ModelOption: Sendable, Equatable {
    public var id: String?
    public var label: String
    public init(id: String?, label: String) { self.id = id; self.label = label }
}

/// The models and efforts of Chat. The Codex models are those of the installed Codex, which the daemon sends
/// (`GET /api/settings/harnesses` `codexModels`); the lists here are for when it sent none. They mirror `HARNESSES` of
/// packages/core/src/providers/catalog.ts, and a test fails when the two differ. The efforts are those of
/// providers/slash-commands.ts and codex-efforts.ts.
public enum ChatModelCatalog {
    public struct Refusal: Error, Equatable, Sendable {
        public var text: String
        public init(text: String) { self.text = text }
    }

    static let claude: [(id: String, label: String)] = [("fable", "Fable"), ("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku")]
    static let codex: [(id: String, label: String)] = [("gpt-6.2-sol", "GPT-6.2 Sol"), ("gpt-6.2-astra", "GPT-6.2 Astra"), ("gpt-6.1-terra", "GPT-6.1 Terra"),
                                                       ("gpt-6.1-sol", "GPT-6.1 Sol"), ("gpt-6-astra", "GPT-6 Astra"), ("gpt-6-luna", "GPT-6 Luna")]
    static let claudeEfforts = ["low", "medium", "high", "xhigh", "max"]
    static let codexCommonEfforts = ["low", "medium", "high", "xhigh", "max"]
    static let codexWithUltra: Set<String> = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6.1-terra", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra"]

    /// The first is the default: "Default (<label of defaultModel>)" for Claude, "Codex default" for Codex (the web's name;
    /// Codex runs the model of its own config). `codexLive`: the installed Codex's own models, when the daemon sent them.
    public static func models(harness: String, defaultModel: String, codexLive: [ModelOption]? = nil) -> [ModelOption] {
        if harness == "codex" {
            let live = (codexLive ?? []).filter { $0.id != nil }
            return [ModelOption(id: nil, label: "Codex default")] + (live.isEmpty ? codex.map { ModelOption(id: $0.id, label: $0.label) } : live)
        }
        return [ModelOption(id: nil, label: "Default (\(label(for: defaultModel)))")] + claude.map { ModelOption(id: $0.id, label: $0.label) }
    }

    /// The efforts of the harness. Codex: the model's own (the daemon's `GET /api/codex/model-efforts` `live`), else the table.
    public static func efforts(harness: String, model: String? = nil, live: [String: [String]]? = nil) -> [String] {
        guard harness == "codex" else { return claudeEfforts }
        guard let model else { return codexCommonEfforts }
        if let l = live?[model], !l.isEmpty { return l }
        return codexWithUltra.contains(model) ? codexCommonEfforts + ["ultra"] : codexCommonEfforts
    }

    /// The name of a model id: the catalog's label, else the web's friendly name (modelName.ts), else the id.
    public static func label(for id: String) -> String {
        if let hit = (claude + codex).first(where: { $0.id == id }) { return hit.label }
        if id.hasPrefix("claude-") {
            let parts: [String] = String(id.dropFirst("claude-".count)).components(separatedBy: "-")
                .filter { p in !(p.count == 8 && p.allSatisfy(\.isNumber)) }
            guard let first = parts.first else { return id }
            let nums: [String] = parts.dropFirst().filter { p in p.allSatisfy(\.isNumber) }
            return nums.isEmpty ? cap(first) : "\(cap(first)) \(nums.joined(separator: "."))"
        }
        if let m = id.wholeMatch(of: /gpt-([\d.]+)(?:-(.+))?/) {
            let rest = m.output.2.map { " " + $0.split(separator: "-").map(cap).joined(separator: " ") } ?? ""
            return "GPT-\(m.output.1)\(rest)"
        }
        return id
    }

    /// A typed `/model <arg>`: an option's label or id, case-free ("6.1 sol" finds "GPT-6.1 Sol"), or the web's refusal.
    public static func resolveModel(_ arg: String, in options: [ModelOption]) -> Result<String, Refusal> {
        let want = arg.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let short = { (l: String) in l.lowercased().replacingOccurrences(of: "^gpt-", with: "", options: .regularExpression) }
        if let hit = options.first(where: { o in o.id != nil && (o.label.lowercased() == want || short(o.label) == want || o.id!.lowercased() == want) }), let id = hit.id {
            return .success(id)
        }
        let choices = options.compactMap(\.id).joined(separator: ", ")
        return .failure(Refusal(text: choices.isEmpty ? "Unknown model \"\(arg)\"." : "Unknown model \"\(arg)\". Choose one of: \(choices)."))
    }

    /// A typed `/effort <arg>`, or the web's refusal.
    public static func resolveEffort(_ arg: String, levels: [String]) -> Result<String, Refusal> {
        let want = arg.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if levels.contains(want) { return .success(want) }
        return .failure(Refusal(text: "Unknown effort \"\(arg)\". Choose one of: \(levels.joined(separator: ", "))."))
    }

    private static func cap<S: StringProtocol>(_ s: S) -> String { String(s.prefix(1)).uppercased() + String(s.dropFirst()) }
}
