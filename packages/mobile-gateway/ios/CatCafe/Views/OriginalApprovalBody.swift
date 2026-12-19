import CatCafeKit
import SwiftUI

/// The same original published notes, diff and technical details as the desktop mailbox.
struct OriginalApprovalBody: View {
    @Environment(AppModel.self) private var app
    let item: OwnerAttentionItem
    let card: ApprovalCardDerivation

    private var todo: TodoStore { app.todo }
    private var fields: [JSONValue] { card.content?["originalFields"]?.arrayValue ?? [] }
    private var markdown: String { card.content?["bodyMarkdown"]?.stringValue ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            let source = item.decision?.approval?.navigation.approvalCardRef?.threadId
            let title = source.flatMap { app.knownConversation($0)?.title } ?? (source == item.threadId ? item.threadTitle : nil)
            detail("sourceConversation", title ?? todo.t("originalApprovalCopy.sourceUnavailable"))
            if item.decision?.raw["originalApprovalCard"]?["block"] == nil {
                // An unavailable publication must still leave the reader the full hub detail.
                Text(item.decision?.fullSummary ?? card.title).textSelection(.enabled)
                ForEach((item.decision?.approval?.detail.keys.map { $0 } ?? []).sorted(), id: \.self) { key in
                    if let value = item.decision?.approval?.detail[key], !value.isNull {
                        Text(verbatim: key + " · " + (value.stringValue ?? value.canonicalJSONString()))
                    }
                }
            } else if card.producerId == "F225" {
                handoff
            } else {
                profile
            }
        }
        .font(.system(size: 13.5))
        .foregroundStyle(Palette.body)
        .tint(Palette.primary)
    }

    private func detail(_ key: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(todo.t("originalApprovalCopy." + key)).font(.caption).foregroundStyle(Palette.muted)
            Text(verbatim: value).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var handoff: some View {
        let info = card.content?["handoff"]
        if let key = card.content?["bodyCopyKey"]?.stringValue {
            Text(todo.t(key))
        } else if !markdown.isEmpty {
            MarkdownView(text: markdown, fontSize: 13.5)
        }
        if let history = info?["history"]?["value"]?.stringValue { Text(verbatim: history) }
        if let compression = info?["compression"]?["value"]?.stringValue { Text(verbatim: compression) }
        if info?["session"] != nil { Text(todo.t("originalApprovalCopy.currentSession")) }
        if let path = info?["worktree"]?["value"]?.stringValue { Text(verbatim: "worktree · " + path) }
        if let commits = info?["commits"]?["value"]?.stringValue {
            Text(todo.t("originalApprovalCopy.commits", args: [.int(commits.components(separatedBy: ", ").count)]))
        }
        if !card.fields.isEmpty {
            DisclosureGroup(todo.t("originalApprovalCopy.handoffDetails")) {
                ForEach(Array(card.fields.enumerated()), id: \.offset) { _, field in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(field.originalLabel ?? todo.t(field.copyKey)).fontWeight(.semibold)
                        MarkdownView(text: field.value.stringValue ?? "", fontSize: 13.5)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .accessibilityIdentifier("handoffDetails-\(card.proposalId)")
        }
        technical([info?["session"], info?["commits"]].compactMap { $0 })
    }

    @ViewBuilder private var profile: some View {
        let diff = card.content?["diff"]
        if let rationale = diff?["rationale"]?.stringValue, !rationale.isEmpty {
            MarkdownView(text: rationale, fontSize: 13.5)
        }
        if let key = card.content?["targetKey"]?.stringValue { detail("target", todo.t(key)) }
        detail("signal", signal)
        if let before = diff?["before"]?.stringValue, let after = diff?["after"]?.stringValue {
            ProfileChangesView(before: before, after: after)
            DisclosureGroup(todo.t("originalApprovalCopy.profileDetails")) {
                detail("before", before).textSelection(.enabled)
                detail("after", after).textSelection(.enabled)
            }
            .accessibilityIdentifier("profileDetails-\(card.proposalId)")
        } else if !markdown.isEmpty {
            DisclosureGroup(todo.t("originalApprovalCopy.profileDetails")) {
                MarkdownView(text: markdown, fontSize: 13.5)
            }
        }
        technical(fields)
    }

    private var signal: String {
        let raw = card.content?["signal"]?.stringValue?.components(separatedBy: "（").first ?? ""
        let key = "originalApprovalCopy.signalKinds." + raw
        return todo.t(todo.copyStore.hasKey(key) ? key : "originalApprovalCopy.signalUnavailable")
    }

    @ViewBuilder private func technical(_ entries: [JSONValue]) -> some View {
        if !entries.isEmpty {
            DisclosureGroup(todo.t("originalApprovalCopy.technical")) {
                ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in
                    let label = entry["label"]?.stringValue ?? ""
                    let value = entry["value"]?.stringValue ?? ""
                    switch label {
                    case "目标": detail("technicalTarget", value)
                    case "来源": detail("technicalSource", value)
                    default: Text(verbatim: label + " · " + value)
                    }
                }
            }
            .textSelection(.enabled)
        }
    }
}

private struct ProfileChangesView: View {
    @Environment(AppModel.self) private var app
    let before: String
    let after: String
    @State private var changes: ProfileLineChanges?
    private var todo: TodoStore { app.todo }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let changes {
                Text(todo.t("originalApprovalCopy.diffTitle")).fontWeight(.semibold)
                if changes.lines.isEmpty {
                    Text(todo.t("originalApprovalCopy.diffIdentical"))
                } else {
                    Text(changes.initial
                         ? todo.t("originalApprovalCopy.diffInitial", args: [.int(changes.added)])
                         : todo.t("originalApprovalCopy.diffCounts", args: [.int(changes.added), .int(changes.removed)]))
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 3) {
                            ForEach(Array(changes.lines.enumerated()), id: \.offset) { _, line in
                                switch line {
                                case let .added(number, text): row(number, "+", text, Palette.successText)
                                case let .removed(number, text): row(number, "−", text, Palette.criticalText)
                                case let .context(number, text): row(number, " ", text, Palette.muted)
                                case let .omitted(count):
                                    Text(todo.t("originalApprovalCopy.diffOmittedLines", args: [.int(count)]))
                                        .foregroundStyle(Palette.muted)
                                }
                            }
                        }
                    }
                    .frame(height: min(240, CGFloat(changes.lines.count) * 25 + 32))
                }
            }
        }
        .padding(10)
        .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10))
        .task(id: [before, after]) {
            changes = nil
            let model = await Task.detached(priority: .userInitiated) { [before, after] in
                ProfileLineChanges(before: before, after: after)
            }.value
            if !Task.isCancelled { changes = model }
        }
    }

    @ViewBuilder private func row(_ number: Int, _ sign: String, _ text: String, _ color: Color) -> some View {
        let newline = text.hasSuffix("\n")
        Text(verbatim: "\(number) \(sign) " + (newline ? String(text.dropLast()) : text))
            .font(.system(size: 12.5, design: .monospaced))
            .foregroundStyle(color)
            .fixedSize(horizontal: false, vertical: true)
        if !newline && before.hasSuffix("\n") != after.hasSuffix("\n") {
            Text(todo.t("originalApprovalCopy.diffNoNewline")).font(.caption)
        }
    }
}
