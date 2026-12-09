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
}
