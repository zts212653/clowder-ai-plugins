import Foundation

/// Synchronizes which conversation the phone has open in the foreground (`POST /v1/focus`) with the gateway:
/// one request at a time, always converging on the latest desired target.
///
/// - A request that fails leaves what the gateway holds unknown (`told = .unknown`), so even returning to an
///   earlier target tells the gateway again.
/// - A request that fails while a newer target or reconnect resend arrived in flight immediately continues to
///   send the latest target instead of dropping it.
/// - A transient failure (unreachable, 5xx, 408, 429) on an unchanged target retries after `pauses` while
///   `shouldRetry()` holds, unless superseded by a newer target, reconnect resend, or `reset()`.
/// - A revoked device (`401 device_unknown`) reports the error and stops retrying.
/// - `reset()` invalidates any in-flight request from an earlier pairing so late results cannot touch the new one.
@MainActor
public final class FocusSync {
    private enum Told: Equatable {
        case unknown
        case known(String?)
    }

    public var pauses: [Double] = [2, 5, 10, 30]

    private var wanted: String?
    private var told: Told = .unknown
    private var revision = 0
    private var session = 0
    private var sendingSession: Int?
    private var failures = 0
    private var retryTask: Task<Void, Never>?

    private let send: @MainActor (String?) async throws -> Void
    private let onError: @MainActor (Error) -> Void
    private let shouldRetry: @MainActor () -> Bool
    private let onIdle: @MainActor () -> Void

    public init(
        send: @escaping @MainActor (String?) async throws -> Void,
        onError: @escaping @MainActor (Error) -> Void = { _ in },
        shouldRetry: @escaping @MainActor () -> Bool = { true },
        onIdle: @escaping @MainActor () -> Void = {}
    ) {
        self.send = send
        self.onError = onError
        self.shouldRetry = shouldRetry
        self.onIdle = onIdle
    }

    public var isSending: Bool { sendingSession == session }

    /// Sets the desired foreground focus. Returns true when a focus request is now in flight.
    @discardableResult
    public func set(_ conversationId: String?, force: Bool = false) -> Bool {
        let changed = conversationId != wanted
        wanted = conversationId
        if force { told = .unknown }
        guard changed || force || told != .known(conversationId) else { return isSending }
        revision += 1
        retryTask?.cancel()
        retryTask = nil
        failures = 0
        pump()
        return isSending
    }

    /// Forces the current desired focus to be sent again (for example, when a new event stream opens).
    @discardableResult
    public func resend() -> Bool {
        set(wanted, force: true)
    }

    /// Drops state for the current pairing so any in-flight request's late answer is ignored.
    public func reset() {
        session += 1
        wanted = nil
        told = .unknown
        revision = 0
        sendingSession = nil
        failures = 0
        retryTask?.cancel()
        retryTask = nil
        onIdle()
    }

    private func pump() {
        let currentSession = session
        guard sendingSession != currentSession else { return }
        sendingSession = currentSession
        retryTask?.cancel()
        retryTask = nil

        Task { @MainActor [weak self] in
            var failure: Error?
            while let self, self.session == currentSession {
                let target = self.wanted
                let rev = self.revision
                if self.told == .known(target) { break }
                do {
                    try await self.send(target)
                } catch {
                    guard self.session == currentSession else { return }
                    // Not known what the gateway holds now: a request can land before its answer fails.
                    self.told = .unknown
                    let revoked = (error as? GatewayError)?.isDeviceRevoked == true
                    if !revoked, self.revision != rev || self.wanted != target {
                        continue
                    }
                    failure = error
                    break
                }
                guard self.session == currentSession else { return }
                self.failures = 0
                if self.revision == rev, self.wanted == target {
                    self.told = .known(target)
                    break
                }
                // A newer target or forced resend arrived while this request was in flight: the gateway now
                // holds `target` (no longer whatever was known before), so clear `told` and loop immediately.
                self.told = .unknown
            }
            guard let self, self.session == currentSession else { return }
            self.sendingSession = nil
            self.onIdle()
            if let failure {
                self.handleFailure(failure, session: currentSession)
            }
        }
    }

    private func handleFailure(_ error: Error, session currentSession: Int) {
        onError(error)
        guard session == currentSession else { return }
        if (error as? GatewayError)?.isDeviceRevoked == true { return }
        guard Self.mayAnswerLater(error), !pauses.isEmpty, shouldRetry() else { return }
        let pause = pauses[min(failures, pauses.count - 1)]
        failures += 1
        retryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(pause * 1_000_000_000))
            guard !Task.isCancelled, let self, self.session == currentSession else { return }
            self.pump()
        }
    }

    private static func mayAnswerLater(_ error: Error) -> Bool {
        guard let gateway = error as? GatewayError else { return true }
        switch gateway {
        case .unreachable: return true
        case .http(let status, _, _): return status >= 500 || status == 408 || status == 429
        case .certificateMismatch, .decoding, .notPaired: return false
        }
    }
}
