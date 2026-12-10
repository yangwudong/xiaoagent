import AppKit
import Combine
import MediaPlayer
import SwiftUI

/// Menu bar icon + mini player; the main window shows the app in the Dock, closing it hides the
/// Dock icon while playback continues (ADR-012 §2).
@main
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }

    private var statusItem: NSStatusItem!
    private let popover = NSPopover()
    private var window: NSWindow?
    private var cancellables = Set<AnyCancellable>()

    func applicationDidFinishLaunching(_ n: Notification) {
        buildMainMenu()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let b = statusItem.button {
            b.image = NSImage(systemSymbolName: "waveform", accessibilityDescription: "XiaoAgent")
            b.target = self
            b.action = #selector(statusClicked(_:))
            b.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
        popover.behavior = .transient
        popover.contentSize = NSSize(width: 340, height: 210)
        popover.contentViewController = NSHostingController(rootView: MiniPlayer(
            openWindow: { [weak self] in self?.showWindow() },
            quit: { NSApp.terminate(nil) }
        ))
        // menu bar icon reflects playback
        Player.shared.$isPlaying.receive(on: RunLoop.main).sink { [weak self] playing in
            self?.statusItem.button?.image = NSImage(systemSymbolName: playing ? "waveform.circle.fill" : "waveform", accessibilityDescription: "XiaoAgent")
        }.store(in: &cancellables)
        showWindow()
        if ProcessInfo.processInfo.environment["XIAOAGENT_DEBUG_DUMP"] != nil { startDebugDump() }
    }

    /// Smoke-test aid (only with XIAOAGENT_DEBUG_DUMP=path): every 2 s write player + Now Playing +
    /// activation state as JSON, since Control Center can't be read from outside on recent macOS.
    private func startDebugDump() {
        let path = ProcessInfo.processInfo.environment["XIAOAGENT_DEBUG_DUMP"]!
        Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
            MainActor.assumeIsolated {
                let p = Player.shared
                let np = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
                let dump: [String: Any] = [
                    "track": p.track?.title ?? NSNull(),
                    "subtitle": p.subtitle,
                    "playing": p.isPlaying,
                    "position": p.position,
                    "rate": p.rate,
                    "activationPolicy": NSApp.activationPolicy() == .regular ? "regular" : NSApp.activationPolicy() == .accessory ? "accessory" : "prohibited",
                    "nowPlaying.title": np[MPMediaItemPropertyTitle] as? String ?? NSNull(),
                    "nowPlaying.album": np[MPMediaItemPropertyAlbumTitle] as? String ?? NSNull(),
                    "nowPlaying.queue": "\(np[MPNowPlayingInfoPropertyPlaybackQueueIndex] ?? "-")/\(np[MPNowPlayingInfoPropertyPlaybackQueueCount] ?? "-")",
                    "nowPlaying.state": MPNowPlayingInfoCenter.default().playbackState.rawValue,
                ]
                if let data = try? JSONSerialization.data(withJSONObject: dump, options: [.sortedKeys]) { try? data.write(to: URL(fileURLWithPath: path)) }
            }
        }
    }

    // Clicking the Dock icon / reopening brings the window back
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWindow()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ n: Notification) {
        let sem = DispatchSemaphore(value: 0)
        Task { await Player.shared.saveProgressIfAlbum(); sem.signal() }
        _ = sem.wait(timeout: .now() + 2)
    }

    @objc private func statusClicked(_ sender: NSStatusBarButton) {
        if NSApp.currentEvent?.type == .rightMouseUp {
            let m = NSMenu()
            m.addItem(withTitle: "打开 XiaoAgent", action: #selector(openFromMenu), keyEquivalent: "").target = self
            m.addItem(withTitle: "重新载入", action: #selector(reload), keyEquivalent: "").target = self
            m.addItem(withTitle: "退出登录…", action: #selector(signOut), keyEquivalent: "").target = self
            m.addItem(.separator())
            m.addItem(withTitle: "退出", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
            statusItem.menu = m
            statusItem.button?.performClick(nil)
            statusItem.menu = nil
            return
        }
        if popover.isShown { popover.performClose(nil) }
        else {
            popover.show(relativeTo: sender.bounds, of: sender, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
        }
    }

    @objc private func openFromMenu() { showWindow() }
    @objc private func reload() { NotificationCenter.default.post(name: .xaReload, object: nil); showWindow() }

    @objc private func signOut() {
        let a = NSAlert()
        a.messageText = "退出登录？"
        a.informativeText = "会从钥匙串删除应用令牌。服务器上的令牌请在网页「应用令牌」里吊销。"
        a.addButton(withTitle: "退出登录")
        a.addButton(withTitle: "取消")
        guard a.runModal() == .alertFirstButtonReturn else { return }
        Task { await Player.shared.stopAndClear() }
        Settings.token = nil
        NotificationCenter.default.post(name: .xaSignedOut, object: nil)
        showWindow()
    }

    func showWindow() {
        NSApp.setActivationPolicy(.regular)
        if window == nil {
            let w = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1180, height: 820),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered, defer: false
            )
            w.title = "XiaoAgent"
            w.titlebarAppearsTransparent = true
            w.isReleasedWhenClosed = false
            w.contentView = NSHostingView(rootView: MainView())
            w.setFrameAutosaveName("XiaoAgentMain")
            if !w.setFrameUsingName("XiaoAgentMain") { w.center() }
            w.delegate = self
            window = w
        }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // Closing the window: keep running in the menu bar, drop the Dock icon
    func windowWillClose(_ n: Notification) {
        DispatchQueue.main.async { NSApp.setActivationPolicy(.accessory) }
    }

    private func buildMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 XiaoAgent", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "重新载入", action: #selector(reload), keyEquivalent: "r").target = self
        appMenu.addItem(withTitle: "退出登录…", action: #selector(signOut), keyEquivalent: "").target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 XiaoAgent", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出 XiaoAgent", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit

        let playItem = NSMenuItem()
        main.addItem(playItem)
        let play = NSMenu(title: "播放")
        play.addItem(withTitle: "播放 / 暂停", action: #selector(menuToggle), keyEquivalent: " ").target = self
        play.addItem(withTitle: "后退 15 秒", action: #selector(menuBack), keyEquivalent: String(UnicodeScalar(NSLeftArrowFunctionKey)!)).target = self
        play.addItem(withTitle: "快进 30 秒", action: #selector(menuFwd), keyEquivalent: String(UnicodeScalar(NSRightArrowFunctionKey)!)).target = self
        playItem.submenu = play

        let winItem = NSMenuItem()
        main.addItem(winItem)
        let win = NSMenu(title: "窗口")
        win.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        win.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winItem.submenu = win
        NSApp.mainMenu = main
    }

    @objc private func menuToggle() { Player.shared.togglePlay() }
    @objc private func menuBack() { Player.shared.skip(-15) }
    @objc private func menuFwd() { Player.shared.skip(30) }
}

/// Popover from the menu bar icon.
struct MiniPlayer: View {
    @ObservedObject var player = Player.shared
    var openWindow: () -> Void
    var quit: () -> Void
    @State private var dragging: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if player.track != nil {
                HStack(spacing: 10) {
                    Artwork(image: player.artworkImage).frame(width: 48, height: 48)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(player.track?.title ?? "").font(.headline).lineLimit(1)
                        Text(player.subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Slider(value: Binding(get: { dragging ?? player.position }, set: { dragging = $0 }), in: 0...max(1, player.duration)) { editing in
                    if !editing, let d = dragging { player.seek(to: d); dragging = nil }
                }
                .controlSize(.mini)
                HStack {
                    Text(timeString(dragging ?? player.position)).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                    Spacer()
                    Text(timeString(player.duration)).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                }
                HStack {
                    Spacer()
                    Transport(player: player, big: false)
                    Spacer()
                }
                HStack {
                    RateMenu(player: player)
                    SleepMenu(player: player)
                    AirPlayButton().frame(width: 24, height: 24)
                    Spacer()
                }
            } else {
                Text("没有在本机播放").foregroundStyle(.secondary)
                Text("在主窗口里把「播放到」选成「本机（Mac）」").font(.caption).foregroundStyle(.secondary)
            }
            Divider()
            HStack {
                Button("打开 XiaoAgent", action: openWindow)
                Spacer()
                Button("退出", action: quit)
            }
            .buttonStyle(.borderless)
        }
        .padding(14)
        .frame(width: 340)
    }
}
