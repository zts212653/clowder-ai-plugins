import CatCafeKit
import SwiftUI

/// Raise the wrist: who is waiting for him, then the conversations he goes back to, in the host's order.
struct HomeView: View {
    @Environment(WatchModel.self) private var model

    var body: some View {
        List {
            // His words not at a cat yet: each opens its conversation, on home rows or not.
            if !model.pendingWords.isEmpty {
                Section("Your words") {
                    ForEach(model.pendingWords, id: \.clientId) { line in
                        NavigationLink(value: line.conversationId) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(line.text).font(.footnote).lineLimit(2)
                                Text(line.pendingWord).font(.caption2).foregroundStyle(WatchPalette.waiting)
                            }
                        }
                        .accessibilityIdentifier("yourWords-\(line.conversationId)")
                    }
                }
            }
            if let home = model.home {
                if !home.waiting.isEmpty {
                    Section {
                        ForEach(home.waiting) { item in
                            NavigationLink(value: item.conversationId) { WaitingRow(item: item) }
                                .accessibilityIdentifier("waiting-\(item.id)")
                        }
                    } header: {
                        Label("\(home.waiting.count) waiting", systemImage: "circle.fill")
                            .labelStyle(DotLabel(color: WatchPalette.waiting))
                    }
                }
                Section {
                    ForEach(home.rows) { star in
                        NavigationLink(value: star.id) { StarRow(star: star, status: model.status(of: star.id)) }
                            .accessibilityIdentifier("star-\(star.id)")
                    }
                }
                if model.link == .offline {
                    Text("Can't reach home").font(.footnote).foregroundStyle(WatchPalette.muted)
                }
            } else if model.link == .offline {
                Text("Can't reach home").foregroundStyle(WatchPalette.muted)
            } else {
                ProgressView()
            }
            if !model.earlier.isEmpty {
                Section("Words from an earlier pairing") {
                    ForEach(model.earlier) { stray in
                        NavigationLink {
                            EarlierWords(stray: stray)
                        } label: {
                            Text(stray.line.text).font(.footnote).lineLimit(2)
                        }
                        .accessibilityIdentifier("earlier-\(stray.line.clientId)")
                    }
                }
            }
        }
        .navigationTitle("Cat Café")
        .accessibilityIdentifier("home")
    }
}

private struct WaitingRow: View {
    let item: WaitingItem

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                CatAvatar(cat: item.cat, size: 18)
                Text(item.cat?.name ?? item.conversationName).font(.headline).lineLimit(1)
            }
            Text(item.ask ?? item.line).font(.footnote).lineLimit(3)
            Text(item.conversationName).font(.caption2).foregroundStyle(WatchPalette.muted).lineLimit(1)
        }
        .padding(.vertical, 2)
    }
}

private struct StarRow: View {
    let star: HomeStar
    let status: ConversationStatus?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
                if star.waiting != nil { Circle().fill(WatchPalette.waiting).frame(width: 6, height: 6) }
                Text(star.name).font(.body).lineLimit(1)
            }
            if let status {
                Text(status.watchText)
                    .font(.footnote)
                    .foregroundStyle(status.isActive ? WatchPalette.active : WatchPalette.muted)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }
}

private struct DotLabel: LabelStyle {
    let color: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7)
            configuration.title
        }
    }
}

/// Words kept from another pairing (another Mac, or this one before its certificate was replaced). They
/// are never sent from here: he reads them, says them again where he means to, and lets them go.
private struct EarlierWords: View {
    @Environment(WatchModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let stray: StrayLine

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(stray.line.notSent == nil ? "Not confirmed" : "Not sent")
                    .font(.headline)
                    .foregroundStyle(WatchPalette.waiting)
                Text(stray.line.text).font(.body)
                Text(stray.line.sentAt, format: .relative(presentation: .named))
                    .font(.caption2)
                    .foregroundStyle(WatchPalette.muted)
                Button("Forget") {
                    model.forget(stray)
                    dismiss()
                }
                .accessibilityIdentifier("forgetEarlier")
            }
        }
        .accessibilityIdentifier("earlierWords")
    }
}

private extension SentLine {
    /// Where his words are, for "Your words".
    var pendingWord: LocalizedStringKey {
        switch state {
        case .sending: "Sending…"
        case .notSent: "Not sent"
        case .unconfirmed, .sent, .replied: "Not confirmed"
        }
    }
}
