import CatCafeKit
import Foundation
import WatchConnectivity

/// Hands the paired Apple Watch a key of its own. A watch cannot scan the pairing QR, so once this phone
/// is paired and the watch app is installed, the phone asks the gateway for the watch's key
/// (`POST /v1/devices/watch`) and puts it, with the gateway's address and pinned certificate, in the
/// WatchConnectivity application context; the watch then talks to the gateway itself. Once per pairing
/// of this phone, and again whenever the watch asks (it has none, or the gateway refused it).
final class WatchLink: NSObject, WCSessionDelegate {
    /// This phone's pairing and a client for it; nil while unpaired. Read on the main actor.
    @MainActor var current: () -> (gateway: PairedGateway, client: GatewayClient)? = { nil }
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
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled,
              let (gateway, _) = current(),
              UserDefaults.standard.string(forKey: handedKey) != gateway.deviceId
        else { return }
        mint()
    }

    @MainActor private func mint() {
        guard !minting, let (gateway, client) = current() else { return }
        minting = true
        Task { @MainActor in
            defer { minting = false }
            do {
                let key = try await client.pairWatch(deviceName: "Apple Watch")
                try WCSession.default.updateApplicationContext(WatchHandoff(phone: gateway, watchKey: key).context())
                UserDefaults.standard.set(gateway.deviceId, forKey: handedKey)
            } catch {
                // The gateway was out of reach or the session not ready: the next offer() or ask tries again.
            }
        }
    }

    private func answer(_ message: [String: Any]) {
        guard WatchKeyRequest.refusedDeviceId(in: message) != nil else { return }
        DispatchQueue.main.async { self.mint() }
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
