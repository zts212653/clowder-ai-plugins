import XCTest
@testable import CatCafeKit

@MainActor
final class FocusSyncTests: XCTestCase {
    private actor Gate {
        private var opened = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func wait() async {
            if opened { return }
            await withCheckedContinuation { waiters.append($0) }
        }

        func open() {
            opened = true
            let list = waiters
            waiters.removeAll()
            for waiter in list { waiter.resume() }
        }
    }

    private func until(_ label: String, timeout: Double = 2.0, _ check: @MainActor () -> Bool) async {
        let deadline = Date().addingTimeInterval(timeout)
        while !check() && Date() < deadline {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertTrue(check(), "timed out waiting for: \(label)")
    }

    func testDelayedBackgroundClearFailing503StillSendsForegroundFocusAfterReconnect() async {
        let bgGate = Gate()
        var sent: [String?] = []
        var errors = 0
        let sync = FocusSync(
            send: { target in
                sent.append(target)
                if sent.count == 2 {
                    // Delayed background clear (nil) that fails with 503 after returning to foreground.
                    await bgGate.wait()
                    throw GatewayError.http(status: 503, code: "upstream_unavailable", message: "busy")
                }
            },
            onError: { _ in errors += 1 }
        )
        sync.pauses = [30] // long pause: only immediate continuation on superseded failure makes this pass

        sync.set("thread_demo_main")
        await until("initial focus sent") { sent == ["thread_demo_main"] }

        // Enter background: clear focus request starts and is held.
        sync.set(nil)
        await until("background clear in flight") { sent == ["thread_demo_main", nil] }

        // Return to foreground and SSE reconnects before the delayed 503 returns.
        sync.set("thread_demo_main")
        sync.resend()

        await bgGate.open()
        await until("foreground focus sent right after delayed 503") {
            sent == ["thread_demo_main", nil, "thread_demo_main"]
        }
        XCTAssertEqual(errors, 0, "superseded stale failure must not fire onError")
    }

    func testDelayedSuccessAfterReturningToPreviousTargetResendsPreviousTargetWithoutResend() async {
        let bGate = Gate()
        var sent: [String?] = []
        let sync = FocusSync(
            send: { target in
                sent.append(target)
                if target == "thread_demo_b" {
                    await bGate.wait()
                }
            }
        )

        // Confirm A first (`told = .known("thread_demo_a")`).
        sync.set("thread_demo_a")
        await until("A confirmed") { sent == ["thread_demo_a"] && !sync.isSending }

        // Open B (held in flight), then quickly return to A without any SSE reconnect/resend.
        sync.set("thread_demo_b")
        await until("B in flight") { sent == ["thread_demo_a", "thread_demo_b"] }
        sync.set("thread_demo_a")

        // B now succeeds with 200: gateway holds B, so FocusSync must send A again.
        await bGate.open()
        await until("A resent after delayed B succeeded") {
            sent == ["thread_demo_a", "thread_demo_b", "thread_demo_a"] && !sync.isSending
        }
    }

    func testDelayedOpenConversationSuccessAfterQuickBackToHomeStillClearsFocusToNil() async {
        let openGate = Gate()
        var sent: [String?] = []
        let sync = FocusSync(
            send: { target in
                sent.append(target)
                if target == "thread_demo_main" {
                    await openGate.wait()
                }
            }
        )

        // Home confirmed null focus first (`told = .known(nil)`).
        sync.set(nil)
        await until("home nil confirmed") { sent == [nil] && !sync.isSending }

        // Tap into conversation (held), then quickly tap back to home (nil) with SSE still connected.
        sync.set("thread_demo_main")
        await until("open focus in flight") { sent == [nil, "thread_demo_main"] }
        sync.set(nil)

        await openGate.open()
        await until("home nil resent after delayed open focus succeeded") {
            sent == [nil, "thread_demo_main", nil] && !sync.isSending
        }
    }

    func testTransientFailureOnUnchangedTargetRetriesAfterPause() async {
        var sent: [String?] = []
        var errors = 0
        let sync = FocusSync(
            send: { target in
                sent.append(target)
                if sent.count <= 2 { throw GatewayError.http(status: 503, code: "upstream_unavailable", message: nil) }
            },
            onError: { _ in errors += 1 }
        )
        sync.pauses = [0.05]

        sync.set("thread_demo_a")
        await until("retried until success") { sent == ["thread_demo_a", "thread_demo_a", "thread_demo_a"] }
        XCTAssertEqual(errors, 2)
    }

    func testNonRetryableClientErrorDoesNotSpinUntilTargetChanges() async {
        var sent: [String?] = []
        let sync = FocusSync(
            send: { target in
                sent.append(target)
                if target == "thread_demo_bad" {
                    throw GatewayError.http(status: 400, code: "bad_request", message: nil)
                }
            }
        )
        sync.pauses = [0.02]

        sync.set("thread_demo_bad")
        await until("first send attempted") { sent == ["thread_demo_bad"] }
        try? await Task.sleep(nanoseconds: 120_000_000)
        XCTAssertEqual(sent, ["thread_demo_bad"], "400 must not spin-retry")

        sync.set("thread_demo_good")
        await until("new target sent") { sent == ["thread_demo_bad", "thread_demo_good"] }
    }

    func testRevokedDeviceReportsErrorAndStopsEvenWhenTargetChanged() async {
        let gate = Gate()
        var sent: [String?] = []
        var revoked = 0
        let sync = FocusSync(
            send: { target in
                sent.append(target)
                await gate.wait()
                throw GatewayError.http(status: 401, code: "device_unknown", message: nil)
            },
            onError: { error in
                if (error as? GatewayError)?.isDeviceRevoked == true { revoked += 1 }
            }
        )
        sync.pauses = [0.02]

        sync.set("thread_demo_a")
        await until("in flight") { sent == ["thread_demo_a"] }
        sync.set("thread_demo_b")
        await gate.open()
        await until("revoked reported") { revoked == 1 }
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(sent, ["thread_demo_a"], "401 must stop immediately")
    }

    func testFailedFocusClearsKnownStateSoReturningToPreviousTargetResends() async {
        var sent: [String?] = []
        let sync = FocusSync(
            send: { target in
                sent.append(target)
                if target == "thread_demo_b" { throw GatewayError.unreachable("offline") }
            }
        )
        sync.pauses = [30]

        sync.set("thread_demo_a")
        await until("A focused") { sent == ["thread_demo_a"] }

        sync.set("thread_demo_b")
        await until("B attempted and failed") { sent == ["thread_demo_a", "thread_demo_b"] && !sync.isSending }

        // Gateway might have received B even though its response was lost: returning to A must send A again.
        sync.set("thread_demo_a")
        await until("A resent") { sent == ["thread_demo_a", "thread_demo_b", "thread_demo_a"] }
    }

    func testResetDropsInFlightOldSessionResults() async {
        let oldGate = Gate()
        var sent: [String?] = []
        var errors = 0
        var callIndex = 0
        let sync = FocusSync(
            send: { target in
                callIndex += 1
                let idx = callIndex
                sent.append(target)
                if idx == 1 {
                    await oldGate.wait()
                    throw GatewayError.http(status: 401, code: "device_unknown", message: nil)
                }
            },
            onError: { _ in errors += 1 }
        )

        sync.set("thread_demo_old")
        await until("old request started") { sent == ["thread_demo_old"] }

        sync.reset()
        sync.set("thread_demo_new")
        await until("new session focus sent immediately") { sent == ["thread_demo_old", "thread_demo_new"] }

        await oldGate.open()
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(errors, 0, "old session 401 must not affect the new session")
    }
}
