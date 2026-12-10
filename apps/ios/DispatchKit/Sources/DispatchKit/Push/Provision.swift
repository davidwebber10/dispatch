import Foundation

/// `Entitlements` › `aps-environment` of an `embedded.mobileprovision`: the plist between `<?xml` and `</plist>`
/// inside the signed envelope. Nil when there is no such plist or no such key.
public func provisionedAPSEnvironment(_ profile: Data) -> String? {
    guard let start = profile.firstRange(of: Data("<?xml".utf8)),
          let end = profile.firstRange(of: Data("</plist>".utf8), in: start.lowerBound..<profile.endIndex) else { return nil }
    let xml = profile.subdata(in: start.lowerBound..<end.upperBound)
    guard let plist = try? PropertyListSerialization.propertyList(from: xml, format: nil) as? [String: Any],
          let entitlements = plist["Entitlements"] as? [String: Any] else { return nil }
    return entitlements["aps-environment"] as? String
}

/// The APNs environment that the signature of the app gives (the daemon must push to the same one). The simulator:
/// the sandbox. No profile in the bundle: an App Store or TestFlight build, so production. Else the profile's
/// `aps-environment` (`development` is the sandbox). The Info key of the build is only the last fallback (a profile
/// with no such entitlement).
public func apsEnvironment(provisioningProfile: Data?, isSimulator: Bool, infoValue: String?) -> APSEnvironment {
    if isSimulator { return .sandbox }
    guard let profile = provisioningProfile else { return .production }
    if let e = provisionedAPSEnvironment(profile) { return APSEnvironment(entitlement: e) }
    return APSEnvironment(entitlement: infoValue ?? "production")
}
