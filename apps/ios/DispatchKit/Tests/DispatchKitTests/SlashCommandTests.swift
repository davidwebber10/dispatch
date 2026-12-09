import Foundation
import Testing
@testable import DispatchKit

// The parse and the texts of packages/core/src/providers/slash-commands.ts and
// packages/web/src/components/endless/ChatSlash.test.tsx (Chat lists /model, /effort and /stop).
@Suite struct SlashCommandTests {
    @Test func slashParse() {
        #expect(parseSlash("/model opus") == .model("opus"));  #expect(parseSlash("/model") == .model(nil));  #expect(parseSlash("/effort  high ") == .effort("high"))
        #expect(parseSlash("/stop") == .stop);  #expect(parseSlash("/deploy now") == .other(name: "deploy"))
        #expect(parseSlash("hello /stop") == nil);  #expect(parseSlash("/ stop") == nil);  #expect(parseSlash("/1x") == nil)
    }

    @Test func theNameIsCaseFreeAndAPathIsNotACommand() {
        #expect(parseSlash("/MODEL Sonnet") == .model("Sonnet"))
        #expect(parseSlash("/usr/bin/env") == nil)
        #expect(parseSlash(" /model opus") == nil)                   // a leading space sends it as text
        #expect(parseSlash("/effort\nhigh") == .effort("high"))
    }

    @Test func chatListsOnlyModelEffortAndStop() {
        #expect(SlashCommand.chatCommands == ["model", "effort", "stop"])
    }

    @Test func refusals() {
        #expect(slashRefusal("/compact") == "/compact is not available here.")
        #expect(slashRefusal("/restart") == "/restart is not available here.")
        #expect(slashRefusal("/cli") == "/cli is not available here.")
        #expect(slashRefusal("/stop now") == "/stop takes no extra words.")
        #expect(slashRefusal("/stop") == nil)
        #expect(slashRefusal("/deploy now") == nil)                  // not a command: it is sent as text
        #expect(slashRefusal("hello") == nil)
    }
}
