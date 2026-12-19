import Foundation

/// Platform-specific copy registry for capabilities that exist only on mobile/watch
/// (pairing, Watch handoff, camera/picker, offline unsent copies, haptics, and version-gated card fallback).
/// Shared product surfaces MUST use desktop `*.shell-copy.ts` keys via `ShellCopyStore`, not this table.
public enum MobileCopyPlatform: String, Codable, Sendable {
    case ios
    case watchos
    case mobile = "ios+watchos"
}

public struct MobileCopyEntry: Sendable, Hashable {
    public let key: String
    public let platform: MobileCopyPlatform
    public let scene: String
    public let reason: String
    public let zh: String
    public let en: String

    public init(
        key: String,
        platform: MobileCopyPlatform,
        scene: String,
        reason: String,
        zh: String,
        en: String
    ) {
        self.key = key
        self.platform = platform
        self.scene = scene
        self.reason = reason
        self.zh = zh
        self.en = en
    }

    public func text(for language: ShellLanguage) -> String {
        language == .en ? en : zh
    }
}

public enum MobileOnlyCopy {
    public static let allEntries: [MobileCopyEntry] = [
        MobileCopyEntry(
            key: "mobile.home.snoozeWaitingPreview",
            platform: .ios,
            scene: "One-tap action for all items in the compact Home waiting preview",
            reason: "The narrow Home preview has a bulk shortcut for the same three-day Not now action.",
            zh: "全部先不看",
            en: "Not now for all"
        ),
        MobileCopyEntry(
            key: "mobile.todo.unsupportedCardNotice",
            platform: .ios,
            scene: "Read-only fallback approval card when producerId is not implemented on iOS or host cardContractVersion mismatches",
            reason: "Mobile ships native approval cards incrementally per approval-cards-architecture.md; desktop has every card built in.",
            zh: "这一类暂时到电脑上处理",
            en: "Handle this one on desktop for now"
        ),
        MobileCopyEntry(
            key: "mobile.todo.olderHostCopyFallback",
            platform: .ios,
            scene: "Diagnostic note when host does not yet serve /api/ui/shell-copy or cardContractVersion",
            reason: "Mobile app can connect to an older Mac host before restart and falls back cleanly to bundled copy & read-only cards.",
            zh: "家里的电脑还没更新到新版合同，审批卡先以只读展示。",
            en: "Your Mac host hasn't updated to the newer card contract yet; approval cards are read-only for now."
        ),
        MobileCopyEntry(
            key: "mobile.todo.loading",
            platform: .ios,
            scene: "Initial mobile To-do sheet loading state over remote/LAN gateway",
            reason: "Mobile connects remotely through gateway with higher latency than localhost desktop.",
            zh: "正在加载待办…",
            en: "Loading To-do…"
        ),
        MobileCopyEntry(
            key: "mobile.todo.openOnMacHint",
            platform: .ios,
            scene: "Read-only fallback subtitle for non-Batch-1 approval kinds on phone",
            reason: "Guides owner to desktop when an unsupported approval producer requires desktop-only controls.",
            zh: "原文已完整展示，请在电脑上决定。",
            en: "Full original details are shown above; please decide on desktop."
        ),
        MobileCopyEntry(
            key: "mobile.todo.languageSetting",
            platform: .ios,
            scene: "Mobile To-do / Settings language switch for zh/en parity verification",
            reason: "Allows mobile user to switch between Chinese and English UI matching desktop shell language.",
            zh: "界面语言",
            en: "Interface language"
        ),
        MobileCopyEntry(
            key: "mobile.pairing.scanOrPaste",
            platform: .ios,
            scene: "Initial phone pairing with Mac gateway via QR code or pairing link (C01)",
            reason: "Phone must acquire host address and device credential; desktop does not scan its own QR code.",
            zh: "扫码或粘贴配对链接连上家里的 Mac",
            en: "Scan QR or paste pairing link to connect to your Mac"
        ),
        MobileCopyEntry(
            key: "mobile.watch.handoffPairing",
            platform: .mobile,
            scene: "iPhone passing device credentials to Apple Watch via WatchConnectivity (C02)",
            reason: "Apple Watch cannot scan QR codes; pairing handoff is watchOS/iOS-only.",
            zh: "把配对传给手表",
            en: "Pair Apple Watch from iPhone"
        ),
        MobileCopyEntry(
            key: "mobile.offline.localDraft", platform: .ios,
            scene: "Offline composer with a draft saved on this phone",
            reason: "The paired phone can keep a local draft while its connection to the Mac is down.",
            zh: "草稿已保存在本机，连上即可发送", en: "Draft saved on this phone. Reconnect to send."
        ),
        MobileCopyEntry(
            key: "mobile.offline.connectToSend", platform: .ios,
            scene: "Offline phone composer without a draft",
            reason: "The phone must reconnect to the paired gateway before sending.",
            zh: "连上家里才能发送", en: "Reconnect to your Mac to send."
        ),
        MobileCopyEntry(
            key: "mobile.outbox.recipientsChanged", platform: .ios,
            scene: "The gateway refused the phone's expected recipients after a routing change",
            reason: "The gateway checks the preview again before forwarding the phone's outbox entry.",
            zh: "收件的猫变了。原话放回输入框了，看一眼上面写的发给谁再发",
            en: "Recipients changed. Your text is back in the composer. Check the recipients before sending again."
        ),
        MobileCopyEntry(
            key: "mobile.outbox.targetUnavailable", platform: .ios,
            scene: "The paired gateway refused an unavailable recipient and the outbox restored the draft",
            reason: "The phone restores the outgoing message to its local composer.",
            zh: "要发给的猫现在叫不到。原话放回输入框了，改一下 @ 再发",
            en: "A recipient is unavailable. Your text is back in the composer. Edit the @mention and try again."
        ),
        MobileCopyEntry(
            key: "mobile.outbox.canceled", platform: .ios,
            scene: "Recovery of a queued phone message canceled on another device",
            reason: "The phone restores a canceled outbox entry to the local composer.",
            zh: "这条在别处取消了，猫没收到。原话放回输入框了",
            en: "Canceled on another device before delivery. Your text is back in the composer."
        ),
        MobileCopyEntry(
            key: "mobile.offline.unsentCopies",
            platform: .mobile,
            scene: "Local unsent message outbox recovery after background suspension or Mac re-pairing (C04)",
            reason: "iOS/watchOS suspends background tasks and switches networks; local outbox preserves unsent words separately from host Drafts.",
            zh: "本机未发出的消息",
            en: "Unsent messages on this device"
        ),
        MobileCopyEntry(
            key: "mobile.media.cameraPermission",
            platform: .ios,
            scene: "iOS camera and photo library permission prompt explanation (C03/C05)",
            reason: "Platform permission dialogs exist only on iOS.",
            zh: "需要相机或照片权限才能直接拍照发图",
            en: "Camera or Photos access is needed to snap and send images"
        ),
    ]

    public static let entriesByKey: [String: MobileCopyEntry] = Dictionary(
        uniqueKeysWithValues: allEntries.map { ($0.key, $0) }
    )

    public static func text(_ key: String, language: ShellLanguage) -> String {
        entriesByKey[key]?.text(for: language) ?? key
    }

    public static func hasKey(_ key: String) -> Bool {
        entriesByKey[key] != nil
    }
}
