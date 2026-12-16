import Foundation

/// Which conversation is on screen, told to the gateway (`POST /v1/focus`): it pushes the final messages of
/// that one, so the watch can show a cat's answer while he looks at it.
extension WatchSession {
    /// The conversation is on screen: its final messages come as events while it stays open.
    public func open(_ conversationId: String) {
        focused = conversationId
        syncFocus()
    }

    public func close(_ conversationId: String) {
        guard focused == conversationId else { return }
        focused = nil
        syncFocus()
    }

    /// Tells the gateway the conversation on screen: one request at a time on the current connection, each
    /// for what is on screen when it goes, until the gateway has the latest; then reads that conversation,
    /// so a final message from before the focus took is not missed.
    ///
    /// A request that fails leaves what the gateway has unknown, so the screen is told again whatever it is
    /// next. One that fails while he has moved on is followed at once by one for the latest screen. With the
    /// screen unchanged, a refused key goes back to the phone; no answer (the Mac asleep or out of reach, the
    /// gateway busy) is asked again after a pause, longer each time in a row (`focusPauses`), sooner when the
    /// screen changes or the events reconnect; any other answer is not asked again until one of those.
    func syncFocus() {
        guard let asked = connection, focusing != asked.id else { return }
        focusing = asked.id
        focusRetry?.cancel()
        focusRetry = nil
        Task {
            var failure: Error?
            while isCurrent(asked) {
                let wanted = focused
                if let told = focusTold, told.connection == asked.id, told.conversationId == wanted { break }
                do {
                    try await asked.gateway.setFocus(wanted)
                } catch {
                    guard isCurrent(asked) else { break }
                    // Not known what the gateway has now: a request can go through and its answer be lost.
                    focusTold = nil
                    let revoked = (error as? GatewayError)?.isDeviceRevoked == true
                    if !revoked, wanted != focused { continue }
                    failure = error
                    break
                }
                guard isCurrent(asked) else { break }
                focusFailures = 0
                focusTold = (asked.id, wanted)
                if let wanted, wanted == focused { await load(wanted, on: asked) }
            }
            if focusing == asked.id { focusing = nil }
            if let failure, isCurrent(asked) { focusFailed(failure, on: asked) }
        }
    }

    private func focusFailed(_ error: Error, on asked: Connection) {
        if (error as? GatewayError)?.isDeviceRevoked == true {
            handle(error)
            return
        }
        guard Self.mayAnswerLater(error), !focusPauses.isEmpty else { return }
        let pause = focusPauses[min(focusFailures, focusPauses.count - 1)]
        focusFailures += 1
        focusRetry = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(pause * 1_000_000_000))
            guard !Task.isCancelled, let self, self.isCurrent(asked) else { return }
            self.syncFocus()
        }
    }

    /// No answer, or one that says to come back: asking again later can go through.
    private static func mayAnswerLater(_ error: Error) -> Bool {
        guard let gateway = error as? GatewayError else { return true } // timed out, offline, connection lost
        switch gateway {
        case .unreachable: return true
        case .http(let status, _, _): return status >= 500 || status == 408 || status == 429
        case .certificateMismatch, .decoding, .notPaired: return false
        }
    }
}
