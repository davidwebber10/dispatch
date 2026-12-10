import XCTest
import UIKit
import Darwin
import DispatchKit
@testable import DispatchApp

/// The memory of the transcript on the scene `chat-2000` (Task 35's scene, its pages by `before`): the app's footprint
/// (`task_vm_info.phys_footprint`) at the tail, at the top with the 2,000 rows loaded, and back at the tail after a memory
/// warning (the rows above the newest 600 go, with their layouts, and the pictures that are not on screen). It prints
/// the numbers (`Memory` lines); it checks the rows, not the bytes (the allocator keeps some freed pages).
@MainActor
final class TranscriptMemoryTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return kr == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : -1
    }

    private func frames(_ n: Int) async throws { try await Task.sleep(for: .milliseconds(17 * n)) }

    func testTheFootprintAtTheTopAndBackAfterAMemoryWarning() async throws {
        var env = try XCTUnwrap(AppEnvironment.scene(named: "chat-2000"))
        env.cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("memory-\(UUID().uuidString).sqlite")
        let model = AppModel(environment: env)
        await model.start()
        let c = TranscriptController(model: model)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let w = UIWindow(windowScene: scene)
        w.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        w.rootViewController = c
        w.makeKeyAndVisible()
        window = w
        c.view.layoutIfNeeded()
        if model.chat.rows.isEmpty { await model.chat.loadTail() }
        c.render()
        c.scrollToLatest(animated: false)
        try await frames(10)
        let start = Self.footprintMB()
        let cv = c.collectionView!
        // To the top, a screen at a time (each page comes as the list nears the top), then back to the tail.
        let began = Date()
        while Date().timeIntervalSince(began) < 120 {
            let top = -cv.adjustedContentInset.top
            cv.contentOffset.y = max(top, cv.contentOffset.y - 3000)
            try await frames(2)
            if cv.contentOffset.y <= top, model.chat.rows.first?.i == 1, !model.chat.hasMore { break }
        }
        try await frames(10)
        XCTAssertEqual(model.chat.rows.count, 2000)
        let atTop = Self.footprintMB()
        c.scrollToLatest(animated: false)
        try await frames(10)
        let backBefore = Self.footprintMB()
        NotificationCenter.default.post(name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
        for _ in 0..<200 where model.chat.rows.count != 600 { try await frames(1) }
        try await frames(10)
        let back = Self.footprintMB()
        print(String(format: "Memory chat-2000: start=%.1f MB (%d rows) top=%.1f MB (2000 rows) tail=%.1f MB before the warning, %.1f MB after (%d rows)",
                     start, 60, atTop, backBefore, back, model.chat.rows.count))
        XCTAssertEqual(model.chat.rows.count, 600)
        XCTAssertTrue(model.chat.hasMore)
        XCTAssertNil(c.consistencyProblem())
    }
}
