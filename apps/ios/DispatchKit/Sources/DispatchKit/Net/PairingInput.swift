import Foundation

/// What the owner typed, pasted or scanned on the pairing screen, as an address and a code.
public enum PairingInput {
    public enum Problem: Error, Sendable, Equatable { case noAddress, badCode, address(AddressProblem) }

    /// A pairing link (`<address>/#code=XXXX-XXXX`) in either field gives both. Else the address field must be an
    /// address and the code field a code (case, dash and space are ignored).
    public static func resolve(address: String, code: String) -> Result<PairingLink, Problem> {
        if let link = PairingLink(scanned: address) ?? PairingLink(scanned: code) { return .success(link) }
        let a: DaemonAddress
        switch DaemonAddress.parse(PairingLink.addressPart(of: address)) {      // a link's address says why it is refused
        case .success(let parsed): a = parsed
        case .failure(.noAddress): return .failure(.noAddress)
        case .failure(let problem): return .failure(.address(problem))
        }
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
