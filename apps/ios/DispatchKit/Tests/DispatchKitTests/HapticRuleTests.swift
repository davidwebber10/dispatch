import Testing
@testable import DispatchKit

@Suite struct HapticRuleTests {
    @Test func hapticRules() {
        #expect(haptic(from: .running, to: .idle) == .turnEnded);  #expect(haptic(from: .running, to: .failed) == .error)
        #expect(haptic(from: .idle, to: .running) == nil);  #expect(haptic(from: .running, to: .interrupted) == nil)
    }

    @Test func noHapticForAStateThatDoesNotChange() {
        #expect(haptic(from: .failed, to: .failed) == nil);  #expect(haptic(from: .idle, to: .idle) == nil)
        #expect(haptic(from: .waiting, to: .failed) == .error);  #expect(haptic(from: .running, to: .unknown("paused")) == nil)
    }
}
