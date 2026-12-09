import Foundation
import Security
import Synchronization

/// Where the `dispatch_access` value lives. The app uses the Keychain; tests use memory.
/// The value is never written to UserDefaults, the cache, a log or a fixture.
public protocol CredentialStore: Sendable {
    func read() -> String?
    func write(_ value: String) throws
    func clear()
}

public struct KeychainError: Error, Equatable { public let status: OSStatus }

/// The credential in the Keychain: a generic password, this device only, readable after the first unlock
/// (so a notification action can send in the background).
public final class KeychainCredentialStore: CredentialStore {
    private let service: String
    private let account = "dispatch_access"

    public init(service: String = "dispatch.access") { self.service = service }

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    public func read() -> String? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func write(_ value: String) throws {
        let data = Data(value.utf8)
        let update: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = query
            add.merge(update) { $1 }
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func clear() { SecItemDelete(query as CFDictionary) }
}

/// The credential in memory: for tests and scenes.
public final class MemoryCredentialStore: CredentialStore {
    private let value: Mutex<String?>
    public init(_ value: String? = nil) { self.value = Mutex(value) }
    public func read() -> String? { value.withLock { $0 } }
    public func write(_ value: String) throws { self.value.withLock { $0 = value } }
    public func clear() { value.withLock { $0 = nil } }
}
