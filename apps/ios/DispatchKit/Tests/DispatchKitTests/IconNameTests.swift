import Foundation
import Testing
@testable import DispatchKit

@Suite struct IconNameTests {
    /// IconName has one case for each line of scripts/icons.txt, and no other case.
    @Test func eachLineOfTheIconListIsACase() throws {
        let list = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("scripts/icons.txt")
        let files = try String(contentsOf: list, encoding: .utf8).split(separator: "\n").compactMap { line -> String? in
            let parts = line.split(separator: " ")
            guard parts.count == 2 else { return nil }
            return parts[1] == "fill" ? "\(parts[0])-fill" : String(parts[0])
        }
        #expect(Set(files) == Set(IconName.allCases.map(\.rawValue)))
        #expect(files.count == IconName.allCases.count)
    }
    @Test func aFillCaseEndsInFill() {
        for icon in IconName.allCases { #expect(icon.rawValue.hasSuffix("-fill") == "\(icon)".hasSuffix("Fill"), "\(icon)") }
    }
}
