import CatCafeKit
import SwiftUI
import UIKit

// The lead presentation (PROTOCOL.md "What the app shows"): each cat reply reads like text
// messages, its process folded into one card above the bubbles, and its choices writing the
// host draft instead of acting.

/// A cat reply in the lead presentation: the name plate when it starts a run of this cat's
/// replies, the process card, the paragraphs as bubbles, then the cards.
struct LeadReplyView: View {
    let message: Message
    let cat: CatRef
    /// The first of this cat's replies in a row: only it carries the name plate.
    var startsRun: Bool
    let store: ConversationStore
    var highlighted = false
    var onLink: (InAppLink) -> Void
    var onQuote: ((String) -> Void)? = nil
    var onChoose: (MessageBlock.Card, MessageBlock.Action) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if startsRun { NamePlate(cat: cat, at: message.at, messageId: message.id) }
            if let quote = message.quote { QuoteBlock(text: quote.text) }
            if let process = message.process {
                ProcessCard(messageId: message.id, process: process, store: store)
            } else if !message.earlier.isEmpty {
                EarlierFold(message: message)
            }
            BubbleStack(bubbles: message.leadBubbles, onQuote: onQuote)
            ForEach(Array(message.blocks.enumerated()), id: \.offset) { _, block in
                BlockView(
                    block: block,
                    conversationId: message.conversationId,
                    authorCat: cat,
                    onLink: onLink,
                    choices: CardView.Choices(
                        chosen: { card, action in store.draft == card.draftSentence(for: action) },
                        choose: onChoose
                    )
                )
            }
        }
        // A run of one cat's replies reads as one turn.
        .padding(.top, startsRun ? 0 : -10)
        .padding(.vertical, 6)
        .padding(.horizontal, 10)
        .background {
            // The message a link or needs-you item pointed at: a warm wash and the warning edge.
            RoundedRectangle(cornerRadius: 10)
                .fill(Palette.warning.opacity(highlighted ? 0.14 : 0))
                .overlay(alignment: .leading) {
                    Rectangle().fill(Palette.warning.opacity(highlighted ? 1 : 0)).frame(width: 3)
                }
                .clipShape(RoundedRectangle(cornerRadius: 10))
        }
        .padding(.horizontal, -10)
        .padding(.vertical, -6)
        .contextMenu { MessageTextActions(text: message.text, onQuote: onQuote) }
    }
}

/// The cat's face and name at the start of its run, on a wash of its colour, and the time.
struct NamePlate: View {
    let cat: CatRef
    var at: EpochMs?
    var messageId: String?

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 7) {
                AvatarView(cat: cat, size: 26)
                Text(cat.name)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(Palette.catNameColor(cat.id))
            }
            .padding(.trailing, 10)
            .background(alignment: .leading) {
                LinearGradient(colors: [Palette.catColor(cat.id).opacity(0.16), Palette.catColor(cat.id).opacity(0)],
                               startPoint: .top, endPoint: .bottom)
                    .clipShape(UnevenRoundedRectangle(topLeadingRadius: 8, topTrailingRadius: 8))
                    .padding(.leading, 13) // from behind the middle of the avatar
            }
            if let at {
                Text(TimeText.short(at))
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
            }
        }
        .padding(.top, 2)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(messageId.map { "namePlate-\($0)" } ?? "namePlate")
    }
}

/// One rounded bubble per paragraph, each as wide as its text.
struct BubbleStack: View {
    let bubbles: [String]
    var onQuote: ((String) -> Void)? = nil

    var body: some View {
        if !bubbles.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(bubbles.enumerated()), id: \.offset) { _, text in
                    MarkdownView(text: text, fill: false, onQuote: onQuote).bubble()
                }
            }
        }
    }
}

extension View {
    /// A cat's bubble: paper on the work surface, leaving room on the right like a text message.
    func bubble() -> some View {
        padding(.horizontal, 13)
            .padding(.vertical, 9)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.hairline))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.trailing, 28)
    }
}

// MARK: - Process card

/// What the cat did on the way: 「N 次工具调用 · 1 分 40 秒」 and 简略 / 细节. Brief is the cat's
/// own lines between tool calls; detail is each tool call, fetched once per reply. The view
/// is one switch for the whole conversation, remembered on the host.
struct ProcessCard: View {
    @Environment(AppModel.self) private var app
    let messageId: String
    let process: ProcessSummary
    let store: ConversationStore

    var body: some View {
        let view = store.processView
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                Text(headline)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                Spacer(minLength: 6)
                ProcessViewSwitch(selection: view, messageId: messageId) { store.setProcessView($0) }
            }
            switch view {
            case .brief: brief
            case .detail: detail
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
        .task(id: view) {
            if view == .detail { store.loadProcessDetail(messageId) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("process-\(messageId)")
    }

    private var headline: String {
        let title = process.toolCalls > 0 ? app.todo.t("replyLayersCopy.record.toolCalls", args: [.int(process.toolCalls)])
            : app.todo.t("replyLayersCopy.record.title")
        guard let ms = process.durationMs else { return title }
        return title + " · " + app.todo.t("replyLayersCopy.record.duration", args: [.int64(ms)])
    }

    @ViewBuilder private var brief: some View {
        let lines = process.briefLines { app.todo.copyStore.hasKey($0) ? app.todo.t($0) : nil }
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("·").foregroundStyle(Palette.muted).frame(width: 12, alignment: .trailing)
                        Text(line).foregroundStyle(Palette.body).fixedSize(horizontal: false, vertical: true)
                    }
                    .font(.system(size: 13.5))
                    .lineSpacing(2)
                }
            }
        }
    }

    @ViewBuilder private var detail: some View {
        switch store.processDetails[messageId] {
        case .loaded(let detail)?:
            VStack(alignment: .leading, spacing: 5) {
                if detail.steps.isEmpty {
                    Text(app.todo.t("replyLayersCopy.record.toolCalls", args: [.int(0)])).font(.system(size: 13.5)).foregroundStyle(Palette.muted)
                }
                ForEach(Array(detail.steps.enumerated()), id: \.offset) { index, step in
                    ProcessStepRow(number: index + 1, step: step)
                        .accessibilityIdentifier("processStep-\(messageId)-\(index + 1)")
                }
                if detail.more > 0 {
                    Text(app.todo.t("trajectoryCopy.hidden", args: [.int(detail.more)]))
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.muted)
                        .padding(.leading, 18)
                        .accessibilityIdentifier("processMore-\(messageId)")
                }
            }
        case .failed(let reason)?:
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(app.todo.t("replyLayersCopy.status.failedBecause", args: [.string(reason)]))
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.criticalText)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Button(app.todo.t("processTalkCopy.retry")) { store.loadProcessDetail(messageId) }
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Palette.primaryActive)
                    .accessibilityIdentifier("processRetry-\(messageId)")
            }
        case .loading?, nil:
            HStack(spacing: 7) {
                ProgressView().controlSize(.small)
                Text(app.todo.t("processTalkCopy.loading")).font(.system(size: 13)).foregroundStyle(Palette.muted)
            }
            .accessibilityIdentifier("processLoading-\(messageId)")
        }
    }
}

/// One tool call: its number, the tool, what it did; a mark when it failed or is still running.
struct ProcessStepRow: View {
    @Environment(AppModel.self) private var app
    let number: Int
    let step: ProcessStep

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text("\(number)")
                .font(.system(size: 12.5))
                .monospacedDigit()
                .foregroundStyle(Palette.muted)
                .frame(minWidth: 12, alignment: .trailing)
            (Text(step.toolCopyKey.flatMap { app.todo.copyStore.hasKey($0) ? app.todo.t($0) : nil } ?? step.tool).fontWeight(.medium).foregroundColor(Palette.ink)
                + Text(step.summary.isEmpty ? "" : "  \(step.summary)").foregroundColor(Palette.body))
                .font(.system(size: 13.5))
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            switch step.status {
            case .error:
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(Palette.critical)
                    .accessibilityLabel(app.todo.t("trajectoryCopy.error"))
            case .running:
                ProgressView().controlSize(.mini).accessibilityLabel(app.todo.t("trajectoryCopy.running"))
            case .ok, .unknown:
                EmptyView()
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// 简略 / 细节, small enough to sit in the card's header.
struct ProcessViewSwitch: View {
    @Environment(AppModel.self) private var app
    let selection: ProcessView
    let messageId: String
    var onSelect: (ProcessView) -> Void

    var body: some View {
        HStack(spacing: 0) {
            segment(.brief, app.todo.t("replyLayersCopy.settings.collapsed"), id: "processBrief-\(messageId)")
            segment(.detail, app.todo.t("replyLayersCopy.settings.expanded"), id: "processDetail-\(messageId)")
        }
        .padding(2)
        .background(Palette.surface3, in: RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Palette.hairlineStrong))
        .fixedSize()
    }

    private func segment(_ view: ProcessView, _ label: String, id: String) -> some View {
        let on = selection == view
        return Button { onSelect(view) } label: {
            Text(label)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(on ? Palette.ink : Palette.muted)
                .padding(.horizontal, 9)
                .frame(height: 24)
                .background(on ? Palette.canvas : .clear, in: RoundedRectangle(cornerRadius: 5))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier(id)
    }
}

// MARK: - Choices and sources

/// A choice the cat offers: full width; pressing it writes the draft (it never sends).
struct ChoiceButton: View {
    let label: String
    /// The composer holds this choice's sentence now.
    var chosen: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 14.5, weight: .medium))
                .foregroundStyle(Palette.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: 22, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(chosen ? Palette.primarySoft : Palette.canvas, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(chosen ? Palette.primary : Palette.hairlineStrong))
                .contentShape(RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityHint("写进草稿，不会直接发出")
        .accessibilityIdentifier("choice-\(label)")
    }
}

/// 「依据：<link> ↗」: where the card's claims come from, back to the original messages.
struct SourceRow: View {
    let links: [MessageBlock.Link]
    var onLink: (InAppLink) -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 2) {
            Text("依据：")
                .font(.system(size: 13))
                .foregroundStyle(Palette.muted)
            FlowLayout(spacing: 10) {
                ForEach(Array(links.enumerated()), id: \.offset) { _, link in
                    let target = InAppLink(link)
                    Button {
                        if let target { onLink(target) }
                    } label: {
                        Text("\(link.label) ↗")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(target == nil ? Palette.muted : Palette.primaryActive)
                            .padding(.vertical, 3)
                    }
                    .buttonStyle(.plain)
                    .disabled(target == nil)
                    .accessibilityIdentifier("cardLink-\(link.label)")
                }
            }
        }
    }
}

/// 「已替换草稿 · 撤销」 above the composer for a moment after a choice replaced what it held.
struct UndoDraftChip: View {
    var onUndo: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Text("已替换草稿")
                .foregroundStyle(Palette.body)
            Text("·").foregroundStyle(Palette.muted)
            Button("撤销", action: onUndo)
                .fontWeight(.semibold)
                .foregroundStyle(Palette.primaryActive)
                .accessibilityIdentifier("undoReplacedDraft")
        }
        .font(.system(size: 13.5))
        .padding(.horizontal, 14)
        .frame(height: 32)
        .background(Palette.canvas, in: Capsule())
        .overlay(Capsule().strokeBorder(Palette.hairlineStrong))
        .shadow(color: Palette.ink.opacity(0.08), radius: 8, y: 3)
    }
}
