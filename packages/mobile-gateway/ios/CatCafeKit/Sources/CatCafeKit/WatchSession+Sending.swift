import Foundation

/// Sending from the watch, by the gateway's contract (PROTOCOL.md, `POST /v1/conversations/:id/messages`):
/// pinned to the cats the host would route it to right now, finished as the same send when the outcome is
/// unknown, never rerouted on his behalf, and his words kept until he handles them.
extension WatchSession {
    /// Sends what he said. Not while words of his are still kept in this conversation: those he handles first.
    public func send(_ text: String, to conversationId: String) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, sent[conversationId]?.isKept != true else { return }
        deliverNew(words, to: conversationId)
    }

    /// "Send again" on a line that was not sent: the same words as a new message (a new client id), routed anew.
    public func sendAgain(_ conversationId: String) {
        guard let line = sent[conversationId], case .notSent = line.state else { return }
        deliverNew(line.text, to: conversationId)
    }

    /// Sends a line whose outcome is unknown again: the same client id and cats, so the gateway finishes
    /// that send rather than making a second message.
    public func retry(_ conversationId: String) {
        guard let asked = connection, let line = sent[conversationId]?.retried(at: Date()) else { return }
        put(line)
        Task { await deliver(line, on: asked, retry: true) }
    }

    /// He lets kept words go (Forget): not sent, or not confirmed (which may still have reached home; the
    /// watch just stops following it). Reply is back.
    public func forget(_ conversationId: String) {
        switch sent[conversationId]?.state {
        case .unconfirmed, .notSent:
            sent[conversationId] = nil
            keep()
        default:
            break
        }
    }

    /// He lets go of words kept from another pairing.
    public func forget(_ stray: StrayLine) {
        lines.forget(stray)
        earlier.removeAll { $0.id == stray.id }
    }

    private func deliverNew(_ words: String, to conversationId: String) {
        guard let asked = connection else { return }
        let line = SentLine(conversationId: conversationId, clientId: UUID().uuidString.lowercased(), text: words, sentAt: Date())
        put(line)
        Task { await deliver(line, on: asked, retry: false) }
    }

    /// A send asked on a connection that is no longer current (not started yet, or still on its way) changes
    /// nothing: its line is on disk as it was and came back with the new connection (not confirmed), to be
    /// finished there, or, from another gateway, among the words from an earlier pairing.
    private func deliver(_ first: SentLine, on asked: Connection, retry: Bool) async {
        guard isCurrent(asked) else { return }
        var line = first
        if !retry {
            let preview = try? await asked.gateway.preview(line.conversationId, text: line.text)
            guard isCurrent(asked) else { return }
            if let preview, !preview.requiresConfirmation {
                line.pin(preview.targets)
                update(line) { $0.pin(preview.targets) }
            }
        }
        do {
            let answer = try await asked.gateway.post(line.conversationId, clientId: line.clientId, text: line.text,
                                                      expectTo: line.expectTo, retry: retry)
            guard isCurrent(asked) else { return }
            var kept = true
            update(line) { kept = $0.accepted(messageId: answer.messageId, status: answer.status) }
            guard kept else {
                // Withdrawn or deleted since, on another device: nothing left to follow.
                if sent[line.conversationId]?.clientId == line.clientId {
                    sent[line.conversationId] = nil
                    keep()
                }
                return
            }
            settled(line)
            if focused == line.conversationId { await load(line.conversationId, on: asked) }
        } catch {
            guard isCurrent(asked) else { return }
            let gateway = error as? GatewayError
            if gateway?.isDeviceRevoked == true {
                handle(error)
                return
            }
            // A 409 is an answer from home; only no answer at all means home is out of reach.
            if gateway?.isUnreachable == true { markOffline() }
            update(line) { $0.failed(code: gateway?.code) }
            settled(line)
        }
    }

    private func update(_ line: SentLine, _ change: (inout SentLine) -> Void) {
        guard var current = sent[line.conversationId], current.clientId == line.clientId else { return }
        change(&current)
        put(current)
    }

    func put(_ line: SentLine) {
        sent[line.conversationId] = line
        keep()
    }

    func keep() {
        guard let lineSource else { return }
        lines.save(sent.values, source: lineSource)
    }

    /// A tap on the wrist for how the send came out.
    private func settled(_ line: SentLine) {
        guard let current = sent[line.conversationId], current.clientId == line.clientId else { return }
        switch current.state {
        case .sent, .replied: haptic(.success)
        case .notSent, .unconfirmed: haptic(.failure)
        case .sending: break
        }
    }
}
