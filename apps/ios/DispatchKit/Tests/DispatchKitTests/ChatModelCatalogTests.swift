import Foundation
import Testing
@testable import DispatchKit

/// The repository's root: the first folder above `file` that has `packages/core`.
func repoRoot(from file: String) -> URL {
    var url = URL(fileURLWithPath: file).deletingLastPathComponent()
    while url.path != "/" {
        if FileManager.default.fileExists(atPath: url.appending(path: "packages/core").path) { return url }
        url = url.deletingLastPathComponent()
    }
    return url
}

@Suite struct ChatModelCatalogTests {
    @Test func theSwiftCatalogIsInTheDaemonCatalog() throws {
        let ts = try String(contentsOf: repoRoot(from: #filePath).appending(path: "packages/core/src/providers/catalog.ts"), encoding: .utf8)
        for h in ["claude", "codex"] { for m in ChatModelCatalog.models(harness: h, defaultModel: "opus").compactMap(\.id) { #expect(ts.contains("'\(m)'"), "\(m)") } }
        #expect(ChatModelCatalog.models(harness: "claude", defaultModel: "opus").map(\.label) == ["Default (Opus)", "Fable", "Opus", "Sonnet", "Haiku"])
        #expect(ChatModelCatalog.efforts(harness: "claude") == ["low", "medium", "high", "xhigh", "max"])
    }

    @Test func theLabelsOfTheDaemonCatalog() throws {
        let ts = try String(contentsOf: repoRoot(from: #filePath).appending(path: "packages/core/src/providers/catalog.ts"), encoding: .utf8)
        for m in ChatModelCatalog.models(harness: "codex", defaultModel: "default") where m.id != nil {
            #expect(ts.contains("{ label: '\(m.label)', model: '\(m.id!)' }"), "\(m.label)")
        }
    }

    @Test func codex() {
        #expect(ChatModelCatalog.models(harness: "codex", defaultModel: "default").map(\.label) == ["Codex default", "GPT-6.2 Sol", "GPT-6.2 Astra", "GPT-6.1 Terra", "GPT-6.1 Sol", "GPT-6 Astra", "GPT-6 Luna"])
        #expect(ChatModelCatalog.efforts(harness: "codex", model: "gpt-6.2-astra") == ["low", "medium", "high", "xhigh", "max", "ultra"])
        #expect(ChatModelCatalog.efforts(harness: "codex") == ["low", "medium", "high", "xhigh", "max"])
        #expect(ChatModelCatalog.efforts(harness: "codex", model: "gpt-6.1-sol") == ["low", "medium", "high", "xhigh", "max", "ultra"])
        #expect(ChatModelCatalog.efforts(harness: "codex", model: "gpt-6-luna", live: ["gpt-6-luna": ["low", "high"]]) == ["low", "high"])
    }

    /// The installed Codex's own list (the daemon's `codexModels`) takes the place of the built-in list; an empty one does not.
    @Test func theLiveCodexListWins() {
        let live = [ModelOption(id: "gpt-7-nova", label: "GPT-7 Nova"), ModelOption(id: "gpt-6.2-sol", label: "GPT-6.2 Sol")]
        #expect(ChatModelCatalog.models(harness: "codex", defaultModel: "default", codexLive: live).map(\.label) == ["Codex default", "GPT-7 Nova", "GPT-6.2 Sol"])
        #expect(ChatModelCatalog.models(harness: "codex", defaultModel: "default", codexLive: []).count == 7)
        #expect(ChatModelCatalog.models(harness: "claude", defaultModel: "opus", codexLive: live).map(\.label) == ["Default (Opus)", "Fable", "Opus", "Sonnet", "Haiku"])
        #expect(ChatModelCatalog.resolveModel("6.2 sol", in: ChatModelCatalog.models(harness: "codex", defaultModel: "default")) == .success("gpt-6.2-sol"))
    }

    @Test func labels() {
        #expect(ChatModelCatalog.label(for: "sonnet") == "Sonnet")
        #expect(ChatModelCatalog.label(for: "gpt-6.1-sol") == "GPT-6.1 Sol")
        #expect(ChatModelCatalog.label(for: "claude-opus-4-1-20250805") == "Opus 4.1")
        #expect(ChatModelCatalog.label(for: "gpt-7-nova") == "GPT-7 Nova")
        #expect(ChatModelCatalog.label(for: "something") == "something")
    }

    /// The parse of a typed `/model <arg>` and `/effort <arg>` (slash-commands.ts resolveModelArg, resolveEffortArg).
    @Test func typedArguments() {
        let claude = ChatModelCatalog.models(harness: "claude", defaultModel: "opus")
        #expect(ChatModelCatalog.resolveModel("Sonnet", in: claude) == .success("sonnet"))
        #expect(ChatModelCatalog.resolveModel("haiku", in: claude) == .success("haiku"))
        #expect(ChatModelCatalog.resolveModel("gpt", in: claude) == .failure(.init(text: "Unknown model \"gpt\". Choose one of: fable, opus, sonnet, haiku.")))
        let codex = ChatModelCatalog.models(harness: "codex", defaultModel: "default")
        #expect(ChatModelCatalog.resolveModel("6.1 sol", in: codex) == .success("gpt-6.1-sol"))
        #expect(ChatModelCatalog.resolveEffort("HIGH", levels: ChatModelCatalog.efforts(harness: "claude")) == .success("high"))
        #expect(ChatModelCatalog.resolveEffort("turbo", levels: ["low", "high"]) == .failure(.init(text: "Unknown effort \"turbo\". Choose one of: low, high.")))
    }
}
