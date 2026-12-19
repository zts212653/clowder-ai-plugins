import CatCafeKit
import Foundation
import Observation
import SwiftUI
import UIKit

enum AppTab: Hashable {
    case home
    case works
    case general
}

enum Route: Hashable {
    case conversation(id: String, focusMessageId: String?)
    case group(id: String, name: String)
    case newConversation
    case task(id: String, title: String?)
}

/// Parameters for presenting Screen 8 (full-screen Work Viewer) from the Works tab, a chat work card, or a task page.
struct PresentedWork: Identifiable, Hashable {
    var contentRef: String
    var ownerRevision: Int
    var title: String
    var kind: WorkMediaKind
    var mime: String?
    var coverSrc: String?
    var threadId: String?
    var threadTitle: String?
    var cat: CatRef?

    var id: String { "\(contentRef)#\(ownerRevision)" }
}

enum ConnectionState: Equatable {
    /// First attempt, or a quiet retry after the server closed the stream.
    case connecting
    case online
    /// The last attempt failed; the next one is scheduled.
    case offline(retryAt: Date)

    var isOffline: Bool {
        if case .offline = self { return true }
        return false
    }
}

/// App-wide state: pairing, the gateway client, the quiet view, the event stream,
/// and one store per conversation that has been opened.
@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case pairing(notice: String?)
        case paired
    }

    private(set) var phase: Phase
    private(set) var paired: PairedGateway?
    private(set) var client: GatewayClient?
    private(set) var home: HomeResponse?
    private(set) var homeFaceRevision = 0
    /// serverTime − local clock at the last home, so "跑了多久" is not off by the phone's clock.
    private(set) var serverSkewMs: EpochMs = 0
    private(set) var homeError: String?
    private(set) var connection: ConnectionState = .connecting
    var path: [Route] = [] {
        didSet { updateFocus() }
    }
    var selectedTab: AppTab = .home {
        didSet {
            if oldValue != selectedTab {
                if oldValue == .general, let genId = home?.generalConversationId {
                    stores[genId]?.leftEnd()
                }
                updateFocus()
            }
        }
    }
    var drawerOpen = false {
        didSet {
            if drawerOpen {
                for store in stores.values { store.leftEnd() }
            }
            updateFocus()
        }
    }
    var showMore = false { didSet { updateSheetFlag() } }
    var showSettings = false { didSet { updateSheetFlag() } }
    var showStale = false { didSet { updateSheetFlag() } }
    var showQuiet = false { didSet { updateSheetFlag() } }
    var showTodo = false { didSet { updateSheetFlag() } }
    let todo = TodoStore()
    /// Screen 8 full-screen work viewer; closing returns to the exact screen that opened it.
    var presentedWork: PresentedWork? {
        didSet {
            if presentedWork == nil { workChatConversationId = nil }
            updateSheetFlag()
        }
    }
    /// Set while the bottom conversation sheet inside Screen 8 is open so focus/read tracking stays exact.
    var workChatConversationId: String? {
        didSet { updateFocus() }
    }
    private(set) var sheetShown = false
    /// Routable cats in desktop catalog order (`GET /v1/cats`), for the `@` mention picker.
    private(set) var mentionCats: [MentionCat] = []
    /// A short notice on home and the drawer/sheets.
    var toast: String?
    /// 忽略 reasons whose dismissal failed, by waiting item id: the item's card opens with its reason again.
    var ignoreReasons: [String: String] = [:]
    /// The Apple Watch asked for a key that does not go over by itself (its own was turned off on the Mac,
    /// or the watch app lost it): 重新配对 beside Apple Watch in the corner list hands it a new one. Kept on
    /// disk (`WatchKeyAsks`) until he answers it, since the app may be closed before he opens it.
    private(set) var watchAsked = false
    /// A watch with Cat Café on it is paired with this phone: 重新配对 for it is always there.
    private(set) var watchInstalled = false

    /// One folder per pairing (`PairingFolders`): `disk` is the folder of the Mac paired now.
    @ObservationIgnored private let folders = PairingFolders()
    @ObservationIgnored private(set) var disk: DiskStore = PairingFolders().unpairedStore
    /// Per-pairing persisted draft and in-flight creation key for the New Conversation screen.
    @ObservationIgnored private(set) var newConversationCopies: NewConversationCopies = NewConversationCopies(disk: PairingFolders().unpairedStore)
    @ObservationIgnored private var heldNewConversation: [String: NewConversationCopies] = [:]
    /// Completed New Conversation editor sessions -> their created conversation id (for delayed media picks).
    @ObservationIgnored private var newConversationSessionTargets: [String: String] = [:]
    /// Monotonic counter bumped whenever `newConversationCopies` changes so `NewConversationView` stays in sync.
    private(set) var newConversationVersion = 0
    @ObservationIgnored let avatars = AvatarCache()
    @ObservationIgnored let pictures = PictureCache()
    @ObservationIgnored private let pairingStore = PairingStore()
    @ObservationIgnored private let watchLink = WatchLink()
    @ObservationIgnored private var stores: [String: ConversationStore] = [:]
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var lastEventId: String?
    /// Conversation screens currently on the navigation stack, newest last; the last one is focused.
    @ObservationIgnored private var openScreens: [String] = []
    /// The conversation on top of the navigation stack (the one on screen), observed by its view.
    private(set) var frontConversationId: String?
    /// An app-wide dialog is over whatever is on screen (the relink offer), so a conversation under it is not being looked at.
    var dialogShown = false {
        didSet {
            if dialogShown {
                for store in stores.values { store.leftEnd() }
            }
        }
    }
    private(set) var isActive = true
    @ObservationIgnored private var focusedConversationId: String?
    @ObservationIgnored private lazy var focusSync = FocusSync(
        send: { [weak self] target in
            guard let self, let client = self.client else { throw GatewayError.notPaired }
            try await client.focus(target)
        },
        onError: { [weak self] error in
            self?.handle(error)
        },
        shouldRetry: { [weak self] in
            self?.isActive == true && self?.client != nil
        },
        onIdle: { [weak self] in
            self?.endBackgroundFocusTask()
        }
    )
    @ObservationIgnored private var backgroundFocusTask: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var waker: Waker?
    /// Which home to show while Not now requests and home reads cross (CatCafeKit `HomeLedger`).
    @ObservationIgnored private var ledger = HomeLedger()
    /// The pin write in progress per conversation; the next one waits for it.
    @ObservationIgnored private var pinWrites: [String: Task<Bool, Never>] = [:]
    /// Corrections of an @ on their way, per item: one write at a time, in the order asked.
    @ObservationIgnored private var verdictWrites: [String: Task<Bool, Never>] = [:]
    /// Serialized 「总」 label switch.
    @ObservationIgnored private var generalWrite: Task<Bool, Never>?

    init() {
        let saved = pairingStore.load()
        // The saved pairing's folder (on the first launch of per-pairing folders, the old single store becomes it).
        disk = folders.atLaunch(saved: saved?.gateway.endpoint.fingerprint)
        newConversationCopies = NewConversationCopies(disk: disk)
        if let saved {
            paired = saved.gateway
            client = GatewayClient(endpoint: saved.gateway.endpoint, deviceKey: saved.deviceKey)
            phase = .paired
            if let data = disk.read(key: "home.json"), let cached = try? JSONDecoder().decode(HomeResponse.self, from: data) {
                home = cached
                ledger = HomeLedger(server: cached)
            }
            avatars.client = client
            pictures.client = client
        } else {
            phase = .pairing(notice: nil)
        }
        watchLink.current = { [weak self] in
            guard let self, let paired = self.paired, let client = self.client else { return nil }
            return (paired, client)
        }
        watchLink.asked = { [weak self] in
            guard let self, let paired = self.paired else { return }
            WatchKeyAsks().record(phoneDeviceId: paired.deviceId)
            self.watchAsked = true
        }
        watchLink.installed = { [weak self] in self?.watchInstalled = $0 }
        if let paired { watchAsked = WatchKeyAsks().isPending(phoneDeviceId: paired.deviceId) }
        watchLink.activate()
        refreshEarlier()
    }

    var nowMs: EpochMs { Date().epochMs + serverSkewMs }

    // MARK: Pairing

    func pair(with link: PairingLink) async throws {
        // The folder first, before the Mac is asked: a pairing whose drafts the phone cannot keep does not start
        // (`PairingFolders.CannotWrite`). The same Mac (by its certificate, over the LAN or a tunnel alike) opens
        // its folder as he left it: unconfirmed sends show 「没确认送到」 for him to send again. Other pairings'
        // folders stay read-only.
        let folder = try folders.open(for: link.endpoint.fingerprint, macName: link.endpoint.displayName)
        let pairing = GatewayClient(endpoint: link.endpoint, deviceKey: nil)
        let response = try await pairing.pair(code: link.code, deviceName: UIDevice.current.name)
        let gateway = PairedGateway(endpoint: link.endpoint, deviceId: response.deviceId, ownerName: response.ownerName, pairedAt: Date().epochMs)
        try pairingStore.save(gateway, deviceKey: response.deviceKey)
        dropStores()
        focusSync.reset()
        disk = folder
        loadNewConversationCopies(for: folder)
        refreshEarlier()
        home = nil
        ledger = HomeLedger()
        lastEventId = nil
        paired = gateway
        client = GatewayClient(endpoint: link.endpoint, deviceKey: response.deviceKey)
        avatars.client = client
        avatars.clear()
        pictures.client = client
        pictures.clear()
        path = []
        selectedTab = .home
        drawerOpen = false
        presentedWork = nil
        workChatConversationId = nil
        mentionCats = []
        phase = .paired
        start()
    }

    /// 重新配对 beside Apple Watch: a new key for the watch.
    func connectWatch() async {
        if await watchLink.connect() {
            WatchKeyAsks().clear()
            watchAsked = false
        } else {
            toast = String(localized: "没连上手表：Mac 没回应，或手表不在身边。稍后再试")
        }
    }

    /// 断开 (he asked): only once what he wrote or picked is on disk. When the phone cannot write it (no room), nothing
    /// changes and he is told; returns false.
    @discardableResult
    func disconnect() -> Bool {
        let saved = stores.values.map { $0.saveAll() }
        let newSaved = newConversationCopies.retry()
        guard saved.allSatisfy({ $0 }) && newSaved else {
            toast = String(localized: "手机存储写不进去，还有没存下的字、图或文件，这次没断开。空出一些空间后再断开")
            return false
        }
        unpair()
        return true
    }

    /// Unpairs: he asked (`disconnect`), or the Mac no longer knows this phone (`notice`).
    func unpair(notice: String? = nil) {
        // What he wrote or picked that the Mac may not have yet stays in this pairing's folder, untouched: pairing
        // to the same Mac again (say, to move onto a tunnel) opens it as he left it, any other pairing can only read
        // it (「全部」). Only the copies of what the Mac has go; one left behind stays in this folder alone. What the
        // phone could not write yet (no room) is kept by the app and written once it can (`dropStores`).
        if let paired {
            for store in stores.values { store.saveAll() }
            _ = newConversationCopies.retry()
            let names = (try? FileManager.default.contentsOfDirectory(atPath: disk.directory.path)) ?? []
            // Open conversations too: what they could not write yet, or a picture still being prepared, lands later.
            let ids = Set(names.compactMap { LocalKeys.Unsent(fileName: $0)?.conversationId }.filter { !$0.isEmpty }).union(stores.keys)
            let titles = Dictionary(uniqueKeysWithValues: ids.compactMap { id in conversationTitle(id).map { (id, $0) } })
            folders.close(disk, fingerprint: paired.endpoint.fingerprint, macName: paired.endpoint.displayName, titles: titles)
        }
        watchAsked = false
        eventTask?.cancel()
        eventTask = nil
        pairingStore.clear()
        // The pictures are his; they do not stay on a phone that is no longer paired.
        pictures.client = nil
        pictures.clear()
        dropStores()
        home = nil
        ledger = HomeLedger()
        client = nil
        paired = nil
        lastEventId = nil
        openScreens = []
        frontConversationId = nil
        focusedConversationId = nil
        focusSync.reset()
        path = []
        selectedTab = .home
        drawerOpen = false
        showMore = false
        showSettings = false
        showStale = false
        showQuiet = false
        showTodo = false
        todo.reset()
        presentedWork = nil
        workChatConversationId = nil
        mentionCats = []
        connection = .connecting
        phase = .pairing(notice: notice)
        disk = folders.unpairedStore
        loadNewConversationCopies(for: disk)
        refreshEarlier()
    }

    /// A conversation's title as this Mac has it, wherever the phone knows it from: home, an open conversation, or
    /// the conversation's cached page (one opened from 「全部」 is not on home).
    private func conversationTitle(_ id: String) -> String? {
        knownConversation(id)?.title ?? stores[id]?.conversation?.title
            ?? disk.read(ConversationDetail.self, key: "conversation-\(id)")?.conversation.title
    }

    // MARK: Earlier pairings

    /// Other pairings' folders that still hold his unsent words (another Mac's, or this Mac's before its certificate
    /// changed). Read-only: shown and copied, never brought in, synced or sent.
    private(set) var earlier: [EarlierPairing] = []

    func refreshEarlier() { earlier = folders.earlier(excluding: disk) }

    /// Any call that got `401 device_unknown` ends up here.
    func handle(_ error: Error) {
        if let gateway = error as? GatewayError, gateway.isDeviceRevoked {
            unpair(notice: "这台 Mac 不再认这台手机了，请重新扫码配对。")
        } else if let gateway = error as? GatewayError, gateway.isUnreachable, connection == .online {
            // REST failed while the stream still looks alive: let the stream loop decide.
            retryNow()
        }
    }

    /// Whether `client` is still the one in use. What comes back after unpairing or pairing to another Mac
    /// belongs to the old one: it is dropped, never shown, kept or acted on (an old 401 must not unpair the new).
    func isCurrent(_ client: GatewayClient) -> Bool { self.client === client }

    // MARK: New Conversation Draft Persistence

    private func loadNewConversationCopies(for store: DiskStore) {
        newConversationSessionTargets = [:]
        let key = store.directory.standardizedFileURL.path
        if let kept = heldNewConversation.removeValue(forKey: key) {
            newConversationCopies = kept
            _ = newConversationCopies.reread()
            _ = newConversationCopies.retry()
        } else {
            newConversationCopies = NewConversationCopies(disk: store)
        }
        newConversationVersion += 1
    }

    private func holdCurrentNewConversationCopies() {
        _ = newConversationCopies.retry()
        if !newConversationCopies.allSaved {
            let key = newConversationCopies.folder.standardizedFileURL.path
            heldNewConversation[key] = newConversationCopies
        }
    }

    private func retryHeldNewConversationCopies() {
        for (key, var copies) in heldNewConversation {
            _ = copies.reread()
            heldNewConversation[key] = copies.retry() ? nil : copies
        }
        _ = newConversationCopies.reread()
        let receipts = HandoffReceipts.load(in: disk)
        let pendingHandoffs = newConversationCopies.screen.pendingCreations.filter {
            $0.firstMessageEnqueued && $0.createdConversationId != nil
        }
        for pending in pendingHandoffs {
            guard let cid = pending.createdConversationId, let store = stores[cid] else { continue }
            if receipts.adoptedRequestIds.contains(pending.requestId) {
                _ = finishNewConversationCreation(requestId: pending.requestId)
                continue
            }
            if store.adoptDraft(
                text: pending.followUp.text,
                pictures: pending.followUp.pictures,
                files: pending.followUp.files
            ) {
                _ = markNewConversationFollowUpAdopted(requestId: pending.requestId)
                _ = finishNewConversationCreation(requestId: pending.requestId)
            }
        }
        _ = newConversationCopies.retry()
    }

    var newConversationSavedDrafts: [NewConversationDraft.SavedDraft] {
        _ = newConversationVersion
        return newConversationCopies.savedDrafts
    }

    private func isCurrentNewConversationFolder(_ originFolder: URL) -> Bool {
        guard case .paired = phase else { return false }
        return originFolder.standardizedFileURL.path == disk.directory.standardizedFileURL.path
    }

    func claimNewConversationEditor(sessionId: String, originFolder: URL) {
        guard isCurrentNewConversationFolder(originFolder) else { return }
        newConversationCopies.claimEditor(sessionId: sessionId)
        newConversationVersion += 1
    }

    func isCreatingNewConversation(for sessionId: String) -> Bool {
        _ = newConversationVersion
        return newConversationCopies.hasActiveCreation(for: sessionId)
    }

    func newConversationEditorContent(for sessionId: String) -> NewConversationDraft.EditorContent {
        _ = newConversationVersion
        return newConversationCopies.editorContent(for: sessionId)
    }

    @discardableResult
    func saveNewConversationEditor(
        sessionId: String,
        originFolder: URL,
        text: String,
        pictures: [OutgoingImage],
        files: [OutgoingFile]
    ) -> Bool {
        guard isCurrentNewConversationFolder(originFolder) else { return true }
        let saved = newConversationCopies.saveEditor(
            sessionId: sessionId,
            text: text,
            pictures: pictures,
            files: files
        )
        newConversationVersion += 1
        return saved
    }

    /// Attaches a newly prepared picture for a New Conversation screen, preserving pairing and session ownership:
    /// - If the pairing changed while preparing, parks the picture in the original pairing folder's isolated drafts.
    /// - If the originating session already created a conversation, routes the picture straight to that conversation.
    /// - Otherwise appends to the session's own creation/draft or parks in an isolated `SavedDraft` without ever
    ///   overwriting a successor New Conversation screen's text or files.
    @discardableResult
    func attachNewConversationPicture(
        _ picture: ComposerPicture,
        fromSession sessionId: String,
        originFolder: URL
    ) -> Bool {
        let originPath = originFolder.standardizedFileURL.path
        let currentPath = disk.directory.standardizedFileURL.path
        if originPath != currentPath {
            if var heldCopies = heldNewConversation[originPath] {
                _ = heldCopies.parkPicture(picture.image, originSessionId: sessionId)
                heldNewConversation[originPath] = heldCopies.allSaved ? nil : heldCopies
            } else {
                var other = NewConversationCopies(disk: DiskStore(directory: originFolder))
                _ = other.parkPicture(picture.image, originSessionId: sessionId)
                if !other.allSaved { heldNewConversation[originPath] = other }
            }
            refreshEarlier()
            return false
        }
        guard case .paired = phase else { return false }
        if let createdCid = newConversationSessionTargets[sessionId] {
            store(for: createdCid).attach(picture)
            return false
        }
        let landedInLiveEditor = newConversationCopies.attachPicture(picture.image, fromSession: sessionId)
        newConversationVersion += 1
        return landedInLiveEditor
    }

    func recordNewConversationSessionTarget(sessionId: String, conversationId: String) {
        newConversationSessionTargets[sessionId] = conversationId
    }

    func detachNewConversationEditor(sessionId: String, originFolder: URL) {
        guard isCurrentNewConversationFolder(originFolder) else { return }
        newConversationCopies.detachEditor(sessionId: sessionId)
        newConversationVersion += 1
    }

    /// Loads `id` into the active New Conversation composer and returns the rotated session token on success.
    /// Any in-flight media prepare started under `fromSession` will therefore route to the parked outgoing draft.
    @discardableResult
    func loadNewConversationSavedDraft(
        id: String,
        fromSession sessionId: String,
        originFolder: URL
    ) -> String? {
        guard isCurrentNewConversationFolder(originFolder) else { return nil }
        let nextSession = newConversationCopies.loadSavedDraft(id: id, fromSession: sessionId)
        if nextSession != nil { newConversationVersion += 1 }
        return nextSession
    }

    @discardableResult
    func discardNewConversationSavedDraft(id: String, originFolder: URL) -> Bool {
        guard isCurrentNewConversationFolder(originFolder) else { return true }
        let ok = newConversationCopies.discardSavedDraft(id: id)
        if ok { newConversationVersion += 1 }
        return ok
    }

    func beginNewConversationCreation(
        editorSessionId: String,
        originFolder: URL,
        preferredCats: [String],
        expectTo: [String]?
    ) -> NewConversationDraft.PendingCreation? {
        guard isCurrentNewConversationFolder(originFolder) else { return nil }
        let pending = newConversationCopies.beginCreation(
            editorSessionId: editorSessionId,
            preferredCats: preferredCats,
            expectTo: expectTo
        )
        newConversationVersion += 1
        return pending
    }

    @discardableResult
    func markNewConversationFirstMessageEnqueued(
        requestId: String,
        conversationId: String
    ) -> NewConversationDraft.PendingCreation? {
        let updated = newConversationCopies.markFirstMessageEnqueued(
            requestId: requestId,
            conversationId: conversationId
        )
        newConversationVersion += 1
        return updated
    }

    @discardableResult
    func markNewConversationFollowUpAdopted(requestId: String) -> Bool {
        newConversationCopies.markFollowUpAdopted(requestId: requestId)
    }

    @discardableResult
    func finishNewConversationCreation(requestId: String) -> Bool {
        let saved = newConversationCopies.finishCreation(requestId: requestId)
        newConversationVersion += 1
        return saved
    }

    @discardableResult
    func restoreFailedNewConversationCreation(requestId: String, reason: String? = nil) -> Bool {
        let saved = newConversationCopies.restoreFailedCreation(requestId: requestId, reason: reason)
        newConversationVersion += 1
        return saved
    }

    // MARK: Lifecycle

    /// Called when the app becomes active and after pairing. Safe to call repeatedly.
    func start() {
        isActive = true
        endBackgroundFocusTask()
        // Conversations let go before all they held was on disk: written now if the phone can (into another
        // pairing's folder, too: 「全部」 lists what is there now).
        held.retry()
        retryHeldNewConversationCopies()
        refreshEarlier()
        guard client != nil else { return }
        watchLink.offer()
        updateFocus()
        Task { await refreshHome() }
        Task { await refreshCats() }
        Task { await todo.refresh(client: client, fresh: false) }
        if eventTask == nil { startEvents() }
    }

    func enterBackground() {
        isActive = false
        for store in stores.values { store.leftEnd() }
        eventTask?.cancel()
        eventTask = nil
        connection = .connecting
        updateFocus(inBackground: true)
    }

    func retryNow() {
        if let waker {
            waker.fire()
        } else if eventTask == nil {
            startEvents()
        }
    }

    func refreshHome() async {
        guard let client else { return }
        for attempt in 0..<8 {
            do {
                let (fresh, _) = try await client.home()
                guard isCurrent(client) else { return }
                setHome(fresh)
                homeError = nil
                return
            } catch _ where !isCurrent(client) {
                return
            } catch GatewayError.http(503, "warming_up", _) where attempt < 7 {
                // The gateway is still reading history after a start.
                if home == nil { homeError = "家里的 Mac 刚启动，正在准备…" }
                try? await Task.sleep(for: .seconds(2))
            } catch {
                handle(error)
                if home == nil { homeError = Self.describe(error) }
                return
            }
        }
    }

    /// A home from the gateway (a read or an event). One built before the one in hand is not used.
    private func setHome(_ fresh: HomeResponse) {
        guard ledger.receive(fresh) else { return }
        serverSkewMs = fresh.serverTime - Date().epochMs
        show()
        saveSettled()
    }

    /// Fetches routable cats in the desktop's catalog order for the `@` mention picker.
    func refreshCats() async {
        guard let client else { return }
        do {
            let list = try await client.cats()
            guard isCurrent(client) else { return }
            mentionCats = list
        } catch _ where !isCurrent(client) {
            return
        } catch {
            // Non-fatal: an older gateway without `/v1/cats` keeps mentionCats empty.
        }
    }

    /// The shown home is always computed by the ledger from the newest home and the unsettled actions.
    private func show(animated: Bool = false) {
        if animated {
            withAnimation(.easeOut(duration: 0.2)) { home = ledger.shown }
        } else {
            home = ledger.shown
        }
        updateFocus()
    }

    /// The cache keeps the newest home with the actions that went through (PROTOCOL.md).
    private func saveSettled() {
        if let settled = ledger.settled, let data = try? JSONEncoder().encode(settled) { disk.write(data, key: "home.json") }
    }

    // MARK: Pin to home and Not now

    /// 「固定到首页」 / 「取消固定」 (the 「首页」 label). The star flips at once and flips back if the
    /// gateway refuses; the next `GET /v1/home` or `home` event is the truth. Returns whether it agreed.
    @discardableResult
    func setHomePinned(_ id: String, _ pinned: Bool) async -> Bool {
        guard let client else { return false }
        let action = ledger.beginPin(id, pinned)
        show(animated: true)
        // One write at a time per conversation, in the order asked: the last one asked is the last
        // one the Mac writes.
        let previous = pinWrites[id]
        let write = Task { @MainActor [weak self] in
            _ = await previous?.value
            return await self?.writePin(client, id, pinned, action: action) ?? false
        }
        pinWrites[id] = write
        let done = await write.value
        if pinWrites[id] == write { pinWrites[id] = nil }
        return done
    }

    /// `client`: the one in use when he asked. A write still waiting its turn when he unpaired or paired to another
    /// Mac is not sent at all.
    private func writePin(_ client: GatewayClient, _ id: String, _ pinned: Bool, action: Int) async -> Bool {
        guard isCurrent(client) else { return false }
        let answer: SetHomeResponse
        do {
            answer = try await client.setHome(id, onHome: pinned)
        } catch _ where !isCurrent(client) {
            return false
        } catch {
            handle(error)
            ledger.pinFailed(id, action: action)
            show(animated: true)
            saveSettled()
            toast = (pinned ? String(localized: "没能置顶：") : String(localized: "没能取消置顶：")) + Self.describe(error)
            return false
        }
        guard isCurrent(client) else { return false }
        ledger.pinSucceeded(id, action: action, run: answer.run, version: answer.version)
        show()
        saveSettled()
        stores[id]?.conversation?.homePinned = pinned
        toast = todo.t("homeConstellationCopy.peek.pinUpdatedToast", args: [.bool(pinned)])
        return true
    }

    /// Tags `conversation` with 「总」 (removing 「总」 from any other conversation) so the bottom 「总」 tab opens it.
    @discardableResult
    func setGeneral(_ conversation: Conversation) async -> Bool {
        guard let client else { return false }
        let id = conversation.id
        let action = ledger.beginGeneral(id, conversation: conversation)
        show(animated: true)
        let previous = generalWrite
        let write = Task { @MainActor [weak self] in
            _ = await previous?.value
            return await self?.writeGeneral(client, id, action: action) ?? false
        }
        generalWrite = write
        let done = await write.value
        if generalWrite == write { generalWrite = nil }
        return done
    }

    private func writeGeneral(_ client: GatewayClient, _ id: String, action: Int) async -> Bool {
        guard isCurrent(client) else { return false }
        let answer: SetGeneralResponse
        do {
            answer = try await client.setGeneral(id)
        } catch _ where !isCurrent(client) {
            return false
        } catch {
            handle(error)
            ledger.generalFailed(action: action)
            show(animated: true)
            saveSettled()
            toast = String(localized: "没能设为「总」：") + Self.describe(error)
            return false
        }
        guard isCurrent(client) else { return false }
        ledger.generalSucceeded(action: action, run: answer.run, version: answer.version)
        show()
        saveSettled()
        for (storeId, store) in stores {
            store.conversation?.isGeneral = (storeId == id)
        }
        toast = String(localized: "已设为「总」")
        return true
    }

    /// 不用我做 / 要我做: his correction of the status cat's reading of one @. The item moves at once (to
    /// 「猫说不用你做的」 or back to waiting) and moves back if the gateway refuses; the next home is the
    /// truth. One write at a time per item, in the order asked. Returns whether it went through.
    @discardableResult
    func correct(_ item: WaitingItem, needsOwner: Bool) async -> Bool {
        guard let client, item.correctable else { return false }
        let id = item.id
        let action = ledger.beginVerdict(id, needsOwner: needsOwner)
        show(animated: true)
        let previous = verdictWrites[id]
        let write = Task { @MainActor [weak self] in
            _ = await previous?.value
            return await self?.writeVerdict(client, id, needsOwner: needsOwner, action: action) ?? false
        }
        verdictWrites[id] = write
        let done = await write.value
        if verdictWrites[id] == write { verdictWrites[id] = nil }
        return done
    }

    /// `client` as for `writePin`.
    private func writeVerdict(_ client: GatewayClient, _ id: String, needsOwner: Bool, action: Int) async -> Bool {
        guard isCurrent(client) else { return false }
        let answer: VerdictResponse
        do {
            answer = try await client.correctAsk(id, needsOwner: needsOwner)
        } catch _ where !isCurrent(client) {
            return false
        } catch {
            handle(error)
            ledger.verdictFailed(id, action: action)
            show(animated: true)
            saveSettled()
            toast = String(localized: "暂时没能改，请稍后再试：") + Self.describe(error)
            return false
        }
        guard isCurrent(client) else { return false }
        ledger.verdictSucceeded(id, action: action, run: answer.run, version: answer.version)
        show()
        saveSettled()
        if !needsOwner {
            toast = todo.t("homeConstellationCopy.peek.notNeededToast")
        } else {
            // Back where its age puts it: a week on, the week-old list.
            toast = todo.t(home?.stale.contains { $0.id == id } == true ? "mailboxV2Copy.staleGroupTitle" : "homeConstellationCopy.buckets.waiting")
        }
        return true
    }

    /// Not now: the waiting items leave home at once and the host hides them for three days (the
    /// desktop too). Long lists (「全部先不看」) and failures go as `putAway` says.
    func snooze(_ items: [WaitingItem]) async {
        let done = await putAway(items, failure: String(localized: "没能推迟：")) { client, ids in
            let answer = try await client.snooze(ids)
            return (answer.run, answer.version, [])
        }
        guard done else { return }
        let cats = Set(items.compactMap { $0.cat?.name })
        toast = todo.t("homeConstellationCopy.peek.snoozedToast", args: [.string(cats.count == 1 ? (cats.first ?? "") : "")])
    }

    /// 忽略: the stale items leave home at once and the host closes them, waking no cat. Long lists
    /// (「全部忽略」) and failures go as for Not now. True when all of them went through.
    @discardableResult
    func dismissStale(_ items: [WaitingItem], reason: String? = nil) async -> Bool {
        let done = await putAway(items, failure: String(localized: "没能忽略：")) { client, ids in
            let answer = try await client.dismissStale(ids, reason: reason)
            return (answer.run, answer.version, answer.dismissed)
        }
        guard done else { return false }
        toast = todo.t("mailboxV2Copy.actionDone.ignore")
        return true
    }

    /// Takes items off home at once and writes that in requests of at most `snoozeBatch`, one after
    /// another. When one fails or the Mac cannot be reached, it and the ones after it come back at once
    /// as the Mac's newest home lists them (the ones before stay away); then home is fetched again for
    /// the truth. `HomeLedger` keeps them hidden from reads that cross. `send` also names what else the
    /// host took away with a request (`also`), which leaves at once too. True when every request went through.
    private func putAway(_ items: [WaitingItem], failure: String,
                         send: (GatewayClient, [String]) async throws -> (run: Int64, version: Int64, also: [String])) async -> Bool {
        guard let client, home != nil, !items.isEmpty else { return false }
        ledger.begin(items.map(\.id))
        show(animated: true)
        let batches = stride(from: 0, to: items.count, by: Self.snoozeBatch).map { Array(items[$0..<min($0 + Self.snoozeBatch, items.count)]) }
        for (index, batch) in batches.enumerated() {
            guard isCurrent(client) else { return false }
            do {
                let answer = try await send(client, batch.map(\.id))
                guard isCurrent(client) else { return false }
                ledger.succeeded(Set(batch.map(\.id)).union(answer.also), run: answer.run, version: answer.version)
                show(animated: true)
                saveSettled()
            } catch _ where !isCurrent(client) {
                return false
            } catch {
                handle(error)
                let unsent = batches[index...].flatMap { $0 }
                ledger.failed(unsent.map(\.id))
                show(animated: true)
                saveSettled()
                toast = failure + Self.describe(error)
                await refreshHome()
                return false
            }
        }
        return true
    }

    /// 问问: opens the item's conversation at the cat's message with its words quoted in the
    /// composer (and the host draft). Nothing is sent: the cat wakes when the owner sends.
    /// The composer then says above itself whom the text goes to (`ConversationStore.routing`).
    func ask(about item: WaitingItem) {
        open(conversationId: item.conversationId, title: item.conversationName, focusMessageId: item.messageId)
        store(for: item.conversationId).quote(item)
    }

    /// Ids per Not now or 忽略 request: the host's per-call limit (protocol v1).
    static let snoozeBatch = 200

    // MARK: Conversations

    /// Conversations let go before all they held was on disk (`HeldCopies`): kept, written once the phone can, and
    /// handed back when the conversation opens again in the same pairing folder.
    @ObservationIgnored private var held = HeldCopies<PendingMessage>()

    /// Unpaired or paired to another Mac: the open conversations are let go, and what they still have on its way
    /// (a send, a picked picture, a draft save) can no longer reach the gateway, the disk or this app. What they hold
    /// is saved first; what the phone cannot write yet is kept (`held`). Pin and correction writes still waiting
    /// their turn are not sent (they name the client they were asked with).
    private func dropStores() {
        for store in stores.values {
            if let copies = store.letGo() { held.letGo(copies) }
        }
        holdCurrentNewConversationCopies()
        stores = [:]
        pinWrites = [:]
        verdictWrites = [:]
        generalWrite = nil
    }

    /// A picture he picked in a conversation let go while it was being prepared (he unpaired or paired again, or the
    /// Mac stopped knowing the phone). It stays with that conversation in that pairing's folder, never another's: open
    /// now in the same folder, it joins the composer; otherwise it is written there (kept by the app until the phone
    /// can), and the conversation shows it when it opens in that folder again.
    func pictureReadyAfterLetGo(_ picture: ComposerPicture, folder: URL, conversationId: String) {
        if disk.directory.standardizedFileURL.path == folder.standardizedFileURL.path, let open = stores[conversationId] {
            open.attach(picture)
            return
        }
        var copies = held.take(folder: folder, conversationId: conversationId)
            ?? UnsentCopies<PendingMessage>(disk: DiskStore(directory: folder), conversationId: conversationId)
        _ = copies.savePictures(copies.screenPictures + [picture.image])
        held.letGo(copies)
        refreshEarlier() // another pairing's folder may hold it now: 「全部」 lists it at once
    }

    func store(for id: String) -> ConversationStore {
        if let existing = stores[id] { return existing }
        let store = ConversationStore(id: id, app: self, kept: held.take(folder: disk.directory, conversationId: id))
        stores[id] = store
        return store
    }

    /// Seeds a store with what home already knows, so the header is right before the fetch returns.
    func seed(_ conversation: Conversation) {
        let store = store(for: conversation.id)
        if store.conversation == nil { store.conversation = conversation }
    }

    func openNewConversation() {
        drawerOpen = false
        if path.last == .newConversation { return }
        path.append(.newConversation)
    }

    func openTask(id: String, title: String? = nil) {
        drawerOpen = false
        path.append(.task(id: id, title: title))
    }

    func openWork(_ summary: WorkSummary) {
        drawerOpen = false
        workChatConversationId = nil
        presentedWork = PresentedWork(
            contentRef: summary.contentRef,
            ownerRevision: summary.ownerRevision,
            title: summary.title,
            kind: summary.kind,
            mime: summary.mime,
            coverSrc: summary.coverSrc,
            threadId: summary.threadId.isEmpty ? nil : summary.threadId,
            threadTitle: summary.threadTitle.isEmpty ? nil : summary.threadTitle,
            cat: summary.cat
        )
    }

    func openWork(block: MessageBlock.Work, threadId: String?, threadTitle: String?, cat: CatRef?) {
        drawerOpen = false
        workChatConversationId = nil
        presentedWork = PresentedWork(
            contentRef: block.contentRef,
            ownerRevision: block.ownerRevision,
            title: block.title,
            kind: block.mediaKind,
            mime: block.mime,
            coverSrc: block.coverSrc,
            threadId: threadId,
            threadTitle: threadTitle,
            cat: cat
        )
    }

    /// Renames a conversation via `PATCH /v1/conversations/:id` and updates local state immediately.
    @discardableResult
    func renameConversation(_ conversationId: String, title: String) async -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let client else { return false }
        do {
            let updated = try await client.renameConversation(conversationId, title: trimmed)
            guard isCurrent(client) else { return false }
            if let existing = stores[conversationId] {
                if var conv = existing.conversation {
                    conv.title = updated.title
                    existing.conversation = conv
                } else {
                    existing.conversation = updated
                }
            }
            Task { await refreshHome() }
            toast = String(localized: "已改名")
            return true
        } catch _ where !isCurrent(client) {
            return false
        } catch {
            handle(error)
            toast = String(localized: "没能改名：") + Self.describe(error)
            return false
        }
    }

    func open(_ conversation: Conversation, focusMessageId: String? = nil) {
        drawerOpen = false
        seed(conversation)
        path.append(.conversation(id: conversation.id, focusMessageId: focusMessageId))
    }

    /// An in-app link from a message or a card: push that conversation (scrolled to the
    /// message) or that group; the back button returns to where the owner was.
    func open(_ link: InAppLink) {
        switch link {
        case .conversation(let id, let messageId):
            if let known = knownConversation(id) { seed(known) }
            path.append(.conversation(id: id, focusMessageId: messageId))
        case .group(let id):
            path.append(.group(id: id, name: knownGroupName(id) ?? "这件事"))
        }
    }

    /// What home already knows about a conversation (for the header before the fetch returns).
    func knownConversation(_ id: String) -> Conversation? {
        guard let home else { return nil }
        if let star = home.stars.first(where: { $0.id == id }) { return star.conversation }
        for slot in home.talking {
            switch slot {
            case .conversation(let c) where c.id == id: return c
            case .group(let g) where g.latest.id == id: return g.latest
            default: continue
            }
        }
        if let item = home.working.first(where: { $0.id == id }) {
            return Conversation(id: item.id, title: item.title, cat: item.cat,
                                status: ConversationStatus(kind: .working, text: "在干活", key: "working"), parentId: item.parentId)
        }
        if let item = home.waiting.first(where: { $0.conversationId == id }) {
            return Conversation(id: id, title: item.conversationName, cat: item.cat, status: ConversationStatus(kind: .idle, text: ""))
        }
        return nil
    }

    /// Opens a conversation home knows by id (a star, a waiting item, a moon), scrolled to a message if given.
    func open(conversationId id: String, title: String, focusMessageId: String? = nil) {
        if let known = knownConversation(id) {
            seed(known)
        } else {
            seed(Conversation(id: id, title: title, cat: nil, status: ConversationStatus(kind: .idle, text: "")))
        }
        path.append(.conversation(id: id, focusMessageId: focusMessageId))
    }

    private func knownGroupName(_ id: String) -> String? {
        home?.talking.lazy.compactMap { slot -> String? in
            if case .group(let g) = slot, g.id == id { return g.name }
            return nil
        }.first
    }

    /// Whether `conversationId` is the screen on top with the app active and no drawer, sheet or dialog over it.
    func isForegroundVisible(_ conversationId: String) -> Bool {
        guard isActive && !dialogShown && !drawerOpen else { return false }
        if let workChatConversationId {
            return workChatConversationId == conversationId
        }
        return !sheetShown && frontConversationId == conversationId
    }

    private func updateSheetFlag() {
        let next = showMore || showSettings || showStale || showQuiet || showTodo || presentedWork != nil
        guard next != sheetShown else { return }
        sheetShown = next
        if next {
            for store in stores.values { store.leftEnd() }
        }
        updateFocus()
    }

    func didOpen(_ id: String) {
        if let previous = openScreens.last, previous != id {
            stores[previous]?.leftEnd()
        }
        openScreens.append(id)
        updateFocus()
    }

    func didClose(_ id: String) {
        if let index = openScreens.lastIndex(of: id) { openScreens.remove(at: index) }
        if openScreens.last != id { stores[id]?.leftEnd() }
        updateFocus()
    }

    private var embeddedGeneralId: String? {
        guard selectedTab == .general, path.isEmpty, !drawerOpen, !sheetShown, !dialogShown else { return nil }
        return home?.generalConversationId
    }

    private func updateFocus(inBackground: Bool = false) {
        let top: String?
        if let workChatConversationId {
            top = workChatConversationId
        } else if presentedWork != nil {
            top = nil
        } else {
            top = openScreens.last ?? embeddedGeneralId
        }
        if frontConversationId != top {
            if let prev = frontConversationId, prev != top {
                stores[prev]?.leftEnd()
            }
            frontConversationId = top
        }
        let next = isActive ? top : nil
        focusedConversationId = next
        guard client != nil else { return }
        if focusSync.set(next), inBackground {
            beginBackgroundFocusTask()
        }
    }

    private func beginBackgroundFocusTask() {
        endBackgroundFocusTask()
        backgroundFocusTask = UIApplication.shared.beginBackgroundTask(withName: "ClearFocus") { [weak self] in
            Task { @MainActor in self?.endBackgroundFocusTask() }
        }
    }

    private func endBackgroundFocusTask() {
        guard backgroundFocusTask != .invalid else { return }
        let id = backgroundFocusTask
        backgroundFocusTask = .invalid
        UIApplication.shared.endBackgroundTask(id)
    }

    /// The home composer sends to `composeTarget` (the lead conversation the owner spoke in
    /// last), then shows that conversation with the message on its way.
    /// Returns false when the phone could not keep the message (it was not sent; the home composer keeps the words).
    @discardableResult
    func sendFromHome(_ text: String) -> Bool {
        guard let target = home?.composeTarget else { return false }
        if let known = knownConversation(target.conversationId) { seed(known) }
        let conversation = store(for: target.conversationId)
        guard conversation.send(text) else {
            conversation.toast = nil
            toast = String(localized: "手机存储写不进去，这条没发：原话还在输入框里。空出一些空间后再发")
            return false
        }
        path.append(.conversation(id: target.conversationId, focusMessageId: nil))
        return true
    }

    // MARK: Events

    private func startEvents() {
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            await self?.runEventLoop()
        }
    }

    private func runEventLoop() async {
        var backoff: Double = 1
        while !Task.isCancelled {
            guard let client else { return }
            var failed = false
            do {
                for try await item in client.events(lastEventId: lastEventId) {
                    switch item {
                    case .opened:
                        let wasOffline = connection.isOffline
                        connection = .online
                        backoff = 1
                        focusSync.resend()
                        if wasOffline { Task { await refreshAfterReconnect() } }
                    case .event(let event):
                        if let id = event.id { lastEventId = id }
                        apply(event)
                    case .comment:
                        break
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                if let gateway = error as? GatewayError, gateway.isDeviceRevoked {
                    handle(error)
                    return
                }
                failed = true
            }
            if Task.isCancelled { return }
            let delay = failed ? backoff * Double.random(in: 0.85...1.15) : 0.5
            if failed {
                connection = .offline(retryAt: Date().addingTimeInterval(delay))
                backoff = min(backoff * 2, 30)
            } else {
                connection = .connecting
            }
            await sleepOrWake(seconds: delay)
        }
    }

    /// Sleeps for the backoff; returns early when the owner taps 重试 or the event loop is
    /// cancelled (leaving the foreground), which also cancels the timer.
    private func sleepOrWake(seconds: Double) async {
        let waker = Waker()
        self.waker = waker
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                waker.wait(continuation)
                waker.timer = Task { @MainActor in
                    do {
                        try await Task.sleep(for: .seconds(seconds))
                        waker.fire()
                    } catch {
                        // Cancelled by fire(): already resumed.
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in waker.fire() }
        }
        if self.waker === waker { self.waker = nil }
    }

    private func refreshAfterReconnect() async {
        homeFaceRevision += 1
        await refreshHome()
        await refreshCats()
        await todo.refresh(client: client, fresh: false)
        if let id = focusedConversationId { await stores[id]?.refresh() }
    }

    private func apply(_ event: SSEEvent) {
        guard let typed = try? GatewayEvent(event) else { return }
        switch typed {
        case .home(let fresh):
            setHome(fresh)
        case .status(let s):
            ledger.apply(status: s.status, to: s.conversationId)
            show()
            stores[s.conversationId]?.apply(status: s.status)
        case .delta(let d):
            stores[d.conversationId]?.apply(delta: d)
        case .message(let m):
            stores[m.conversationId]?.apply(message: m)
        case .attention(let ev):
            todo.handleAttentionEvent(ev, client: client)
        case .threadAttentionChanged:
            homeFaceRevision += 1
        case .reset:
            // The gateway lost track (or started again): read everything again. Homes carry the
            // gateway's run, so the ledger needs no telling which ones came later.
            Task { await refreshAfterReconnect() }
        case .unknown:
            break
        }
    }

    /// Resumes one sleep exactly once, whichever comes first: the timer or 重试.
    @MainActor
    private final class Waker {
        private var continuation: CheckedContinuation<Void, Never>?
        private var fired = false
        var timer: Task<Void, Never>?

        /// A fire that came first (cancellation before the wait began) resumes at once.
        func wait(_ continuation: CheckedContinuation<Void, Never>) {
            if fired { continuation.resume() } else { self.continuation = continuation }
        }

        func fire() {
            fired = true
            timer?.cancel()
            timer = nil
            continuation?.resume()
            continuation = nil
        }
    }

    static func describe(_ error: Error) -> String {
        switch error {
        case GatewayError.unreachable: String(localized: "连不上家里的 Mac")
        case GatewayError.certificateMismatch: String(localized: "家里 Mac 的证书对不上，可能不是配对时那台")
        case GatewayError.http(_, "upstream_unavailable", _): String(localized: "Mac 上的 Cat Café 现在没响应")
        case GatewayError.http(_, "warming_up", _): String(localized: "家里的 Mac 刚启动，正在准备…")
        case GatewayError.http(_, "send_unsettled", _): String(localized: "还没确认送到：这次没能发过去，之前那次可能还在路上。过一会儿再点重试")
        case GatewayError.http(_, _, let message?) where !message.isEmpty: message
        case GatewayError.http(let status, let code, nil): String(localized: "出错了（\(status)\(code.map { " \($0)" } ?? "")）")
        case GatewayError.decoding: String(localized: "家里传来的数据这一版看不懂")
        default: String(localized: "出错了")
        }
    }
}
