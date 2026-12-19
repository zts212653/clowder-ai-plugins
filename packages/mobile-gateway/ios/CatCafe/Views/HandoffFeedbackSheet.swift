import CatCafeKit
import SwiftUI

/// Holds the exact revision the owner opened. A refreshed card cannot inherit an older rejection.
struct HandoffFeedbackSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Bindable var draft: HandoffRejectionDraft
    private var item: OwnerAttentionItem { draft.item }
    @State private var submitting = false

    private var todo: TodoStore { app.todo }
    private var current: Bool { todo.handoffRejections[item.id] === draft && todo.isCurrentOriginal(item) }
    private var busy: Bool { submitting || todo.rereadingItemIds.contains(item.id) }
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
                            draft.reason = code
                        } label: {
                            HStack {
                                Text(todo.t("humanDispositionCopy.reasons.\(code).label"))
                                Spacer()
                                if draft.reason == code { Image(systemName: "checkmark") }
                            }
                        }
                        .accessibilityIdentifier("handoffReason-\(code)")
                        .accessibilityAddTraits(draft.reason == code ? .isSelected : [])
                    }
                }
                .disabled(action == nil)
                if draft.reason == "other" {
                    Section(todo.t("humanDispositionCopy.detail")) {
                        TextField(todo.t("humanDispositionCopy.placeholder"), text: $draft.detail, axis: .vertical)
                            .disabled(action == nil)
                            .accessibilityIdentifier("handoffFeedbackDetail")
                        Text("\(draft.detail.utf16.count) / \(HandoffFeedback.maxDetailLength)")
                            .font(.caption).foregroundStyle(Palette.muted)
                    }
                }
                if let receipt = todo.receiptsByItemId[item.id], receipt.isUnconfirmed {
                    Section {
                        Text(receipt.text).foregroundStyle(Palette.warningText)
                        Button(todo.t("mailboxV2Copy.reread")) {
                            Task {
                                await todo.rereadItem(item.id, client: app.client)
                                dismissIfSettled()
                            }
                        }
                        .accessibilityIdentifier("handoffReread")
                    }
                } else if let notice = todo.noticesByItemId[item.id] {
                    Text(notice).foregroundStyle(Palette.warningText)
                } else if action == nil && !submitting {
                    Text(todo.t(current ? "humanDispositionCopy.locked" : "originalApprovalCopy.changed"))
                        .foregroundStyle(Palette.warningText)
                }
                Section {
                    Button(todo.t(submitting ? "humanDispositionCopy.submitting" : "humanDispositionCopy.submit"),
                           role: .destructive) {
                        if let feedback = draft.feedback { submit(feedback) }
                    }
                    .disabled(draft.feedback == nil || action == nil)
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
                    Button(todo.t("humanDispositionCopy.cancel")) {
                        todo.cancelHandoffRejection(draft)
                        dismiss()
                    }
                    .disabled(busy)
                }
            }
            .disabled(busy)
        }
        .interactiveDismissDisabled(busy)
        .tint(Palette.primary)
    }

    private func dismissIfSettled() {
        if todo.decidedItemIds.contains(item.id) { dismiss() }
    }

    private func submit(_ feedback: JSONValue?) {
        guard let action, !submitting else { return }
        submitting = true
        Task {
            defer { submitting = false }
            await todo.executeCardAction(action, for: item, client: app.client, feedback: feedback)
            dismissIfSettled()
        }
    }
}
