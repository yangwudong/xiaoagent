import AppKit
import AVFoundation
import Combine
import MediaPlayer

/// Native player (ADR-012 §3): AVPlayer + Now Playing + remote commands (media keys, Control Center, AirPods).
/// Streams come from the server (`/api/web-player/stream`), album progress goes back to it.
@MainActor
final class Player: ObservableObject {
    static let shared = Player()

    struct Track: Equatable {
        let title: String
        let artist: String
        let album: String?
        let artworkURL: URL?
        let durationSec: Double?
        let raw: [String: Any]
        static func == (a: Track, b: Track) -> Bool { a.title == b.title && a.artist == b.artist && a.album == b.album }
    }

    struct AlbumCtx: Equatable {
        let albumId: String
        let title: String
        let episodeCount: Int
        var index: Int
    }

    @Published private(set) var track: Track?
    @Published private(set) var album: AlbumCtx?
    @Published private(set) var isPlaying = false
    @Published private(set) var isLoading = false
    @Published private(set) var position: Double = 0
    @Published private(set) var duration: Double = 0
    @Published private(set) var error: String?
    @Published var rate: Float = UserDefaults.standard.object(forKey: "rate") as? Float ?? 1 {
        didSet {
            UserDefaults.standard.set(rate, forKey: "rate")
            if isPlaying { avPlayer.rate = rate }
            updateNowPlaying()
        }
    }
    @Published private(set) var sleepAt: Date?
    @Published private(set) var audioId: String?
    @Published var volume: Float = UserDefaults.standard.object(forKey: "volume") as? Float ?? 1 {
        didSet {
            UserDefaults.standard.set(volume, forKey: "volume")
            avPlayer.volume = volume
        }
    }

    let avPlayer = AVPlayer()
    private var queue: [[String: Any]] = []
    private var queueIndex = -1
    private var timeObserver: Any?
    private var cancellables = Set<AnyCancellable>()
    private var saveTimer: Timer?
    private var sleepTimer: Timer?
    private var urlIssuedAt = Date.distantPast
    private var retried = false
    private var artwork: MPMediaItemArtwork?

    private init() {
        avPlayer.automaticallyWaitsToMinimizeStalling = true
        avPlayer.volume = volume
        timeObserver = avPlayer.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main) { [weak self] t in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.position = t.seconds.isFinite ? t.seconds : 0
                if let d = self.avPlayer.currentItem?.duration.seconds, d.isFinite, d > 0 { self.duration = d }
            }
        }
        avPlayer.publisher(for: \.timeControlStatus).receive(on: RunLoop.main).sink { [weak self] s in
            guard let self else { return }
            self.isPlaying = s == .playing
            self.isLoading = s == .waitingToPlayAtSpecifiedRate
            if s == .playing { self.retried = false; self.startSaving() } else { self.stopSaving() }
            self.updateNowPlaying()
        }.store(in: &cancellables)
        NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification).receive(on: RunLoop.main).sink { [weak self] n in
            guard let self, (n.object as? AVPlayerItem) === self.avPlayer.currentItem else { return }
            Task { await self.onEnded() }
        }.store(in: &cancellables)
        NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification).receive(on: RunLoop.main).sink { [weak self] _ in
            Task { await self?.onFailure() }
        }.store(in: &cancellables)
        setupRemoteCommands()
    }

    // MARK: - Public

    func playAlbum(id: String, title: String, episodeCount: Int, episodeIndex: Int?) async {
        await saveProgressIfAlbum()
        var index = episodeIndex ?? 0
        var startAt: Double = 0
        if episodeIndex == nil, let sp = try? await API.shared.request("GET", "/api/web-player/start/\(id)") {
            index = sp["index"] as? Int ?? 0
            startAt = (sp["positionMs"] as? Double ?? 0) / 1000
        }
        album = AlbumCtx(albumId: id, title: title, episodeCount: episodeCount, index: index)
        queue = []
        queueIndex = -1
        await loadCurrent(startAt: startAt)
    }

    func playTracks(_ tracks: [[String: Any]], start: Int) async {
        await saveProgressIfAlbum()
        album = nil
        queue = tracks
        queueIndex = max(0, min(start, tracks.count - 1))
        await loadCurrent()
    }

    func appendTracks(_ tracks: [[String: Any]]) async {
        if album != nil || track == nil { return await playTracks(tracks, start: 0) }
        queue.append(contentsOf: tracks)
    }

    func togglePlay() {
        guard track != nil else { return }
        if isPlaying { avPlayer.pause(); Task { await saveProgressIfAlbum() }; return }
        // stream tokens expire: refresh the URL after a long pause
        if Date().timeIntervalSince(urlIssuedAt) > 50 * 60 {
            let at = position
            Task { await loadCurrent(startAt: at) }
            return
        }
        avPlayer.playImmediately(atRate: rate)
    }

    func pause() { if isPlaying { togglePlay() } }

    func seek(to seconds: Double) {
        let t = max(0, min(seconds, duration > 0 ? duration : seconds))
        avPlayer.seek(to: CMTime(seconds: t, preferredTimescale: 600)) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateNowPlaying() }
        }
        position = t
    }

    func skip(_ delta: Double) { seek(to: position + delta) }

    func next() async {
        if var a = album {
            guard a.index + 1 < a.episodeCount else { return }
            await saveProgressIfAlbum()
            a.index += 1
            album = a
            return await loadCurrent()
        }
        guard queueIndex + 1 < queue.count else { return }
        queueIndex += 1
        await loadCurrent()
    }

    func prev() async {
        if position > 5 { return seek(to: 0) }
        if var a = album {
            guard a.index > 0 else { return seek(to: 0) }
            await saveProgressIfAlbum()
            a.index -= 1
            album = a
            return await loadCurrent()
        }
        guard queueIndex > 0 else { return seek(to: 0) }
        queueIndex -= 1
        await loadCurrent()
    }

    func setSleep(minutes: Int?) {
        sleepTimer?.invalidate()
        sleepTimer = nil
        guard let m = minutes else { sleepAt = nil; return }
        sleepAt = Date().addingTimeInterval(Double(m) * 60)
        sleepTimer = Timer.scheduledTimer(withTimeInterval: Double(m) * 60, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.sleepAt = nil
                self?.pause()
            }
        }
    }

    func stopAndClear() async {
        await saveProgressIfAlbum()
        avPlayer.pause()
        avPlayer.replaceCurrentItem(with: nil)
        track = nil
        album = nil
        audioId = nil
        queue = []
        queueIndex = -1
        position = 0
        duration = 0
        setSleep(minutes: nil)
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    // MARK: - Loading

    private func loadCurrent(startAt: Double = 0) async {
        var body: [String: Any]
        if let a = album {
            body = ["albumId": a.albumId, "episodeIndex": a.index]
        } else if queue.indices.contains(queueIndex) {
            body = ["track": queue[queueIndex]]
        } else { return }
        isLoading = true
        error = nil
        do {
            let r = try await API.shared.request("POST", "/api/web-player/stream", body: body)
            guard let path = r["url"] as? String, let t = r["track"] as? [String: Any] else { throw APIError(message: "服务器返回格式不对", status: 0) }
            audioId = r["audioId"] as? String
            let item = AVPlayerItem(url: try API.shared.url(path))
            item.audioTimePitchAlgorithm = .timeDomain // keep voices natural at 1.25–2x
            urlIssuedAt = Date()
            track = Self.makeTrack(t)
            duration = track?.durationSec ?? 0
            position = startAt
            avPlayer.replaceCurrentItem(with: item)
            if startAt > 1 { await avPlayer.seek(to: CMTime(seconds: startAt, preferredTimescale: 600)) }
            avPlayer.playImmediately(atRate: rate)
            loadArtwork()
            updateNowPlaying()
        } catch {
            isLoading = false
            self.error = error.localizedDescription
        }
    }

    private static func makeTrack(_ t: [String: Any]) -> Track {
        var art: URL?
        if let p = t["picUrl"] as? String { art = URL(string: p, relativeTo: Settings.serverURL)?.absoluteURL }
        return Track(
            title: t["title"] as? String ?? "未知",
            artist: t["artist"] as? String ?? "",
            album: t["album"] as? String,
            artworkURL: art,
            durationSec: t["durationSec"] as? Double,
            raw: t
        )
    }

    private func onEnded() async {
        if var a = album {
            if a.index + 1 < a.episodeCount {
                a.index += 1
                album = a
                await saveProgress(completed: false, positionOverride: 0)
                await loadCurrent()
            } else {
                await saveProgress(completed: true, positionOverride: duration)
            }
            return
        }
        if queueIndex + 1 < queue.count {
            queueIndex += 1
            await loadCurrent()
        }
    }

    /// Expired token / network blip: get a fresh URL once and continue where it stopped.
    private func onFailure() async {
        guard !retried, track != nil else { error = "播放出错"; return }
        retried = true
        await loadCurrent(startAt: position)
    }

    // MARK: - Progress (shared with speakers & web)

    private func saveProgress(completed: Bool, positionOverride: Double? = nil) async {
        guard let a = album else { return }
        let ms = Int(((positionOverride ?? position) * 1000).rounded())
        _ = try? await API.shared.request("POST", "/api/web-player/progress", body: [
            "albumId": a.albumId, "episodeIndex": a.index, "positionMs": ms, "completed": completed,
        ])
    }

    func saveProgressIfAlbum() async {
        if album != nil, track != nil { await saveProgress(completed: false) }
    }

    private func startSaving() {
        stopSaving()
        guard album != nil else { return }
        saveTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.saveProgressIfAlbum() }
        }
    }

    private func stopSaving() {
        saveTimer?.invalidate()
        saveTimer = nil
    }

    // MARK: - Now Playing / remote commands

    private func setupRemoteCommands() {
        let c = MPRemoteCommandCenter.shared()
        c.playCommand.addTarget { [weak self] _ in MainActor.assumeIsolated { if self?.isPlaying == false { self?.togglePlay() } }; return .success }
        c.pauseCommand.addTarget { [weak self] _ in MainActor.assumeIsolated { self?.pause() }; return .success }
        c.togglePlayPauseCommand.addTarget { [weak self] _ in MainActor.assumeIsolated { self?.togglePlay() }; return .success }
        c.nextTrackCommand.addTarget { [weak self] _ in Task { @MainActor in await self?.next() }; return .success }
        c.previousTrackCommand.addTarget { [weak self] _ in Task { @MainActor in await self?.prev() }; return .success }
        c.skipBackwardCommand.preferredIntervals = [15]
        c.skipForwardCommand.preferredIntervals = [30]
        c.skipBackwardCommand.addTarget { [weak self] _ in MainActor.assumeIsolated { self?.skip(-15) }; return .success }
        c.skipForwardCommand.addTarget { [weak self] _ in MainActor.assumeIsolated { self?.skip(30) }; return .success }
        c.changePlaybackPositionCommand.addTarget { [weak self] e in
            guard let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            MainActor.assumeIsolated { self?.seek(to: e.positionTime) }
            return .success
        }
        c.changePlaybackRateCommand.supportedPlaybackRates = [0.8, 1, 1.25, 1.5, 2]
        c.changePlaybackRateCommand.addTarget { [weak self] e in
            guard let e = e as? MPChangePlaybackRateCommandEvent else { return .commandFailed }
            MainActor.assumeIsolated { self?.rate = e.playbackRate }
            return .success
        }
    }

    private func updateNowPlaying() {
        guard let t = track else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: t.title,
            MPMediaItemPropertyArtist: t.artist,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? Double(rate) : 0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
        ]
        if let al = album?.title ?? t.album { info[MPMediaItemPropertyAlbumTitle] = al }
        if duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = duration }
        if let a = album {
            info[MPNowPlayingInfoPropertyPlaybackQueueIndex] = a.index
            info[MPNowPlayingInfoPropertyPlaybackQueueCount] = a.episodeCount
        }
        if let art = artwork { info[MPMediaItemPropertyArtwork] = art }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
    }

    private func loadArtwork() {
        artwork = nil
        guard let u = track?.artworkURL else { return }
        var req = URLRequest(url: u)
        if let token = Settings.token, u.host == Settings.serverURL?.host { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        URLSession.shared.dataTask(with: req) { data, _, _ in
            guard let data, let img = NSImage(data: data) else { return }
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated {
                    self?.artwork = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
                    self?.artworkImage = img
                    self?.updateNowPlaying()
                }
            }
        }.resume()
    }

    @Published private(set) var artworkImage: NSImage?

    // MARK: - Page bridge (本机播放 tab mirrors the native player)

    func playQueue(index: Int) async {
        guard album == nil, queue.indices.contains(index) else { return }
        queueIndex = index
        await loadCurrent()
    }

    func removeFromQueue(index: Int) {
        guard album == nil, queue.indices.contains(index), index != queueIndex else { return }
        queue.remove(at: index)
        if index < queueIndex { queueIndex -= 1 }
    }

    /// JSON-able state for `window.__xaNativeState` (shape of web/src/webPlayer.ts NativeState).
    func pageState() -> [String: Any] {
        var t: Any = NSNull()
        if let tr = track { t = tr.raw }
        var al: Any = NSNull()
        if let a = album { al = ["albumId": a.albumId, "title": a.title, "episodeCount": a.episodeCount, "index": a.index] }
        return [
            "track": t,
            "album": al,
            "queue": queue,
            "queueIndex": queueIndex,
            "playing": isPlaying,
            "loading": isLoading,
            "positionMs": Int(position * 1000),
            "durationMs": Int(duration * 1000),
            "rate": rate,
            "volume": volume,
            "audioId": audioId ?? NSNull(),
            "sleepAt": sleepAt.map { $0.timeIntervalSince1970 * 1000 } ?? NSNull(),
            "error": error ?? NSNull(),
        ]
    }

    var subtitle: String {
        if let a = album { return "\(a.title) · \(a.index + 1)/\(a.episodeCount)" }
        return track?.artist ?? ""
    }
}
