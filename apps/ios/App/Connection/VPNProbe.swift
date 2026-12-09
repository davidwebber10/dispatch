import Darwin

/// Whether a VPN is up (G26): an interface whose name starts with `utun` and that has an IPv4 address.
/// The Tailscale app is such a VPN. iOS gives `utun` interfaces with only IPv6 link-local addresses to the system, so those do not count.
enum VPNProbe {
    static func isUp() -> Bool {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return false }
        defer { freeifaddrs(list) }
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let entry = cursor {
            let name = String(cString: entry.pointee.ifa_name)
            if name.hasPrefix("utun"), let addr = entry.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) { return true }
            cursor = entry.pointee.ifa_next
        }
        return false
    }
}
