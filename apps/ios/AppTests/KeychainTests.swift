import XCTest
import Security
import DispatchKit

/// The credential store on the simulator's keychain (DispatchKit's own tests do not touch a Mac keychain).
final class KeychainTests: XCTestCase {
    private let service = "dispatch.access.tests"

    override func tearDown() { KeychainCredentialStore(service: service).clear() }

    func testWriteReadReplaceAndClear() throws {
        let store = KeychainCredentialStore(service: service)
        store.clear()
        XCTAssertNil(try store.read())
        try store.write("v2.dev-1.sig")
        XCTAssertEqual(try store.read(), "v2.dev-1.sig")
        try store.write("v2.dev-2.sig")
        XCTAssertEqual(try store.read(), "v2.dev-2.sig")
        store.clear()
        XCTAssertNil(try store.read())
    }

    func testTheItemIsThisDeviceOnlyAfterFirstUnlock() throws {
        try KeychainCredentialStore(service: service).write("v2.dev-1.sig")
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecReturnAttributes as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var out: CFTypeRef?
        XCTAssertEqual(SecItemCopyMatching(q as CFDictionary, &out), errSecSuccess)
        let attrs = try XCTUnwrap(out as? [String: Any])
        XCTAssertEqual(attrs[kSecAttrAccessible as String] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
    }
}
