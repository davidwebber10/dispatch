import XCTest
import Synchronization
import DispatchKit
@testable import DispatchApp

/// Review F10j: the node's state folder and its state file have the file protection
/// `completeUntilFirstUserAuthentication` and are excluded from backups.
final class StateFolderTests: XCTestCase {
    /// The simulator keeps no protection class: this file manager keeps what was asked.
    final class Recording: FileManager {
        let protection = Mutex<[String: FileProtectionType]>([:])
        override func setAttributes(_ attributes: [FileAttributeKey: Any], ofItemAtPath path: String) throws {
            if let p = attributes[.protectionKey] as? FileProtectionType { protection.withLock { $0[(path as NSString).lastPathComponent] = p } }
            try super.setAttributes(attributes, ofItemAtPath: path)
        }
    }

    func testTheFolderAndTheStateFileAreProtectedAndNotBackedUp() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("ts-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let fm = Recording()
        try secureTailscaleStateFolder(folder, fileManager: fm)
        // The node writes its state file later; the next call (each start, and the first Running) covers it.
        let state = folder.appendingPathComponent(tailscaleStateFileName)
        try Data("{}".utf8).write(to: state)
        try secureTailscaleStateFolder(folder, fileManager: fm)
        for url in [folder, state] {
            XCTAssertEqual(fm.protection.withLock { $0[url.lastPathComponent] }, .completeUntilFirstUserAuthentication, url.lastPathComponent)
            var fresh = url
            fresh.removeAllCachedResourceValues()
            XCTAssertEqual(try fresh.resourceValues(forKeys: [URLResourceKey.isExcludedFromBackupKey]).isExcludedFromBackup, true, url.lastPathComponent)
        }
    }
}
