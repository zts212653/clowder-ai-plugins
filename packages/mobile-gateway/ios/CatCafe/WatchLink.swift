import CatCafeKit
import Foundation
import WatchConnectivity

/// Hands the paired Apple Watch a key of its own. A watch cannot scan the pairing QR, so once this phone
/// is paired and the watch app is installed, the phone asks the gateway for the watch's key
/// (`POST /v1/devices/watch`) and puts it, with the gateway's address and pinned certificate, in the
/// WatchConnectivity application context; the watch then talks to the gateway itself. By itself once per
/// pairing of this phone; after that only when he asks on the phone (重新配对 beside Apple Watch), which
/// shows once the watch asked for a key: a watch key he turned off on the Mac stays off.
final class WatchLink: NSObject, WCSessionDelegate {
    /// This phone's pairing and a client for it; nil while unpaired. Read on the main actor.
    @MainActor var current: () -> (gateway: PairedGateway, client: GatewayClient)? = { nil }
    /// The watch asked for a key and none goes over by itself: he decides on the phone.
    @MainActor var asked: () -> Void = {}
    /// Whether a watch with Cat Café on it is paired with this phone, so the phone shows 重新配对 for it.
    @MainActor var installed: (Bool) -> Void = { _ in }
    /// The phone pairing (its device id) the watch last got a key for.
    private let handedKey = "catcafe.watchKeyHandedFor.v1"
    @MainActor private var minting = false

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    /// After pairing and whenever the app comes to the front: hands a key over when this pairing has not yet.
    @MainActor func offer() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        installed(session.activationState == .activated && session.isPaired && session.isWatchAppInstalled)
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled,
              let (gateway, _) = current(), handsOverBySelf(gateway)
        else { return }
        Task { _ = await mint() }
    }

    /// He asked on the phone: a new key for the watch (the gateway replaces the one it had). False when
    /// the gateway was out of reach or the watch session not ready.
    @MainActor func connect() async -> Bool {
        await mint()
    }

    @MainActor private func handsOverBySelf(_ gateway: PairedGateway) -> Bool {
        WatchKeyRequest.handsOverBySelf(handedFor: UserDefaults.standard.string(forKey: handedKey), phoneDeviceId: gateway.deviceId)
    }

    @MainActor private func mint() async -> Bool {
        guard !minting, let (gateway, client) = current() else { return false }
        minting = true
        defer { minting = false }
        do {
            let key = try await client.pairWatch(deviceName: "Apple Watch")
            try WCSession.default.updateApplicationContext(WatchHandoff(phone: gateway, watchKey: key).context())
            UserDefaults.standard.set(gateway.deviceId, forKey: handedKey)
            return true
        } catch {
            // The gateway was out of reach or the session not ready: the next offer() or tap tries again.
            return false
        }
    }

    private func answer(_ message: [String: Any]) {
        guard WatchKeyRequest.refusedDeviceId(in: message) != nil else { return }
        DispatchQueue.main.async {
            guard let (gateway, _) = self.current() else { return }
            if self.handsOverBySelf(gateway) { self.offer() } else { self.asked() }
        }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        DispatchQueue.main.async { self.offer() }
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    func sessionDidDeactivate(_ session: WCSession) {
        // The owner switched to another watch: start a session with it.
        session.activate()
    }

    func sessionWatchStateDidChange(_ session: WCSession) {
        DispatchQueue.main.async { self.offer() }
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        answer(message)
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        answer(userInfo)
    }
}
