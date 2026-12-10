import Testing
@testable import DispatchKit

@Suite struct SmokeTests {
    @Test func userAgent() { #expect(DispatchKit.userAgent(version: "1.0") == "Dispatch-iOS/1.0 (iPhone)") }
}
