import CatCafeKit
import SwiftUI

/// Holds the exact revision the owner opened. A refreshed card cannot inherit an older rejection.
struct HandoffFeedbackSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let item: OwnerAttentionItem
    @State private var reason = ""
    @State private var detail = ""
    @State private var submitting = false

    private var todo: TodoStore { app.todo }
    private var feedback: JSONValue? { HandoffFeedback.make(reason: reason, detail: detail) }
    private var current: Bool { todo.isCurrentOriginal(item) }
    private var action: ApprovalContractAction? {
        guard current else { return nil }
        return todo.deriveCard(for: item, nowMs: app.nowMs, knownHandles: [])?.actions.first {
            $0.id == "reject" && $0.enabled
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(todo.t("humanDispositionCopy.choose")) {
                    ForEach(HandoffFeedback.reasonCodes, id: \.self) { code in
                        Button {
                            reason = code
                        } label: {
                            HStack {
                                Text(todo.t("humanDispositionCopy.reasons.\(code).label"))
                                Spacer()
                                if reason == code { Image(systemName: "checkmark") }
                            }
                        }
                        .accessibilityIdentifier("handoffReason-\(code)")
                        .accessibilityAddTraits(reason == code ? .isSelected : [])
                    }
                }
                if reason == "other" {
                    Section(todo.t("humanDispositionCopy.detail")) {
                        TextField(todo.t("humanDispositionCopy.placeholder"), text: $detail, axis: .vertical)
                            .accessibilityIdentifier("handoffFeedbackDetail")
                        Text("\(detail.utf16.count) / \(HandoffFeedback.maxDetailLength)")
                            .font(.caption).foregroundStyle(Palette.muted)
                    }
                }
                if let notice = todo.noticesByItemId[item.id] {
                    Text(notice).foregroundStyle(Palette.warningText)
                } else if action == nil && !submitting {
                    Text(todo.t(current ? "humanDispositionCopy.locked" : "originalApprovalCopy.changed"))
                        .foregroundStyle(Palette.warningText)
                }
                Section {
                    Button(todo.t(submitting ? "humanDispositionCopy.submitting" : "humanDispositionCopy.submit"),
                           role: .destructive) {
                        if let feedback { submit(feedback) }
                    }
                    .disabled(feedback == nil || action == nil)
                    .accessibilityIdentifier("handoffSubmit")
                    Button(todo.t("humanDispositionCopy.skip")) { submit(nil) }
                        .disabled(action == nil)
                        .accessibilityIdentifier("handoffSkip")
                }
            }
            .navigationTitle(todo.t("humanDispositionCopy.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(todo.t("humanDispositionCopy.cancel")) { dismiss() }
                }
            }
            .disabled(submitting)
        }
        .interactiveDismissDisabled(submitting)
        .tint(Palette.primary)
    }

    private func submit(_ feedback: JSONValue?) {
        guard let action, !submitting else { return }
        submitting = true
        Task {
            defer { submitting = false }
            await todo.executeCardAction(action, for: item, client: app.client, feedback: feedback)
            if todo.decidedItemIds.contains(item.id) || todo.receiptsByItemId[item.id]?.isUnconfirmed == true {
                dismiss()
            }
        }
    }
}
