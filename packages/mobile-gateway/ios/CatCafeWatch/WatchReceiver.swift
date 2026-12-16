import CatCafeKit
import Foundation
import WatchConnectivity

/// Receives the key the phone hands over, and asks the phone for one when the watch has none or the
/// gateway refused it. The phone keeps the latest handoff in the application context, so a watch that
/// was off or out of range still gets it the next time the two meet.
final class WatchReceiver: NSObject, WCSessionDelegate, WatchKeyLink {
    /// Called on the main actor with each handoff that arrives.
    var onHandoff: (@MainActor (WatchHandoff) -> Void)?
    /// An ask made before the session was active: the refused device id ("" for none).
    private var pendingAsk: String?

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    func askForKey(refusedDeviceId: String?) {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else {
            pendingAsk = refusedDeviceId ?? ""
            return
        }
        // A newer handoff may already be waiting in the context.
        if let handoff = WatchHandoff(context: session.receivedApplicationContext), handoff.gateway.deviceId != refusedDeviceId {
            deliver(handoff)
            return
        }
        let message = WatchKeyRequest.message(refusedDeviceId: refusedDeviceId)
        if session.isReachable {
            session.sendMessage(message, replyHandler: nil) { _ in session.transferUserInfo(message) }
        } else {
            session.transferUserInfo(message)
        }
    }

    private func deliver(_ handoff: WatchHandoff) {
        Task { @MainActor [onHandoff] in onHandoff?(handoff) }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        DispatchQueue.main.async { [self] in
            if let handoff = WatchHandoff(context: session.receivedApplicationContext) { deliver(handoff) }
            if let ask = pendingAsk {
                pendingAsk = nil
                askForKey(refusedDeviceId: ask.isEmpty ? nil : ask)
            }
        }
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        guard let handoff = WatchHandoff(context: applicationContext) else { return }
        deliver(handoff)
    }
}
