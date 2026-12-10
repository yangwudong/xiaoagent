import AppKit
import Combine
import SwiftUI
import WebKit

/// Main window: the existing web UI in a WKWebView + a native player bar (ADR-012 §4).
/// Small UI state shared between the page and native chrome.
@MainActor
final class UIState: ObservableObject {
    static let shared = UIState()
    @Published var webTab = ""
}

struct MainView: View {
    @ObservedObject var player = Player.shared
    @ObservedObject var ui = UIState.shared
    @State private var configured = Settings.isConfigured
    @State private var reloadNonce = 0

    var body: some View {
        Group {
            if configured {
                VStack(spacing: 0) {
                    WebContainer(reloadNonce: reloadNonce)
                    if player.track != nil && ui.webTab != "local" {
                        Divider()
                        PlayerBar(player: player)
                    }
                }
            } else {
                LoginView { configured = true; reloadNonce += 1 }
            }
        }
        .frame(minWidth: 900, minHeight: 620)
        .onReceive(NotificationCenter.default.publisher(for: .xaSignedOut)) { _ in configured = false }
        .onReceive(NotificationCenter.default.publisher(for: .xaReload)) { _ in reloadNonce += 1 }
    }
}

extension Notification.Name {
    static let xaSignedOut = Notification.Name("xaSignedOut")
    static let xaReload = Notification.Name("xaReload")
}

// MARK: - Web view

struct WebContainer: NSViewRepresentable {
    let reloadNonce: Int

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        cfg.userContentController.add(context.coordinator, name: "xiaoagent")
        cfg.mediaTypesRequiringUserActionForPlayback = []
        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.navigationDelegate = context.coordinator
        wv.allowsBackForwardNavigationGestures = false
        wv.setValue(false, forKey: "drawsBackground") // no white flash before the dark UI loads
        context.coordinator.webView = wv
        context.coordinator.load()
        return wv
    }

    func updateNSView(_ wv: WKWebView, context: Context) {
        if context.coordinator.lastNonce != reloadNonce {
            context.coordinator.lastNonce = reloadNonce
            context.coordinator.load()
        }
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        weak var webView: WKWebView?
        var lastNonce = 0
        private var refreshing = false
        private var stateSub: AnyCancellable?
        private var lastPush = Date.distantPast

        override init() {
            super.init()
            // Mirror the native player into the page (本机播放 tab): on every change, at most ~4×/s,
            // plus a 1 s heartbeat while playing so the position keeps moving.
            let p = Player.shared
            stateSub = Publishers.MergeMany(
                p.$track.map { _ in () }.eraseToAnyPublisher(),
                p.$album.map { _ in () }.eraseToAnyPublisher(),
                p.$isPlaying.map { _ in () }.eraseToAnyPublisher(),
                p.$isLoading.map { _ in () }.eraseToAnyPublisher(),
                p.$rate.map { _ in () }.eraseToAnyPublisher(),
                p.$volume.map { _ in () }.eraseToAnyPublisher(),
                p.$sleepAt.map { _ in () }.eraseToAnyPublisher(),
                p.$error.map { _ in () }.eraseToAnyPublisher(),
                p.$position.filter { _ in Date().timeIntervalSince(self.lastPush) > 1 }.map { _ in () }.eraseToAnyPublisher()
            )
            .throttle(for: .milliseconds(250), scheduler: RunLoop.main, latest: true)
            .sink { [weak self] in self?.pushState() }
        }

        @MainActor func pushState() {
            guard let wv = webView,
                  let data = try? JSONSerialization.data(withJSONObject: Player.shared.pageState()),
                  let json = String(data: data, encoding: .utf8) else { return }
            lastPush = Date()
            wv.evaluateJavaScript("window.__xaNativeState && window.__xaNativeState(\(json))", completionHandler: nil)
        }

        /// Fresh session cookie from the app token, then load the web UI.
        func load() {
            guard let wv = webView, let base = Settings.serverURL else { return }
            Task { @MainActor in
                do {
                    let cookie = try await API.shared.webSessionCookie()
                    await wv.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
                    wv.load(URLRequest(url: base))
                } catch let e as APIError where e.status == 401 {
                    Settings.token = nil
                    NotificationCenter.default.post(name: .xaSignedOut, object: nil)
                } catch {
                    wv.loadHTMLString(Self.offlineHTML(error.localizedDescription), baseURL: nil)
                }
            }
        }

        static func offlineHTML(_ msg: String) -> String {
            """
            <html><body style="background:#020617;color:#cbd5e1;font:14px -apple-system;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
            <div style="text-align:center"><div style="font-size:16px;margin-bottom:8px">连不上 XiaoAgent 服务器</div>
            <div style="color:#64748b">\(msg.replacingOccurrences(of: "<", with: "&lt;"))</div>
            <div style="color:#64748b;margin-top:12px">检查 Tailscale / 网络后，菜单栏 → 重新载入</div></div></body></html>
            """
        }

        // Page → native player
        func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let m = message.body as? [String: Any], let type = m["type"] as? String else { return }
            Task { @MainActor in
                let p = Player.shared
                switch type {
                case "playAlbum":
                    guard let id = m["albumId"] as? String else { return }
                    await p.playAlbum(id: id, title: m["title"] as? String ?? "", episodeCount: m["episodeCount"] as? Int ?? 1, episodeIndex: m["episodeIndex"] as? Int)
                case "playTracks":
                    await p.playTracks(m["tracks"] as? [[String: Any]] ?? [], start: m["start"] as? Int ?? 0)
                case "appendTracks":
                    await p.appendTracks(m["tracks"] as? [[String: Any]] ?? [])
                case "command":
                    await self.handleCommand(m)
                case "tab":
                    UIState.shared.webTab = m["tab"] as? String ?? ""
                default: break
                }
                self.pushState()
            }
        }

        @MainActor private func handleCommand(_ m: [String: Any]) async {
            let p = Player.shared
            let num = { (k: String) -> Double? in (m[k] as? NSNumber)?.doubleValue }
            switch m["cmd"] as? String {
            case "togglePlay": p.togglePlay()
            case "seek": if let ms = num("ms") { p.seek(to: ms / 1000) }
            case "skip": if let s = num("seconds") { p.skip(s) }
            case "next": await p.next()
            case "prev": await p.prev()
            case "rate": if let r = num("rate") { p.rate = Float(r) }
            case "volume": if let v = num("volume") { p.volume = Float(max(0, min(1, v))) }
            case "sleep": p.setSleep(minutes: num("minutes").map { Int($0) })
            case "stop": await p.stopAndClear()
            case "queueIndex": if let i = num("index") { await p.playQueue(index: Int(i)) }
            case "queueRemove": if let i = num("index") { p.removeFromQueue(index: Int(i)) }
            default: break
            }
        }

        // Session expired inside the page (it shows the login form): renew the cookie once.
        func webView(_ wv: WKWebView, didFinish navigation: WKNavigation!) {
            Task { @MainActor in self.pushState() }
            wv.evaluateJavaScript("document.body.innerText.includes('管理员登录') && !!document.querySelector('input[type=password]')") { [weak self] r, _ in
                guard let self, (r as? Bool) == true, !self.refreshing else { return }
                self.refreshing = true
                self.load()
                DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.refreshing = false }
            }
        }

        // External links open in the default browser
        func webView(_ wv: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if let u = action.request.url, action.navigationType == .linkActivated, u.host != Settings.serverURL?.host {
                NSWorkspace.shared.open(u)
                return decisionHandler(.cancel)
            }
            decisionHandler(.allow)
        }
    }
}

// MARK: - Player bar

struct PlayerBar: View {
    @ObservedObject var player: Player
    @State private var dragging: Double?

    var body: some View {
        VStack(spacing: 6) {
            Slider(value: Binding(get: { dragging ?? player.position }, set: { dragging = $0 }), in: 0...max(1, player.duration)) { editing in
                if !editing, let d = dragging { player.seek(to: d); dragging = nil }
            }
            .controlSize(.small)
            HStack(spacing: 14) {
                Artwork(image: player.artworkImage).frame(width: 40, height: 40)
                VStack(alignment: .leading, spacing: 2) {
                    Text(player.track?.title ?? "").font(.headline).lineLimit(1)
                    Text("\(timeString(dragging ?? player.position)) / \(timeString(player.duration)) · \(player.subtitle)")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    if let e = player.error { Text(e).font(.caption).foregroundStyle(.red).lineLimit(1) }
                }
                Spacer()
                Transport(player: player)
                Spacer()
                RateMenu(player: player)
                SleepMenu(player: player)
                AirPlayButton().frame(width: 28, height: 28)
                Button { Task { await player.stopAndClear() } } label: { Image(systemName: "xmark") }
                    .buttonStyle(.borderless).help("停止并关闭")
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(.bar)
    }
}

struct Transport: View {
    @ObservedObject var player: Player
    var big = true
    var body: some View {
        HStack(spacing: big ? 18 : 12) {
            Button { player.skip(-15) } label: { Image(systemName: "gobackward.15") }.help("后退 15 秒")
            Button { Task { await player.prev() } } label: { Image(systemName: "backward.fill") }.help("上一集")
            Button { player.togglePlay() } label: {
                Image(systemName: player.isLoading ? "hourglass" : player.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                    .font(.system(size: big ? 30 : 24))
            }.help(player.isPlaying ? "暂停" : "播放")
            Button { Task { await player.next() } } label: { Image(systemName: "forward.fill") }.help("下一集")
            Button { player.skip(30) } label: { Image(systemName: "goforward.30") }.help("快进 30 秒")
        }
        .buttonStyle(.borderless)
        .font(.system(size: big ? 15 : 13))
    }
}

struct RateMenu: View {
    @ObservedObject var player: Player
    var body: some View {
        Menu {
            ForEach([Float(0.8), 1, 1.25, 1.5, 2], id: \.self) { r in
                Button { player.rate = r } label: { Text(r == player.rate ? "✓ \(rateLabel(r))" : rateLabel(r)) }
            }
        } label: { Text(rateLabel(player.rate)).monospacedDigit() }
            .menuStyle(.borderlessButton).fixedSize().help("倍速")
    }
}

struct SleepMenu: View {
    @ObservedObject var player: Player
    var body: some View {
        Menu {
            ForEach([15, 30, 45, 60, 90], id: \.self) { m in Button("\(m) 分钟后停止") { player.setSleep(minutes: m) } }
            if player.sleepAt != nil { Divider(); Button("取消定时") { player.setSleep(minutes: nil) } }
        } label: {
            if let at = player.sleepAt {
                Text("⏰ \(Int(max(1, ceil(at.timeIntervalSinceNow / 60))))分")
            } else { Image(systemName: "alarm") }
        }
        .menuStyle(.borderlessButton).fixedSize().help("定时关闭")
    }
}

struct Artwork: View {
    let image: NSImage?
    var body: some View {
        Group {
            if let image { Image(nsImage: image).resizable().aspectRatio(contentMode: .fill) }
            else { ZStack { Color.gray.opacity(0.2); Image(systemName: "waveform").foregroundStyle(.secondary) } }
        }
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

/// AirPlay output picker (HomePod / AirPlay speakers).
import AVKit
struct AirPlayButton: NSViewRepresentable {
    func makeNSView(context: Context) -> AVRoutePickerView {
        let v = AVRoutePickerView()
        v.player = Player.shared.avPlayer
        v.isRoutePickerButtonBordered = false
        return v
    }
    func updateNSView(_ v: AVRoutePickerView, context: Context) {}
}

func timeString(_ s: Double) -> String {
    guard s.isFinite, s > 0 else { return "0:00" }
    let t = Int(s)
    return t >= 3600 ? String(format: "%d:%02d:%02d", t / 3600, t / 60 % 60, t % 60) : String(format: "%d:%02d", t / 60, t % 60)
}

func rateLabel(_ r: Float) -> String { r == 1 ? "1×" : String(format: "%g×", r) }
