import Foundation

struct APIError: LocalizedError {
    let message: String
    let status: Int
    var errorDescription: String? { message }
}

/// Minimal JSON client for the XiaoAgent server (Bearer app token, ADR-012).
final class API: @unchecked Sendable {
    static let shared = API()
    private let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 20
        c.httpCookieStorage = nil // the web view keeps its own cookies; native calls use the token
        return URLSession(configuration: c)
    }()

    func url(_ path: String) throws -> URL {
        guard let base = Settings.serverURL, let u = URL(string: path, relativeTo: base)?.absoluteURL else {
            throw APIError(message: "还没有设置服务器地址", status: 0)
        }
        return u
    }

    func request(_ method: String, _ path: String, body: [String: Any]? = nil, token: String? = Settings.token) async throws -> [String: Any] {
        var req = URLRequest(url: try url(path))
        req.httpMethod = method
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        } else if method == "POST" {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = Data("{}".utf8)
        }
        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard (200..<300).contains(status) else {
            let msg = json["error"] as? String ?? (status == 401 ? "令牌无效或已吊销" : "服务器错误（HTTP \(status)）")
            throw APIError(message: msg, status: status)
        }
        return json
    }

    /// Exchange the app token for a browser session cookie for the embedded web view.
    func webSessionCookie() async throws -> HTTPCookie {
        let j = try await request("POST", "/api/auth/app-session")
        guard let name = j["cookieName"] as? String, let value = j["cookieValue"] as? String, let base = Settings.serverURL, let host = base.host else {
            throw APIError(message: "服务器没有返回会话", status: 0)
        }
        var props: [HTTPCookiePropertyKey: Any] = [.name: name, .value: value, .domain: host, .path: "/"]
        if let exp = j["expiresAt"] as? Double { props[.expires] = Date(timeIntervalSince1970: exp / 1000) }
        if base.scheme == "https" { props[.secure] = "TRUE" }
        guard let c = HTTPCookie(properties: props) else { throw APIError(message: "会话 Cookie 无效", status: 0) }
        return c
    }
}
