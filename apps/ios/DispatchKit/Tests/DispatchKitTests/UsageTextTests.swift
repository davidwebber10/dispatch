import Foundation
import Testing
@testable import DispatchKit

/// A provider entry of the usage summary.
func provider(five: Double?, week: Double?, fiveResetsAt: Date? = nil, asOf: Date, account: String = "cli") -> UsageProvider {
    let later = Int64((asOf.timeIntervalSince1970 + 30 * 86_400) * 1000)       // the windows reset well after any test clock
    var w: [String: UsageWindow] = [:]
    if let five { w["five_hour"] = UsageWindow(usedPercent: five, resetsAt: fiveResetsAt.map { Int64($0.timeIntervalSince1970 * 1000) } ?? later) }
    if let week { w["seven_day"] = UsageWindow(usedPercent: week, resetsAt: later + 86_400_000) }
    return UsageProvider(provider: "claude-code", accountId: account, label: "Claude", asOf: Int64(asOf.timeIntervalSince1970 * 1000), windows: w)
}

@Suite struct UsageTextTests {
    @Test func usageTexts() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(accountUsage(provider(five: 41, week: 59, asOf: now), signedOut: false, warnPercent: 80, now: now) == UsageText(text: "5h 41% · wk 59%", tone: .normal))
        #expect(accountUsage(provider(five: 96, week: 71, asOf: now), signedOut: false, warnPercent: 80, now: now) == UsageText(text: "5h 96% · wk 71%", tone: .danger))
        #expect(accountUsage(provider(five: 82, week: 22, asOf: now), signedOut: false, warnPercent: 80, now: now)?.tone == .warn)
        #expect(accountUsage(provider(five: 41, week: 59, asOf: now - 16 * 60), signedOut: false, warnPercent: 80, now: now)?.text == "5h 41% · wk 59% · 16 min ago")
        #expect(accountUsage(provider(five: 41, week: 59, fiveResetsAt: now - 60, asOf: now), signedOut: false, warnPercent: 80, now: now)?.text == "wk 59%")
        #expect(accountUsage(nil, signedOut: true, warnPercent: 80, now: now)?.text == "sign in");  #expect(accountUsage(nil, signedOut: false, warnPercent: 80, now: now) == nil)
    }

    /// The table of accountUsageMeta (plan 2026-12-08-grok-antigravity-accounts-and-menu-usage.md, Task 2).
    @Test func theRestOfTheTable() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(accountUsage(provider(five: 41, week: 59, asOf: now), signedOut: true, warnPercent: 80, now: now) == UsageText(text: "sign in", tone: .normal))
        #expect(accountUsage(provider(five: nil, week: 3, asOf: now), signedOut: false, warnPercent: 80, now: now)?.text == "wk 3%")
        #expect(accountUsage(provider(five: 41, week: nil, fiveResetsAt: now - 1, asOf: now), signedOut: false, warnPercent: 80, now: now) == nil)
        #expect(accountUsage(provider(five: 41.4, week: 58.6, asOf: now), signedOut: false, warnPercent: 80, now: now)?.text == "5h 41% · wk 59%")
        for (minutes, suffix) in [(15.0, ""), (16, " · 16 min ago"), (120, " · 2 h ago"), (72 * 60, " · 3 d ago")] {
            #expect(accountUsage(provider(five: 41, week: 59, asOf: now - minutes * 60), signedOut: false, warnPercent: 80, now: now)?.text == "5h 41% · wk 59%" + suffix)
        }
        for (p, tone) in [(79.0, UsageTone.normal), (80, .warn), (94, .warn), (95, .danger)] {
            #expect(accountUsage(provider(five: p, week: nil, asOf: now), signedOut: false, warnPercent: 80, now: now)?.tone == tone)
        }
        // A clock that is behind the Mac's: no age.
        #expect(accountUsage(provider(five: 41, week: 59, asOf: now + 20 * 60), signedOut: false, warnPercent: 80, now: now)?.text == "5h 41% · wk 59%")
    }

    @Test func theEntryOfAnAccount() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let s = UsageSummary(warnPercent: 80, providers: [provider(five: 8, week: 22, asOf: now, account: "team"), provider(five: 41, week: 59, asOf: now)])
        #expect(UsageText.entry(in: s, accountId: "team")?.windows["five_hour"]?.usedPercent == 8)
        #expect(UsageText.entry(in: s, accountId: "cli")?.windows["five_hour"]?.usedPercent == 41)
        #expect(UsageText.entry(in: s, accountId: "acc-2") == nil)
    }

    // MARK: - Review E9: the rule of the web's accountUsageMeta

    /// U1 of review E. The web rounds first, then compares: 94.6 is "95%" and red; 79.5 is "80%" and amber.
    @Test func theToneUsesTheRoundedFigure() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(accountUsage(provider(five: 94.6, week: nil, asOf: now), signedOut: false, warnPercent: 80, now: now) == UsageText(text: "5h 95%", tone: .danger))
        #expect(accountUsage(provider(five: 79.5, week: nil, asOf: now), signedOut: false, warnPercent: 80, now: now) == UsageText(text: "5h 80%", tone: .warn))
    }

    /// U4 of review E. An entry with no `accountId` (an older daemon: it is the CLI login), or one of a new shape,
    /// does not take the usage text of every account away.
    @Test func oneEntryWithNoAccountIdKeepsTheSummary() throws {
        let json = #"""
        {"warnPercent":80,"providers":[
          {"provider":"claude-code","label":"Claude","asOf":1800000000000,"windows":{"five_hour":{"usedPercent":41,"resetsAt":null}}},
          {"provider":"claude-code","accountId":"team","label":"Team","asOf":1800000000000,"windows":{}},
          {"provider":"claude-code","accountId":"odd","label":"Odd","asOf":1800000000000,"windows":"a new shape"}]}
        """#
        let s = try JSONDecoder().decode(UsageSummary.self, from: Data(json.utf8))
        #expect(s.providers.map(\.accountId) == [nil, "team"])
        #expect(UsageText.entry(in: s, accountId: "cli")?.windows["five_hour"]?.usedPercent == 41)
    }

    /// The table of the web's tests for `accountUsageMeta` (packages/web/src/components/sidebar/accountUsageMeta.test.ts
    /// on release/4.22.0), case for case.
    @Test func theTableOfTheWebTests() throws {
        let NOW: Int64 = 1_800_000_000_000, H: Int64 = 3_600_000, MIN: Int64 = 60_000
        let now = Date(timeIntervalSince1970: TimeInterval(NOW) / 1000)
        func w(_ used: Double?, _ resetsAt: Int64?) -> UsageWindow { UsageWindow(usedPercent: used, resetsAt: resetsAt) }
        let base = ["five_hour": w(41, NOW + H), "seven_day": w(59, NOW + 24 * H)]
        func entry(_ windows: [String: UsageWindow] = base, provider: String = "claude-code", accountId: String? = "cli", asOf: Int64 = NOW - 60_000,
                   credit: CreditBalance? = nil) -> UsageProvider {
            UsageProvider(provider: provider, accountId: accountId, label: "L", asOf: asOf, windows: windows, creditBalance: credit)
        }
        func meta(_ e: UsageProvider?, provider: String = "claude-code", accountId: String = "cli", signedOut: Bool = false, model: String? = nil) -> UsageText? {
            let s = e.map { UsageSummary(warnPercent: 80, providers: [$0]) }
            return accountUsage(UsageText.entry(in: s, accountId: accountId, provider: provider), signedOut: signedOut, warnPercent: 80, now: now, model: model)
        }
        // two windows; one window
        #expect(meta(entry()) == UsageText(text: "5h 41% · wk 59%", tone: .normal))
        #expect(meta(entry(["seven_day": w(3, NOW + H)], provider: "antigravity"), provider: "antigravity")?.text == "wk 3%")
        // Codex Business balance; credits with no balance
        #expect(meta(entry(["credits": w(12, NOW + H)], provider: "codex", credit: CreditBalance(balance: 83273, unlimited: false)), provider: "codex")?.text == "83,273 credits")
        #expect(meta(entry(["credits": w(12, NOW + H)], provider: "codex"), provider: "codex")?.text == "credits 12%")
        // not signed in
        #expect(meta(entry(), signedOut: true) == UsageText(text: "sign in", tone: .normal))
        // nothing to show
        #expect(meta(nil) == nil)
        #expect(meta(entry(), accountId: "acc-2") == nil)
        #expect(meta(entry(["five_hour": w(41, NOW - 1)])) == nil)
        // a window past its reset
        #expect(meta(entry(["five_hour": w(41, NOW - 1), "seven_day": w(59, NOW + 24 * H)]))?.text == "wk 59%")
        // age
        #expect(meta(entry(asOf: NOW - 15 * MIN))?.text == "5h 41% · wk 59%")
        #expect(meta(entry(asOf: NOW - 16 * MIN))?.text == "5h 41% · wk 59% · 16 min ago")
        #expect(meta(entry(asOf: NOW - 2 * H))?.text == "5h 41% · wk 59% · 2 h ago")
        #expect(meta(entry(asOf: NOW - 72 * H))?.text == "5h 41% · wk 59% · 3 d ago")
        // tone
        #expect([79.0, 80, 94, 95].map { meta(entry(["five_hour": w($0, NOW + H)]))?.tone } == [.normal, .warn, .warn, .danger])
        // a model's window (U2 of review E)
        var fable = base;  fable["seven_day_fable"] = w(96, NOW + 24 * H)
        #expect(meta(entry(fable), model: "fable") == UsageText(text: "5h 41% · wk 59% · Fable 96%", tone: .danger))
        #expect(meta(entry(fable), model: "claude-fable-5") == UsageText(text: "5h 41% · wk 59% · Fable 96%", tone: .danger))
        #expect(meta(entry(fable), model: "opus") == UsageText(text: "5h 41% · wk 59%", tone: .normal))
        // Review Focus 4: clock; older daemon
        #expect(meta(entry(asOf: NOW + 20 * MIN))?.text == "5h 41% · wk 59%")
        #expect(meta(entry(accountId: nil))?.text == "5h 41% · wk 59%")
    }
}
