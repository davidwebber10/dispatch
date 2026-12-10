import Foundation
import Testing
@testable import DispatchKit

/// Review F7: the APNs environment of the signed app, from its provisioning profile.
@Suite struct ProvisionTests {
    func profile(_ name: String) throws -> Data { try Fixture.data("Provision/\(name).mobileprovision") }

    @Test func theEntitlementOfTheProfile() throws {
        #expect(provisionedAPSEnvironment(try profile("development")) == "development")
        #expect(provisionedAPSEnvironment(try profile("production")) == "production")
        #expect(provisionedAPSEnvironment(try profile("no-aps")) == nil)
        #expect(provisionedAPSEnvironment(try profile("cut")) == nil)
        #expect(provisionedAPSEnvironment(Data()) == nil)
        #expect(provisionedAPSEnvironment(Data("not a profile".utf8)) == nil)
    }

    @Test func theEnvironmentOfTheBuild() throws {
        // An ad hoc or TestFlight-like profile says production, whatever the build setting says.
        #expect(apsEnvironment(provisioningProfile: try profile("production"), isSimulator: false, infoValue: "development") == .production)
        #expect(apsEnvironment(provisioningProfile: try profile("development"), isSimulator: false, infoValue: "production") == .sandbox)
        // No profile in the bundle: an App Store or TestFlight build.
        #expect(apsEnvironment(provisioningProfile: nil, isSimulator: false, infoValue: "development") == .production)
        // The simulator.
        #expect(apsEnvironment(provisioningProfile: nil, isSimulator: true, infoValue: "production") == .sandbox)
        // A profile with no aps-environment: the Info key, the last fallback.
        #expect(apsEnvironment(provisioningProfile: try profile("no-aps"), isSimulator: false, infoValue: "development") == .sandbox)
        #expect(apsEnvironment(provisioningProfile: try profile("no-aps"), isSimulator: false, infoValue: nil) == .production)
    }
}
