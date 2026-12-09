import Foundation

/// What the owner typed, pasted or scanned on the pairing screen, as an address and a code.
public enum PairingInput {
    public enum Problem: Error, Sendable, Equatable { case noAddress, badCode }

    /// A pairing link (`<address>/#code=XXXX-XXXX`) in either field gives both. Else the address field must be an
    /// address and the code field a code (case, dash and space are ignored).
    public static func resolve(address: String, code: String) -> Result<PairingLink, Problem> {
        if let link = PairingLink(scanned: address) ?? PairingLink(scanned: code) { return .success(link) }
        guard let a = DaemonAddress(address) else { return .failure(.noAddress) }
        guard let c = PairingLink.normalize(code: code) else { return .failure(.badCode) }
        return .success(PairingLink(address: a, code: c))
    }

    /// The text of a scanned QR code, when it is a pairing link.
    public static func scanned(_ text: String) -> PairingLink? { PairingLink(scanned: text) }
}

extension PairingLink {
    public init(address: DaemonAddress, code: String) {
        self.address = address
        self.code = code
    }
}
