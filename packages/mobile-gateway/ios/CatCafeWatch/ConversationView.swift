import CatCafeKit
import SwiftUI

/// One conversation on the wrist: what the cat said last (or the line he just sent, followed until a
/// cat answers it), what the cat is doing now, and Reply.
struct ConversationView: View {
    @Environment(WatchModel.self) private var model
    let conversationId: String

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let line = model.sent[conversationId] {
                    SentCard(line: line, status: model.status(of: conversationId))
                } else if let message = model.latest[conversationId] {
                    CatLine(message: message)
                } else if let status = model.status(of: conversationId) {
                    Text(status.watchText).font(.footnote).foregroundStyle(WatchPalette.muted)
                }
                // Until he handled the words before (Retry, Send again, Forget), new ones would push them out of sight.
                if model.sent[conversationId]?.isKept != true {
                    TextFieldLink(prompt: Text("Say something")) {
                        Label("Reply", systemImage: "mic.fill")
                            .frame(maxWidth: .infinity)
                    } onSubmit: { text in
                        model.send(text, to: conversationId)
                    }
                    .accessibilityIdentifier("reply")
                }
            }
        }
        .navigationTitle(model.name(of: conversationId))
        .onAppear { model.open(conversationId) }
        .onDisappear { model.close(conversationId) }
        .accessibilityIdentifier("conversation-\(conversationId)")
    }
}

/// The cat's own words, under its avatar and name.
private struct CatLine: View {
    let message: Message

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                CatAvatar(cat: message.author.catId.map { CatRef(id: $0, name: message.author.name ?? $0, avatarUrl: "/v1/avatars/\($0)") }, size: 22)
                Text(message.author.name ?? "").font(.headline).lineLimit(1)
                Spacer(minLength: 0)
                when.font(.caption2).foregroundStyle(WatchPalette.muted).lineLimit(1)
            }
            WatchMarkdown(text: message.watchText).font(.body)
        }
        .accessibilityIdentifier("catLine")
    }

    /// "now" within a minute (the Mac's clock can run a little ahead of the watch's), else how long ago.
    private var when: Text {
        let date = Date(epochMs: message.at)
        if Date().timeIntervalSince(date) < 60 { return Text("now") }
        return Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow))
    }
}

/// After he spoke: Sent to …, his words as dictated (so he can tell a mishearing), then what the cat is
/// doing and for how long; then the reply.
private struct SentCard: View {
    @Environment(WatchModel.self) private var model
    let line: SentLine
    let status: ConversationStatus?

    var body: some View {
        switch line.state {
        case .replied(let message):
            CatLine(message: message)
        case .sending, .sent, .notSent, .unconfirmed:
            VStack(alignment: .leading, spacing: 6) {
                header
                Text(line.text).font(.footnote).foregroundStyle(WatchPalette.muted).lineLimit(4)
                footer
            }
            .padding(8)
            .background(WatchPalette.card, in: RoundedRectangle(cornerRadius: 10))
            .accessibilityIdentifier("sentCard")
        }
    }

    @ViewBuilder private var header: some View {
        switch line.state {
        case .sending:
            Text("Sending…").font(.headline)
        case .notSent:
            Text("Not sent").font(.headline).foregroundStyle(WatchPalette.waiting)
        case .unconfirmed:
            Text("Not confirmed").font(.headline).foregroundStyle(WatchPalette.waiting)
        case .sent, .replied:
            Label {
                Text(line.recipientNames.map { "Sent to \($0)" } ?? String(localized: "Sent")).lineLimit(2)
            } icon: {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(WatchPalette.active)
            }
            .font(.headline)
        }
    }

    @ViewBuilder private var footer: some View {
        switch line.state {
        case .sent:
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let seconds = max(0, Int(context.date.timeIntervalSince(line.sentAt)))
                Text("\(status?.watchText ?? String(localized: "Thinking…")) · \(seconds) s")
                    .font(.footnote)
                    .foregroundStyle(WatchPalette.active)
                    .monospacedDigit()
            }
        case .notSent(let why):
            Text(why.watchText).font(.footnote)
            // A cat it names that cannot be reached would refuse it again: he lets it go and says it anew.
            if why != .targetUnavailable {
                Button("Send again") { model.sendAgain(line.conversationId) }
                    .accessibilityIdentifier("sendAgain")
            }
            forget
        case .unconfirmed:
            Button("Retry") { model.retry(line.conversationId) }
                .accessibilityIdentifier("retry")
            forget
        case .sending, .replied:
            EmptyView()
        }
    }
}

private extension SentCard {
    /// He lets the words go, and Reply is back.
    var forget: some View {
        Button("Forget") { model.forget(line.conversationId) }
            .font(.footnote)
            .foregroundStyle(WatchPalette.muted)
            .accessibilityIdentifier("forget")
    }
}

private extension SentLine.NotSent {
    /// Why it was not sent, in a line.
    var watchText: LocalizedStringKey {
        switch self {
        case .recipientsChanged: "Who it goes to changed just now."
        case .targetUnavailable: "A cat it names can't be reached now."
        case .canceled: "Canceled on another device."
        }
    }
}
