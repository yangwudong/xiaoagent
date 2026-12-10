import Foundation
import Security

/// Server URL in UserDefaults, app token in the Keychain (ADR-012 §5).
enum Settings {
    private static let serverKey = "serverURL"
    private static let service = "eu.jyang.xiaoagent.mac"
    private static let account = "app-token"

    /// Test hook: `XIAOAGENT_TEST_SERVER` + `XIAOAGENT_TEST_TOKEN` in the environment use those values
    /// in memory only (never touch the keychain / defaults). Used by scripts for smoke tests.
    private static let testServer = ProcessInfo.processInfo.environment["XIAOAGENT_TEST_SERVER"].flatMap(URL.init(string:))
    private static var testToken = ProcessInfo.processInfo.environment["XIAOAGENT_TEST_TOKEN"]
    static var isTestMode: Bool { testServer != nil }

    static var serverURL: URL? {
        get { testServer ?? UserDefaults.standard.string(forKey: serverKey).flatMap(URL.init(string:)) }
        set { if !isTestMode { UserDefaults.standard.set(newValue?.absoluteString, forKey: serverKey) } }
    }

    static var token: String? {
        get {
            if isTestMode { return testToken }
            var item: CFTypeRef?
            let q: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
                kSecReturnData as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
            ]
            guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
            return String(data: data, encoding: .utf8)
        }
        set {
            if isTestMode { testToken = newValue; return }
            let base: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
            SecItemDelete(base as CFDictionary)
            guard let v = newValue, let data = v.data(using: .utf8) else { return }
            var add = base
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    static var isConfigured: Bool { serverURL != nil && token != nil }

    /// "10.20.30.109:58092" / "nas.tailnet.ts.net:58092" / full URL → normalized http(s) URL.
    static func normalize(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        if !s.contains("://") { s = "http://" + s }
        guard let u = URL(string: s), let scheme = u.scheme, ["http", "https"].contains(scheme), u.host != nil else { return nil }
        return u
    }
}
