import Foundation
import Network

/// What the app compares between two answers of `NWPathMonitor` (security A1): the status, the interfaces and the
/// gateways. Another value means maybe another network, where a plain-http address can be another machine: the
/// app then drops the client's proof.
public struct PathSignature: Sendable, Equatable {
    public var status: String
    public var interfaces: [String]
    public var gateways: [String]

    public init(status: String, interfaces: [String], gateways: [String]) {
        self.status = status; self.interfaces = interfaces; self.gateways = gateways
    }

    public init(_ path: NWPath) {
        status = "\(path.status)"
        interfaces = path.availableInterfaces.map { "\($0.name):\($0.type)" }
        gateways = path.gateways.map { "\($0)" }
    }
}
