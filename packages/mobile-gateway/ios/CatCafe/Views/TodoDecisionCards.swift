import CatCafeKit
import SwiftUI

/// Renders either a version-gated native approval card (F128 / F139 / F221), a read-only fallback card
/// for unimplemented/mismatched-version producers, or a non-approval decision item (other pending).
struct TodoDecisionCardView: View {
    @Environment(AppModel.self) private var app
    let item: OwnerAttentionItem
    let onOpenThread: (String, String?) -> Void

    @State private var showEditFields = false
    @State private var showDetails = false

    private var todo: TodoStore { app.todo }

    var body: some View {
        let knownHandles = app.mentionCats.flatMap { cat -> [String] in
            var out = ["@\(cat.id)"]
            if !cat.handle.isEmpty { out.append(cat.handle) }
            return out
        }
        if let approval = item.decision?.approval,
           let derivation = todo.deriveCard(for: item, nowMs: app.nowMs, knownHandles: knownHandles) {
            if derivation.isVersionFallback {
                fallbackCard(approval: approval, derivation: derivation)
            } else {
                nativeCard(approval: approval, derivation: derivation)
            }
        } else {
            genericNonApprovalCard
        }
    }

    // MARK: - Read-only Fallback Card (unknown producer or cardContractVersion mismatch)

    private func fallbackCard(approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            headerRow(
                badge: producerBadgeLabel(approval.sourceFeatureId),
                catId: approval.requesterCatId,
                title: derivation.title,
                threadId: approval.navigation.threadId ?? item.threadId,
                messageId: approval.navigation.approvalCardRef?.messageId
            )

            // Full lossless original detail text — never truncated or rewritten.
            if let originalText = derivation.originalText, !originalText.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(originalText.keys.sorted(), id: \.self) { key in
                        if let val = originalText[key], !val.isNull {
                            let formatted = formatFallbackValue(val)
                            if !formatted.isEmpty {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(key)
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(Palette.faint)
                                    MarkdownView(text: formatted, fontSize: 13.5, fill: true)
                                }
                            }
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            // Mobile-only fallback notice: zero write buttons on unknown/mismatched contracts.
            HStack(spacing: 6) {
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Palette.muted)
                Text(todo.mobileText("mobile.todo.unsupportedCardNotice"))
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Palette.muted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("todoFallbackNotice-\(approval.proposalId)")
        }
        .padding(14)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("todoFallbackCard-\(approval.proposalId)")
    }

    // MARK: - Native Cards (F128 / F139 / F221)

    @ViewBuilder
    private func nativeCard(approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            headerRow(
                badge: producerBadgeLabel(approval.sourceFeatureId),
                catId: approval.requesterCatId,
                title: derivation.title,
                threadId: approval.navigation.threadId ?? item.threadId,
                messageId: approval.navigation.approvalCardRef?.messageId
            )

            switch derivation.producerId {
            case "F128":
                f128Body(approval: approval, derivation: derivation)
            case "F139":
                f139Body(approval: approval, derivation: derivation)
            case "F221":
                f221Body(approval: approval, derivation: derivation)
            default:
                EmptyView()
            }

            if let notices = derivation.noticeKeys, !notices.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(notices, id: \.self) { noticeKey in
                        Text(todo.t(noticeKey))
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(Palette.warningText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if let receipt = todo.receiptsByItemId[item.id] {
                receiptPill(receipt.text, isError: receipt.isError)
            } else if !derivation.receiptKeys.isEmpty {
                let text = derivation.receiptKeys.map { todo.t($0) }.joined(separator: " · ")
                receiptPill(text, isError: false)
            } else if derivation.mode == "read-only" && derivation.actions.allSatisfy({ !$0.enabled }) {
                Text(todo.t("mailboxV2Copy.unconfirmedRead"))
                    .font(.system(size: 12))
                    .foregroundStyle(Palette.warningText)
            }

            if !derivation.actions.isEmpty && todo.receiptsByItemId[item.id]?.isError != false {
                actionBar(derivation.actions)
            }
        }
        .padding(14)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("todoNativeCard-\(approval.sourceFeatureId)-\(approval.proposalId)")
    }

    // MARK: - F128 Body

    private func f128Body(approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        let proposalId = approval.proposalId
        let reason = derivation.context?["reason"]?.stringValue ?? ""
        let displayMessage = derivation.context?["displayMessage"]?.stringValue ?? ""
        let efforts = derivation.context?["memberEfforts"]?.objectValue ?? [:]

        return VStack(alignment: .leading, spacing: 8) {
            if !reason.isEmpty {
                Text(reason)
                    .font(.system(size: 13.5))
                    .foregroundStyle(Palette.body)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Structured metadata fields matching desktop ProposalCardV2 order.
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(derivation.fields.enumerated()), id: \.offset) { _, field in
                    if field.copyKey == "proposalCardCopy.firstMessage" {
                        EmptyView()
                    } else {
                        f128FieldRow(field, efforts: efforts)
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            if !displayMessage.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(todo.t("proposalCardCopy.firstMessage"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Palette.faint)
                    MarkdownView(text: displayMessage, fontSize: 13.5, fill: true)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(Palette.hairline, lineWidth: 1)
                )
            }

            // Optional F128 local edits (group + pin) when still pending & native.
            if derivation.mode == "native" && derivation.receiptKeys.isEmpty {
                Button {
                    withAnimation(.easeOut(duration: 0.16)) { showEditFields.toggle() }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showEditFields ? "chevron.down" : "slider.horizontal.3")
                            .font(.system(size: 11, weight: .medium))
                        Text(todo.t("proposalCardCopy.group") + " / " + todo.t("proposalCardCopy.pinned"))
                            .font(.system(size: 12, weight: .medium))
                    }
                    .foregroundStyle(Palette.muted)
                }
                .buttonStyle(.plain)

                if showEditFields {
                    f128InlineEditor(proposalId: proposalId, approval: approval)
                }

                // Single-card revision instruction box matching desktop ProposalCardV2.
                if !todo.revisionSentProposalIds.contains(proposalId) {
                    let catName = todo.catDisplayName(approval.requesterCatId, fallbackCats: app.mentionCats)
                    let askPlaceholder = todo.t("proposalCardCopy.askPrefix") + catName + todo.t("proposalCardCopy.askSuffix")
                    let binding = Binding<String>(
                        get: { todo.f128Instructions[proposalId] ?? "" },
                        set: { todo.f128Instructions[proposalId] = $0 }
                    )
                    TextField(askPlaceholder, text: binding, axis: .vertical)
                        .font(.system(size: 13.5))
                        .lineLimit(1...4)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(Palette.hairline, lineWidth: 1)
                        )
                        .accessibilityIdentifier("todoF128RevisionInput-\(proposalId)")
                }
            }
        }
    }

    @ViewBuilder
    private func f128FieldRow(_ field: ApprovalContractField, efforts: [String: JSONValue]) -> some View {
        let label = todo.t(field.copyKey)
        let renderedValue: String = {
            if let valueCopyKey = field.valueCopyKey {
                return todo.t(valueCopyKey)
            }
            switch field.value {
            case .array(let arr):
                let ids = arr.compactMap(\.stringValue)
                if ids.isEmpty, let empty = field.emptyCopyKey { return todo.t(empty) }
                return ids.map { id in
                    let name = todo.catDisplayName(id, fallbackCats: app.mentionCats)
                    if let effort = efforts[id]?.stringValue, !effort.isEmpty {
                        return "\(name) (\(effort))"
                    }
                    return name
                }.joined(separator: todo.language == .en ? ", " : "、")
            case .bool(let b):
                return b ? todo.t("proposalCardCopy.pinned") : "—"
            case .string(let s):
                if field.copyKey == "proposalCardCopy.group" {
                    if s.isEmpty, let empty = field.emptyCopyKey { return todo.t(empty) }
                    if let grp = todo.attentionGroups.first(where: { $0.id == s }), let name = grp.name, !name.isEmpty {
                        return name
                    }
                    return s
                }
                if (s.isEmpty || s == "default"), let empty = field.emptyCopyKey {
                    return todo.t(empty)
                }
                return s
            default:
                if let empty = field.emptyCopyKey { return todo.t(empty) }
                return ShellCopyEvaluator.jsString(field.value)
            }
        }()

        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Palette.faint)
                .frame(minWidth: 52, alignment: .leading)
            Text(renderedValue)
                .font(.system(size: 13))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }

    private func f128InlineEditor(proposalId: String, approval: ApprovalHubItem) -> some View {
        let currentDraft = todo.f128Drafts[proposalId] ?? ThreadApproveDraft()
        let currentPinned = currentDraft.pinned ?? (approval.detail["suggestedPinned"]?.boolValue ?? false)
        let currentGroup = currentDraft.attentionGroupId ?? (approval.detail["suggestedGroupId"]?.stringValue ?? "")

        return VStack(alignment: .leading, spacing: 8) {
            Toggle(isOn: Binding(
                get: { currentPinned },
                set: { next in
                    var d = todo.f128Drafts[proposalId] ?? ThreadApproveDraft()
                    d.pinned = next
                    todo.f128Drafts[proposalId] = d
                }
            )) {
                Text(todo.t("proposalCardCopy.pinned"))
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.ink)
            }
            .tint(Palette.primary)

            if !todo.attentionGroups.isEmpty {
                HStack {
                    Text(todo.t("proposalCardCopy.group"))
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.muted)
                    Spacer()
                    Picker(todo.t("proposalCardCopy.group"), selection: Binding(
                        get: { currentGroup },
                        set: { next in
                            var d = todo.f128Drafts[proposalId] ?? ThreadApproveDraft()
                            d.attentionGroupId = next
                            todo.f128Drafts[proposalId] = d
                        }
                    )) {
                        Text(todo.t("proposalCardCopy.noGroup")).tag("")
                        ForEach(todo.attentionGroups) { grp in
                            Text(grp.name ?? grp.id).tag(grp.id)
                        }
                    }
                    .pickerStyle(.menu)
                }
            }
        }
        .padding(10)
        .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    // MARK: - F139 Schedule Mutation Body

    private func f139Body(approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(derivation.fields.enumerated()), id: \.offset) { _, field in
                    if field.copyKey == "scheduleApprovalCopy.details" {
                        EmptyView()
                    } else {
                        f139FieldRow(field)
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            // Before -> After diff table for update mutations.
            if let changes = derivation.changes, !changes.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(changes.enumerated()), id: \.offset) { _, change in
                        let name = change["name"]?.stringValue ?? ""
                        let before = formatCompactJSON(change["before"])
                        let after = formatCompactJSON(change["after"])
                        VStack(alignment: .leading, spacing: 3) {
                            Text(name)
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(Palette.muted)
                            if !before.isEmpty {
                                Text("− \(before)")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(Palette.criticalText)
                            }
                            Text("+ \(after)")
                                .font(.system(size: 12.5))
                                .foregroundStyle(Palette.successText)
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(Palette.hairline, lineWidth: 1)
                )
            }

            if let detailField = derivation.fields.first(where: { $0.copyKey == "scheduleApprovalCopy.details" }) {
                let desc = detailField.value["description"]?.stringValue ?? ""
                if !desc.isEmpty {
                    Text(desc)
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func f139FieldRow(_ field: ApprovalContractField) -> some View {
        let label = todo.t(field.copyKey)
        let valueText: String = {
            if field.copyKey == "scheduleApprovalCopy.time" {
                return formatScheduleTime(field.value)
            }
            if field.copyKey == "scheduleApprovalCopy.destination" {
                if let tid = field.value.stringValue, !tid.isEmpty {
                    return app.knownConversation(tid)?.title ?? tid
                }
                return todo.t("scheduleApprovalCopy.noDestination")
            }
            if field.copyKey == "scheduleApprovalCopy.state", let enabled = field.value.boolValue {
                return enabled ? todo.t("scheduleApprovalCopy.enabled") : todo.t("scheduleApprovalCopy.paused")
            }
            return formatCompactJSON(field.value)
        }()

        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Palette.faint)
                .frame(minWidth: 58, alignment: .leading)
            Text(valueText.isEmpty ? "—" : valueText)
                .font(.system(size: 13))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }

    private func formatScheduleTime(_ model: JSONValue) -> String {
        let kind = model["kind"]?.stringValue ?? ""
        switch kind {
        case "relative":
            let count = ShellCopyEvaluator.jsString(model["duration"]?["count"])
            let unitKey = model["duration"]?["unitKey"]?.stringValue ?? "minutes"
            let unit = todo.t("scheduleApprovalCopy.\(unitKey)")
            return "\(todo.t("scheduleApprovalCopy.afterApproval")) \(count) \(unit) \(todo.t("scheduleApprovalCopy.later"))"
        case "interval":
            let count = ShellCopyEvaluator.jsString(model["duration"]?["count"])
            let unitKey = model["duration"]?["unitKey"]?.stringValue ?? "minutes"
            let unit = todo.t("scheduleApprovalCopy.\(unitKey)")
            return "\(todo.t("scheduleApprovalCopy.every")) \(count) \(unit)"
        case "once":
            if let fireAt = model["fireAt"]?.int64Value {
                return "\(todo.t("scheduleApprovalCopy.at")) \(TimeText.short(fireAt))"
            }
            return todo.t("scheduleApprovalCopy.at")
        case "cron":
            let day = model["day"]?.stringValue ?? "*"
            let clock = model["clock"]?.stringValue ?? ""
            let tz = model["timezone"]?.stringValue ?? todo.t("scheduleApprovalCopy.localTimezone")
            let dayLabel = day == "*"
                ? todo.t("scheduleApprovalCopy.daily")
                : "\(todo.t("scheduleApprovalCopy.weekday")) \(todo.t("scheduleApprovalCopy.weekdays.\(day)"))"
            return "\(dayLabel) \(clock) · \(tz)"
        default:
            return todo.t("scheduleApprovalCopy.customCron")
        }
    }

    // MARK: - F221 Taste Body

    private func f221Body(approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        let takeaway = derivation.content?["takeaway"]?.stringValue ?? ""
        let quotes = (derivation.content?["quotes"]?.arrayValue ?? []).compactMap(\.stringValue).filter { !$0.isEmpty }
        let correctionReason = derivation.content?["correctionReason"]?.stringValue

        return VStack(alignment: .leading, spacing: 8) {
            if !takeaway.isEmpty {
                Text(takeaway)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !quotes.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(quotes.enumerated()), id: \.offset) { _, q in
                        Text("“\(q)”")
                            .font(.system(size: 13))
                            .foregroundStyle(Palette.body)
                            .padding(.leading, 8)
                            .overlay(alignment: .leading) {
                                Rectangle().fill(Palette.primary.opacity(0.45)).frame(width: 2)
                            }
                    }
                }
            }

            if let correctionReason, !correctionReason.isEmpty {
                Text(correctionReason)
                    .font(.system(size: 12.5))
                    .foregroundStyle(Palette.warningText)
            }

            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(derivation.fields.enumerated()), id: \.offset) { _, field in
                    let label = todo.t(field.copyKey)
                    let val: String = {
                        if field.kind == "copy", let copyKey = field.value.stringValue {
                            return todo.t(copyKey)
                        }
                        return field.value.stringValue ?? ""
                    }()
                    if !val.isEmpty {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(label)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(Palette.faint)
                                .frame(minWidth: 52, alignment: .leading)
                            Text(val)
                                .font(.system(size: 13))
                                .foregroundStyle(Palette.ink)
                            Spacer(minLength: 0)
                        }
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    // MARK: - Generic Non-Approval Decision Card (`other` / review / runtime / collective)

    private var genericNonApprovalCard: some View {
        let kindKey = item.decision?.decisionKindKey ?? "other"
        let badge = todo.t("mailboxV2Copy.nonApprovalKinds.\(kindKey)")
        return VStack(alignment: .leading, spacing: 8) {
            headerRow(
                badge: badge,
                catId: item.catId,
                title: item.ask ?? item.threadTitle ?? badge,
                threadId: item.threadId,
                messageId: nil
            )
            HStack(spacing: 6) {
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 12))
                    .foregroundStyle(Palette.muted)
                Text(todo.mobileText("mobile.todo.unsupportedCardNotice"))
                    .font(.system(size: 12.5))
                    .foregroundStyle(Palette.muted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .padding(14)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Palette.hairline, lineWidth: 1)
        )
    }

    // MARK: - Shared Chrome

    private func headerRow(badge: String, catId: String?, title: String, threadId: String?, messageId: String?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(badge)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Palette.primary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Palette.primarySoft, in: Capsule())

                if let catId, !catId.isEmpty {
                    Text(todo.catDisplayName(catId, fallbackCats: app.mentionCats))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Palette.catNameColor(catId))
                }

                Spacer(minLength: 4)

                if let threadId, !threadId.isEmpty {
                    Button {
                        onOpenThread(threadId, messageId)
                    } label: {
                        Text(todo.t("mailboxV2Copy.openShort"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Palette.muted)
                    }
                    .buttonStyle(.plain)
                }
            }

            Text(title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func actionBar(_ actions: [ApprovalContractAction]) -> some View {
        HStack(spacing: 8) {
            ForEach(actions) { action in
                let isPrimary = action.id == "approve" || action.id == "request-revision"
                Button {
                    Task { await todo.executeCardAction(action, for: item, client: app.client) }
                } label: {
                    Text(todo.t(action.copyKey))
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(isPrimary ? Color.white : Palette.ink)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity)
                        .background(
                            isPrimary ? Palette.primary : Palette.surface2,
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                        .opacity(action.enabled ? 1 : 0.45)
                }
                .buttonStyle(.plain)
                .disabled(!action.enabled)
                .accessibilityIdentifier("todoAction-\(item.decision?.approval?.proposalId ?? item.id)-\(action.id)")
            }
        }
    }

    private func receiptPill(_ text: String, isError: Bool) -> some View {
        HStack(spacing: 6) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .font(.system(size: 12))
                .foregroundStyle(isError ? Palette.critical : Palette.success)
            Text(text)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(isError ? Palette.criticalText : Palette.successText)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(isError ? Palette.criticalSoft : Palette.surface2, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func producerBadgeLabel(_ producerId: String) -> String {
        if let entry = todo.manifest.first(where: { $0.id == producerId }) {
            let label = todo.language == .en ? (entry.badgeLabel ?? entry.label) : (entry.label ?? entry.badgeLabel)
            if let label, !label.isEmpty { return label }
        }
        switch producerId {
        case "F128": return todo.language == .en ? "Thread" : "线程"
        case "F139": return todo.language == .en ? "Schedule" : "定时"
        case "F221": return todo.language == .en ? "Taste" : "品味"
        case "F225": return todo.language == .en ? "Handoff" : "会话"
        case "F231": return todo.language == .en ? "Profile" : "画像"
        case "F260": return todo.language == .en ? "Entity" : "实体"
        case "F266": return todo.language == .en ? "Eval Repair" : "修复"
        case "F276": return todo.language == .en ? "People" : "人物"
        case "F306": return todo.language == .en ? "Runtime" : "运行"
        case "F321": return todo.language == .en ? "Memory correction" : "记忆更正"
        default: return producerId
        }
    }

    private func formatCompactJSON(_ value: JSONValue?) -> String {
        guard let value, !value.isNull else { return "" }
        switch value {
        case .string(let s): return s
        case .bool(let b): return b ? "true" : "false"
        case .number: return ShellCopyEvaluator.jsString(value)
        case .array(let arr): return arr.map { formatCompactJSON($0) }.joined(separator: ", ")
        case .object: return value.canonicalJSONString()
        case .null: return ""
        }
    }

    private func formatFallbackValue(_ value: JSONValue) -> String {
        switch value {
        case .string(let s): return s
        case .bool(let b): return b ? "true" : "false"
        case .number: return ShellCopyEvaluator.jsString(value)
        case .array(let arr):
            return arr.map { formatFallbackValue($0) }.filter { !$0.isEmpty }.joined(separator: "\n")
        case .object:
            return value.canonicalJSONString()
        case .null:
            return ""
        }
    }
}

/// Grouped round card matching desktop `MailboxV2RoundCard`:
/// 2+ cards sharing `approval.round.key` render in one grouped card with per-card expansion,
/// revision diff badges, `Approve all` / `Approve the other N`, and `Tell X what to change on these N…`.
struct TodoRoundCardView: View {
    @Environment(AppModel.self) private var app
    let roundKey: String
    let items: [OwnerAttentionItem]
    let onOpenThread: (String, String?) -> Void

    @State private var expandedCardIds: Set<String> = []

    private var todo: TodoStore { app.todo }

    var body: some View {
        let plan = todo.deriveRound(for: items, roundKey: roundKey)
        let firstCatId = items.first?.decision?.approval?.requesterCatId ?? items.first?.catId
        let catName = todo.catDisplayName(firstCatId, fallbackCats: app.mentionCats)
        let canNativeRound = ApprovalCardVersionGate.canRenderNatively(producerId: plan.producerId, manifest: todo.manifest)

        let titleKey: String = {
            if plan.producerId == "F128" { return "mailboxV2RoundCopy.titleThreads" }
            if plan.producerId == "F139" { return "mailboxV2RoundCopy.titleSchedules" }
            return "mailboxV2RoundCopy.titleCards"
        }()
        let roundTitle = todo.t(titleKey, args: [.string(catName), .int(items.count)])

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(roundTitle)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Palette.ink)
                Spacer(minLength: 4)
                if let threadTitle = items.first?.threadTitle, !threadTitle.isEmpty {
                    Text(threadTitle)
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.faint)
                        .lineLimit(1)
                }
            }

            // Per-card rows in round order, with expandable full native card + revision diff tags.
            VStack(alignment: .leading, spacing: 8) {
                ForEach(items) { item in
                    let approval = item.decision?.approval
                    let isExpanded = expandedCardIds.contains(item.id)
                    let isNew = approval?.round?.replaced != nil
                    let isWaiting = plan.waitingIds.contains(item.id)
                    let changes = plan.changesByItemId.first(where: { $0.id == item.id })?.changes ?? []

                    VStack(alignment: .leading, spacing: 6) {
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                if isExpanded { expandedCardIds.remove(item.id) }
                                else { expandedCardIds.insert(item.id) }
                            }
                        } label: {
                            HStack(alignment: .center, spacing: 8) {
                                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(Palette.faint)
                                Text(approval?.summary ?? item.ask ?? item.id)
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(Palette.ink)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                                Spacer(minLength: 4)
                                if isNew {
                                    Text(todo.t("mailboxV2RoundCopy.newVersion"))
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(Palette.infoText)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Palette.infoSoft, in: Capsule())
                                }
                                if isWaiting {
                                    Text(todo.t("mailboxV2RoundCopy.waitingNew"))
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(Palette.warningText)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Palette.warningSoft, in: Capsule())
                                }
                            }
                        }
                        .buttonStyle(.plain)

                        if !changes.isEmpty {
                            let summary = formatRoundChanges(changes)
                            if !summary.isEmpty {
                                Text("\(todo.t("mailboxV2RoundCopy.changed"))\(summary)")
                                    .font(.system(size: 12))
                                    .foregroundStyle(Palette.infoText)
                                    .padding(.leading, 19)
                            }
                        }

                        if isExpanded {
                            TodoDecisionCardView(item: item, onOpenThread: onOpenThread)
                        }
                    }
                    .padding(10)
                    .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }

            // Round footer: Approve all / Approve the other N + Tell X what to change on these N…
            if canNativeRound {
                VStack(alignment: .leading, spacing: 8) {
                    if plan.askPhase == "sent-unlisted" {
                        Text(todo.t("mailboxV2RoundCopy.waitingNew"))
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(Palette.warningText)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }

                    if let revision = plan.revision {
                        let placeholder = todo.t(revision.copyKey, args: [.string(catName), .int(revision.count)])
                        let binding = Binding<String>(
                            get: { todo.roundInstructions[roundKey] ?? "" },
                            set: { todo.roundInstructions[roundKey] = $0 }
                        )
                        VStack(alignment: .leading, spacing: 8) {
                            TextField(placeholder, text: binding, axis: .vertical)
                                .font(.system(size: 13.5))
                                .lineLimit(1...3)
                                .disabled(revision.inputDisabled)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                                .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(Palette.hairline, lineWidth: 1)
                                )
                                .accessibilityIdentifier("todoRoundRevisionInput-\(roundKey)")

                            if revision.clear != nil || revision.send != nil {
                                HStack(spacing: 8) {
                                    if let clear = revision.clear {
                                        Button {
                                            todo.roundInstructions[roundKey] = ""
                                        } label: {
                                            Text(todo.t(clear.copyKey))
                                                .font(.system(size: 13, weight: .medium))
                                                .foregroundStyle(Palette.body)
                                                .padding(.horizontal, 12)
                                                .padding(.vertical, 7)
                                                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                                .opacity(clear.enabled ? 1 : 0.45)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(!clear.enabled)
                                        .accessibilityIdentifier("todoRoundRevisionClear-\(roundKey)")
                                    }
                                    Spacer()
                                    if let send = revision.send {
                                        Button {
                                            Task { await todo.executeRoundRevision(roundKey: roundKey, items: items, client: app.client) }
                                        } label: {
                                            Text(todo.t(send.copyKey, args: [.string(catName)]))
                                                .font(.system(size: 13, weight: .semibold))
                                                .foregroundStyle(Color.white)
                                                .padding(.horizontal, 14)
                                                .padding(.vertical, 7)
                                                .background(Palette.primary, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                                .opacity(send.enabled ? 1 : 0.45)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(!send.enabled || revision.request == nil)
                                        .accessibilityIdentifier("todoRoundRevisionSend-\(roundKey)")
                                    }
                                }
                            }
                        }
                    }

                    if let approve = plan.approve {
                        let label = todo.t(approve.copyKey, args: approve.parameters.map { .int($0) })
                        Button {
                            Task { await todo.executeRoundApprove(roundKey: roundKey, items: items, client: app.client) }
                        } label: {
                            Text(label)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(Color.white)
                                .padding(.vertical, 10)
                                .frame(maxWidth: .infinity)
                                .background(Palette.primary, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .opacity(approve.enabled ? 1 : 0.5)
                        }
                        .buttonStyle(.plain)
                        .disabled(!approve.enabled)
                        .accessibilityIdentifier("todoRoundApproveAll-\(roundKey)")
                    }
                }
            } else {
                HStack(spacing: 6) {
                    Image(systemName: "desktopcomputer")
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.muted)
                    Text(todo.mobileText("mobile.todo.unsupportedCardNotice"))
                        .font(.system(size: 12.5))
                        .foregroundStyle(Palette.muted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
        .padding(14)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Palette.hairlineStrong, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("todoRoundCard-\(roundKey)")
    }

    private func formatRoundChanges(_ changes: [JSONValue]) -> String {
        var parts: [String] = []
        for change in changes {
            let field = change["field"]?.stringValue ?? ""
            switch field {
            case "preferredCats":
                let added = (change["added"]?.arrayValue ?? []).compactMap(\.stringValue).map { todo.catDisplayName($0, fallbackCats: app.mentionCats) }
                if !added.isEmpty {
                    parts.append(todo.t("mailboxV2RoundCopy.changeCats") + added.joined(separator: todo.language == .en ? ", " : "、"))
                } else {
                    parts.append(todo.t("mailboxV2RoundCopy.changeCats"))
                }
            case "memberEfforts":
                let cat = todo.catDisplayName(change["catId"]?.stringValue, fallbackCats: app.mentionCats)
                let after = change["after"]?.stringValue ?? ""
                parts.append("\(cat) → \(after)")
            case "title":
                parts.append(todo.t("mailboxV2RoundCopy.changeTitle"))
            case "projectPath":
                parts.append(todo.t("mailboxV2RoundCopy.changeProject") + (change["after"]?.stringValue ?? ""))
            case "suggestedGroupId":
                parts.append(todo.t("mailboxV2RoundCopy.changeGroup"))
            case "reportingMode":
                parts.append(todo.t("mailboxV2RoundCopy.changeReporting") + (change["after"]?.stringValue ?? ""))
            case "initialMessage":
                parts.append(todo.t("mailboxV2RoundCopy.changeMessage"))
            default:
                break
            }
        }
        return parts.joined(separator: " · ")
    }
}
