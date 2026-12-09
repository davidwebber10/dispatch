/// Facts that each part of the package shares.
public enum DispatchKit {
    /// The User-Agent of each request and each socket upgrade, for example
    /// `Dispatch-iOS/1.0 (iPhone)`. The daemon names such a device "iPhone app".
    public static func userAgent(version: String) -> String {
        "Dispatch-iOS/\(version) (iPhone)"
    }
}
