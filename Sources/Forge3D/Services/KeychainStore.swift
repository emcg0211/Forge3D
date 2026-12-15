import Foundation
import Security

/// API keys live only in the macOS Keychain (generic passwords, this device only).
/// Nothing in the app logs, prints or writes them anywhere else.
enum APIKeyKind: String, CaseIterable, Identifiable {
    case anthropic
    case fal

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .anthropic: return "Anthropic API key"
        case .fal: return "fal.ai API key"
        }
    }
}

enum KeychainStore {
    private static let service = "app.forge3d.api-keys"

    static func read(_ kind: APIKeyKind) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: kind.rawValue,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let value = String(data: data, encoding: .utf8),
              !value.isEmpty
        else { return nil }
        return value
    }

    static func hasKey(_ kind: APIKeyKind) -> Bool { read(kind) != nil }

    @discardableResult
    static func save(_ value: String, for kind: APIKeyKind) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let data = trimmed.data(using: .utf8) else { return false }
        let match: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: kind.rawValue,
        ]
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        let status = SecItemUpdate(match as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = match
            add.merge(update) { $1 }
            add[kSecAttrLabel as String] = "Forge3D – \(kind.displayName)"
            return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }

    static func delete(_ kind: APIKeyKind) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: kind.rawValue,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
