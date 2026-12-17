import CatCafeKit
import Foundation
import WatchKit

/// The watch's state lives in CatCafeKit (`WatchSession`, where its tests are); here it is wired to the
/// watch: the Keychain, WatchConnectivity for the key the phone hands over, and taps on the wrist.
typealias WatchModel = WatchSession

extension WatchSession {
    static func live() -> WatchSession {
        WatchSession(keys: PairingStore(), keyLink: WatchReceiver()) { gateway, key in
            GatewayClient(endpoint: gateway.endpoint, deviceKey: key)
        } haptic: { haptic in
            WKInterfaceDevice.current().play(haptic.wristTap)
        }
    }

    #if DEBUG
    /// Simulator only: pair straight from a `catcafe://pair` link (the mock gateway takes any code), as
    /// the phone would hand over. A real watch never scans or pairs by itself.
    func debugPair(link raw: String) async {
        guard link == .unpaired, let pairing = try? PairingLink(parsing: raw) else { return }
        guard let answer = try? await GatewayClient(endpoint: pairing.endpoint, deviceKey: nil)
            .pair(code: pairing.code, deviceName: "Watch Simulator", platform: "watchos")
        else { return }
        take(WatchHandoff(gateway: PairedGateway(endpoint: pairing.endpoint, deviceId: answer.deviceId, ownerName: answer.ownerName,
                                                 pairedAt: Date().epochMs), deviceKey: answer.deviceKey))
    }
    #endif
}

private extension WatchHaptic {
    var wristTap: WKHapticType {
        switch self {
        case .notification: .notification
        case .success: .success
        case .failure: .failure
        }
    }
}
