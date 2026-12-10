import SwiftUI

/// First run / signed out: server address + app token (ADR-012 §5).
struct LoginView: View {
    var onDone: () -> Void
    @State private var server = Settings.serverURL?.absoluteString ?? "http://10.20.30.109:58092"
    @State private var token = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "waveform.circle.fill").font(.system(size: 56)).foregroundStyle(.purple)
            Text("连接 XiaoAgent").font(.title2.bold())
            Form {
                TextField("服务器地址", text: $server, prompt: Text("http://10.20.30.109:58092 或 Tailscale 主机名"))
                SecureField("应用令牌", text: $token, prompt: Text("xa_app_…"))
            }
            .formStyle(.grouped)
            .frame(width: 460)
            Text("令牌在网页「系统设置 → 应用令牌」里生成，只显示一次。")
                .font(.caption).foregroundStyle(.secondary)
            if let error { Text(error).foregroundStyle(.red).font(.callout) }
            Button {
                Task { await connect() }
            } label: {
                if busy { ProgressView().controlSize(.small) } else { Text("连接").frame(width: 120) }
            }
            .keyboardShortcut(.defaultAction)
            .controlSize(.large)
            .disabled(busy || token.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func connect() async {
        busy = true
        error = nil
        defer { busy = false }
        guard let url = Settings.normalize(server) else { error = "服务器地址格式不对"; return }
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard t.hasPrefix("xa_app_") else { error = "令牌应以 xa_app_ 开头"; return }
        let old = Settings.serverURL
        Settings.serverURL = url
        do {
            _ = try await API.shared.request("GET", "/api/auth/status", token: t)
            _ = try await API.shared.request("GET", "/api/app-tokens", token: t) // proves the token is accepted
            Settings.token = t
            onDone()
        } catch {
            Settings.serverURL = old
            self.error = "连接失败：\(error.localizedDescription)"
        }
    }
}
