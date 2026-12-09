import Foundation

// GET /api/usage-limits/summary, the `usage-limits` frame (packages/core/src/limits/gauge.ts), and GET /api/accounts.

public struct UsageWindow: Decodable, Sendable, Equatable {
    /// Null when the window has no figure yet.
    public var usedPercent: Double?
    /// Milliseconds since 1970, or null.
    public var resetsAt: Int64?
    public init(usedPercent: Double?, resetsAt: Int64?) { self.usedPercent = usedPercent; self.resetsAt = resetsAt }

    private enum CodingKeys: String, CodingKey { case usedPercent, resetsAt }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        usedPercent = try c.decodeIfPresent(Double.self, forKey: .usedPercent)
        resetsAt = try c.decodeMillisIfPresent(forKey: .resetsAt)
    }
}

/// The credit balance of a Codex Business account.
public struct CreditBalance: Decodable, Sendable, Equatable {
    public var balance: Double
    public var unlimited: Bool
    public init(balance: Double, unlimited: Bool) { self.balance = balance; self.unlimited = unlimited }
}

public struct UsageProvider: Decodable, Sendable, Equatable {
    public var provider: String
    /// Absent from an older daemon: the entry is the CLI login's (`cli`).
    public var accountId: String?
    public var label: String
    /// Milliseconds since 1970.
    public var asOf: Int64?
    public var windows: [String: UsageWindow]
    public var creditBalance: CreditBalance?
    public init(provider: String, accountId: String?, label: String, asOf: Int64?, windows: [String: UsageWindow], creditBalance: CreditBalance? = nil) {
        self.provider = provider; self.accountId = accountId; self.label = label; self.asOf = asOf; self.windows = windows
        self.creditBalance = creditBalance
    }

    private enum CodingKeys: String, CodingKey { case provider, accountId, label, asOf, windows, creditBalance }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        provider = try c.decode(String.self, forKey: .provider)
        accountId = try c.decodeIfPresent(String.self, forKey: .accountId)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? provider
        asOf = try c.decodeMillisIfPresent(forKey: .asOf)
        windows = try c.decode([String: UsageWindow].self, forKey: .windows)
        creditBalance = try? c.decodeIfPresent(CreditBalance.self, forKey: .creditBalance)
    }
}

public struct UsageSummary: Decodable, Sendable, Equatable {
    public var warnPercent: Double
    public var providers: [UsageProvider]
    public init(warnPercent: Double, providers: [UsageProvider]) { self.warnPercent = warnPercent; self.providers = providers }

    /// An entry that does not decode (a new shape) is left out; the others keep their usage text.
    private enum CodingKeys: String, CodingKey { case warnPercent, providers }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        warnPercent = try c.decode(Double.self, forKey: .warnPercent)
        providers = try c.decode(Lossy<UsageProvider>.self, forKey: .providers).values
    }
}

public struct PublicAccount: Decodable, Sendable, Equatable, Identifiable {
    public var id: String
    public var label: String
    public var isCli: Bool
    /// Absent for the CLI login, and when the daemon does not know.
    public var signedIn: Bool?
    public init(id: String, label: String, isCli: Bool, signedIn: Bool?) { self.id = id; self.label = label; self.isCli = isCli; self.signedIn = signedIn }
}

public struct AccountsPage: Decodable, Sendable, Equatable {
    public var claude: [PublicAccount]
    public var codex: [PublicAccount]
    public init(claude: [PublicAccount], codex: [PublicAccount]) { self.claude = claude; self.codex = codex }
}
