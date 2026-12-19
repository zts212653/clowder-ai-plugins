import CatCafeKit
import SwiftUI

/// Renders either a version-gated native approval card (F128 / F139 / F221 / F225 / F231), a read-only fallback card
/// for unimplemented/mismatched-version producers, or a non-approval decision item (other pending).
struct TodoDecisionCardView: View {
    @Environment(AppModel.self) private var app
    let item: OwnerAttentionItem
    let onOpenThread: (String, String?) -> Void

    @State private var showEditFields = false
    @State private var rejectingHandoff: HandoffRejectionDraft?
    @State private var f139DetailsExpanded: Bool? = nil
    @State private var f221OriginalExpanded: Bool? = nil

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
                title: derivation.content?["titleKey"]?.stringValue.map { todo.t($0) } ?? derivation.title,
                threadId: OriginalApprovalProducer(rawValue: approval.sourceFeatureId) == nil
                    ? (approval.navigation.threadId ?? item.threadId) : (approval.navigation.approvalCardRef?.threadId ?? item.threadId),
                messageId: approval.navigation.approvalCardRef?.messageId
            )

            // Full lossless original detail text — never truncated or rewritten.
            if let originalText = derivation.originalText, !originalText.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    let original = OriginalApprovalProducer(rawValue: approval.sourceFeatureId) != nil
                    if original, let title = originalText["original.title"]?.stringValue, title != derivation.title {
                        Text(verbatim: title).fontWeight(.medium)
                    }
                    if original, let body = originalText["original.bodyMarkdown"]?.stringValue {
                        Text(verbatim: body).font(.system(size: 13.5)).textSelection(.enabled)
                    }
                    if original, let fields = originalText["original.fields"]?.arrayValue {
                        ForEach(Array(fields.enumerated()), id: \.offset) { _, field in
                            fallbackField(field["label"]?.stringValue ?? "", field["value"] ?? field)
                        }
                    }
                    ForEach(approval.detail.keys.sorted(), id: \.self) { key in
                        if let val = approval.detail[key], !val.isNull { fallbackField(key, val) }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let openNotice = todo.noticesByItemId[item.id], !openNotice.isEmpty {
                Text(openNotice)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Palette.warningText)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if let receipt = todo.receiptsByItemId[item.id] {
                receiptPill(receipt.text, isError: receipt.isError, isUnconfirmed: receipt.isUnconfirmed)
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

    // MARK: - Native Cards (F128 / F139 / F221 / F225 / F231)

    @ViewBuilder
    private func nativeCard(approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            headerRow(
                badge: producerBadgeLabel(approval.sourceFeatureId),
                catId: approval.requesterCatId,
                title: derivation.content?["titleKey"]?.stringValue.map { todo.t($0) } ?? derivation.title,
                threadId: OriginalApprovalProducer(rawValue: approval.sourceFeatureId) == nil
                    ? (approval.navigation.threadId ?? item.threadId) : (approval.navigation.approvalCardRef?.threadId ?? item.threadId),
                messageId: approval.navigation.approvalCardRef?.messageId
            )

            switch derivation.producerId {
            case "F128":
                f128Body(approval: approval, derivation: derivation)
            case "F139":
                f139Body(approval: approval, derivation: derivation)
            case "F221":
                f221Body(approval: approval, derivation: derivation)
            case "F225", "F231":
                OriginalApprovalBody(item: item, card: derivation)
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

            if let openNotice = todo.noticesByItemId[item.id], !openNotice.isEmpty {
                Text(openNotice)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Palette.warningText)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if let receipt = todo.receiptsByItemId[item.id] {
                receiptPill(receipt.text, isError: receipt.isError, isUnconfirmed: receipt.isUnconfirmed)
            } else if !derivation.receiptKeys.isEmpty {
                let text = derivation.receiptKeys.map { todo.t($0) }.joined(separator: " · ")
                receiptPill(text, isError: false, isUnconfirmed: false)
            } else if derivation.mode == "read-only" && derivation.actions.allSatisfy({ !$0.enabled }) {
                Text(todo.t("mailboxV2Copy.unconfirmedRead"))
                    .font(.system(size: 12))
                    .foregroundStyle(Palette.warningText)
            }

            if !derivation.actions.isEmpty
                && !todo.decidedItemIds.contains(item.id)
                && todo.receiptsByItemId[item.id]?.isUnconfirmed != true {
                actionBar(derivation.actions)
            }
        }
        .sheet(item: $rejectingHandoff, onDismiss: { todo.setEditing(item.id, editing: false) }) { presented in
            HandoffFeedbackSheet(draft: presented)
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

            // F128 local edits (project / memberEfforts / group / pin) when still pending & native.
            if derivation.mode == "native" && derivation.receiptKeys.isEmpty {
                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        showEditFields.toggle()
                        let hasInstruction = !(todo.f128Instructions[proposalId] ?? "")
                            .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        todo.setEditing(item.id, editing: showEditFields || hasInstruction)
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showEditFields ? "chevron.down" : "slider.horizontal.3")
                            .font(.system(size: 11, weight: .medium))
                        Text("\(todo.t("proposalCardCopy.edit")) · \(todo.t("proposalCardCopy.project")) / \(todo.t("proposalCardCopy.group")) / \(todo.t("proposalCardCopy.pinned"))")
                            .font(.system(size: 12, weight: .medium))
                    }
                    .foregroundStyle(Palette.muted)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("todoF128EditToggle-\(proposalId)")

                if showEditFields {
                    f128InlineEditor(proposalId: proposalId, approval: approval, derivation: derivation)
                }

                // Single-card revision instruction box matching desktop ProposalCardV2.
                if !todo.revisionSentProposalIds.contains(proposalId) {
                    let catName = todo.catDisplayName(approval.requesterCatId, fallbackCats: app.mentionCats)
                    let askPlaceholder = todo.t("proposalCardCopy.askPrefix") + catName + todo.t("proposalCardCopy.askSuffix")
                    let revisionDisabled = todo.writingItemIds.contains(item.id)
                        || todo.revisionSendingProposalIds.contains(proposalId)
                    let binding = Binding<String>(
                        get: { todo.f128Instructions[proposalId] ?? "" },
                        set: { next in
                            guard !todo.writingItemIds.contains(item.id),
                                  !todo.revisionSendingProposalIds.contains(proposalId)
                            else { return }
                            todo.f128Instructions[proposalId] = next
                            let hasInstruction = !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            todo.setEditing(item.id, editing: showEditFields || hasInstruction)
                        }
                    )
                    TextField(askPlaceholder, text: binding, axis: .vertical)
                        .font(.system(size: 13.5))
                        .lineLimit(1...4)
                        .disabled(revisionDisabled)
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

    private func f128InlineEditor(proposalId: String, approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        let currentDraft = todo.f128Drafts[proposalId] ?? ThreadApproveDraft()
        let baseProject = approval.detail["projectPath"]?.stringValue ?? ""
        let currentProject = currentDraft.projectPath ?? baseProject
        let currentPinned = currentDraft.pinned ?? (approval.detail["suggestedPinned"]?.boolValue ?? false)
        let currentGroup = currentDraft.attentionGroupId ?? (approval.detail["suggestedGroupId"]?.stringValue ?? "")

        let knownProjects: [String] = {
            var seen = Set<String>()
            var out: [String] = []
            func add(_ raw: String?) {
                guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty, s != "default", !seen.contains(s) else { return }
                seen.insert(s)
                out.append(s)
            }
            add(baseProject)
            add(currentProject)
            for item in todo.snapshot?.items ?? [] {
                add(item.decision?.approval?.detail["projectPath"]?.stringValue)
            }
            return out
        }()

        let assignedIds: [String] = {
            if let field = derivation.fields.first(where: { $0.copyKey == "proposalCardCopy.assigned" }),
               case .array(let arr) = field.value {
                return arr.compactMap(\.stringValue).filter { !$0.isEmpty }
            }
            return (approval.detail["preferredCats"]?.arrayValue ?? []).compactMap(\.stringValue).filter { !$0.isEmpty }
        }()
        let baseEfforts: [String: String] = {
            var out: [String: String] = [:]
            if let obj = derivation.context?["memberEfforts"]?.objectValue {
                for (k, v) in obj {
                    if let s = v.stringValue, !s.isEmpty { out[k] = s }
                }
            }
            return out
        }()
        let activeEfforts = currentDraft.memberEfforts ?? baseEfforts
        let hasPersistent = activeEfforts.values.contains("persistent")

        return VStack(alignment: .leading, spacing: 10) {
            // Project path selector + manual override (matches desktop ProposalCardV2 project editor).
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(todo.t("proposalCardCopy.project"))
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.muted)
                    Spacer()
                    Picker(todo.t("proposalCardCopy.project"), selection: Binding<String>(
                        get: { currentProject.isEmpty || currentProject == "default" ? "default" : currentProject },
                        set: { next in
                            var d = todo.f128Drafts[proposalId] ?? ThreadApproveDraft()
                            d.projectPath = (next == "default") ? "" : next
                            todo.f128Drafts[proposalId] = d
                        }
                    )) {
                        Text(todo.t("proposalCardCopy.unclassified")).tag("default")
                        ForEach(knownProjects, id: \.self) { path in
                            let label = path.split(separator: "/").last.map(String.init) ?? path
                            Text(label).tag(path)
                        }
                    }
                    .pickerStyle(.menu)
                    .accessibilityIdentifier("todoF128ProjectPicker-\(proposalId)")
                }

                TextField(
                    todo.t("proposalCardCopy.projectEdit"),
                    text: Binding<String>(
                        get: { currentProject == "default" ? "" : currentProject },
                        set: { next in
                            var d = todo.f128Drafts[proposalId] ?? ThreadApproveDraft()
                            d.projectPath = next
                            todo.f128Drafts[proposalId] = d
                        }
                    )
                )
                .font(.system(size: 12.5))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(Palette.hairline, lineWidth: 1)
                )
                .accessibilityIdentifier("todoF128ProjectField-\(proposalId)")
            }

            // Per-member reasoning effort selector (matches desktop MemberEffortSelect).
            let effortRows = assignedIds.filter { catId in
                todo.catsMetadata.first(where: { $0.id == catId })?.effortOptions != nil
                    || !(activeEfforts[catId] ?? "").isEmpty
            }
            if !effortRows.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(todo.t("effortCopy.title"))
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(Palette.muted)
                    ForEach(effortRows, id: \.self) { catId in
                        let catMeta = todo.catsMetadata.first(where: { $0.id == catId })
                        let catName = todo.catDisplayName(catId, fallbackCats: app.mentionCats)
                        let effortInfo = catMeta?.effortOptions
                        let options = effortInfo?.options ?? []
                        let inherited = effortInfo?.inherited ?? ""
                        let current = activeEfforts[catId] ?? ""
                        HStack(spacing: 8) {
                            Text(catName)
                                .font(.system(size: 13))
                                .foregroundStyle(Palette.ink)
                                .lineLimit(1)
                            Spacer()
                            Picker(todo.t("effortCopy.label", args: [.string(catName)]), selection: Binding<String>(
                                get: { current },
                                set: { next in
                                    var d = todo.f128Drafts[proposalId] ?? ThreadApproveDraft()
                                    var updated = d.memberEfforts ?? baseEfforts
                                    if options.contains(next) {
                                        updated[catId] = next
                                    } else {
                                        updated.removeValue(forKey: catId)
                                    }
                                    d.memberEfforts = updated
                                    todo.f128Drafts[proposalId] = d
                                }
                            )) {
                                Text(todo.t("effortCopy.shortDefault", args: [.string(inherited)])).tag("")
                                if !current.isEmpty && !options.contains(current) {
                                    Text(todo.t("effortCopy.unsupported", args: [.string(current)])).tag(current)
                                }
                                ForEach(options, id: \.self) { opt in
                                    Text(opt == "persistent" ? todo.t("effortCopy.persistent") : opt).tag(opt)
                                }
                            }
                            .pickerStyle(.menu)
                            .accessibilityIdentifier("todoF128Effort-\(proposalId)-\(catId)")
                        }
                    }
                    if hasPersistent {
                        Text(todo.t("effortCopy.persistentHelp"))
                            .font(.system(size: 11.5))
                            .foregroundStyle(Palette.faint)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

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
                    .accessibilityIdentifier("todoF128GroupPicker-\(proposalId)")
                }
            }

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
            .accessibilityIdentifier("todoF128PinToggle-\(proposalId)")
        }
        .padding(10)
        .background(Palette.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    // MARK: - F139 Schedule Mutation Body

    private func f139Body(approval: ApprovalHubItem, derivation: ApprovalCardDerivation) -> some View {
        let mutationKind = approval.detail["mutationKind"]?.stringValue
            ?? (derivation.fields.first?.copyKey.split(separator: ".").last.map(String.init))
            ?? "create"
        let reasonKey = "scheduleApprovalCopy.\(mutationKind)Reason"
        let timeField = derivation.fields.first(where: { $0.copyKey == "scheduleApprovalCopy.time" })
        let isCustomCron = timeField?.value["kind"]?.stringValue == "custom-cron"
        let detailField = derivation.fields.first(where: { $0.copyKey == "scheduleApprovalCopy.details" })
        let desc = detailField?.value["description"]?.stringValue ?? ""
        let trigger = detailField?.value["trigger"]
        let paramsObj = detailField?.value["params"]?.objectValue ?? [:]
        let hasDetails = !desc.isEmpty || (trigger != nil && trigger?.isNull != true) || !paramsObj.isEmpty
        let detailsOpen = f139DetailsExpanded ?? isCustomCron

        return VStack(alignment: .leading, spacing: 8) {
            if derivation.receiptKeys.isEmpty && todo.copyStore.hasKey(reasonKey) {
                Text(todo.t(reasonKey))
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.body)
                    .fixedSize(horizontal: false, vertical: true)
            }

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
                        let before = formatScheduleParamValue(name: name, value: change["before"])
                        let after = formatScheduleParamValue(name: name, value: change["after"])
                        VStack(alignment: .leading, spacing: 3) {
                            Text(name)
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(Palette.muted)
                            if !before.isEmpty {
                                Text("\(todo.t("scheduleApprovalCopy.before"))：\(before)")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(Palette.criticalText)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Text("\(todo.t("scheduleApprovalCopy.after"))：\(after)")
                                .font(.system(size: 12.5))
                                .foregroundStyle(Palette.successText)
                                .fixedSize(horizontal: false, vertical: true)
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

            // Full schedule details matching desktop ScheduleApprovalBody (<details>):
            // description + cron expression & timezone + every task param.
            if hasDetails {
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        withAnimation(.easeOut(duration: 0.16)) {
                            f139DetailsExpanded = !detailsOpen
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: detailsOpen ? "chevron.down" : "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Palette.faint)
                            Text(todo.t("scheduleApprovalCopy.details"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Palette.ink)
                            Spacer()
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("todoF139DetailsToggle-\(approval.proposalId)")

                    if detailsOpen {
                        VStack(alignment: .leading, spacing: 6) {
                            if !desc.isEmpty {
                                Text(desc)
                                    .font(.system(size: 13))
                                    .foregroundStyle(Palette.body)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            if let trigger, trigger["type"]?.stringValue == "cron" {
                                let expr = trigger["expression"]?.stringValue ?? ""
                                let tz = trigger["timezone"]?.stringValue ?? todo.t("scheduleApprovalCopy.localTimezone")
                                HStack(alignment: .firstTextBaseline, spacing: 6) {
                                    Text("\(todo.t("scheduleApprovalCopy.cron"))：")
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundStyle(Palette.faint)
                                    Text("\(expr) · \(tz)")
                                        .font(.system(size: 12.5, design: .monospaced))
                                        .foregroundStyle(Palette.ink)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .accessibilityElement(children: .combine)
                                .accessibilityIdentifier("todoF139CronLine-\(approval.proposalId)")
                            }
                            if !paramsObj.isEmpty {
                                ForEach(paramsObj.keys.sorted(), id: \.self) { paramName in
                                    let formatted = formatScheduleParamValue(name: paramName, value: paramsObj[paramName])
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(paramName)
                                            .font(.system(size: 11.5, weight: .medium))
                                            .foregroundStyle(Palette.faint)
                                        Text(formatted.isEmpty ? "—" : formatted)
                                            .font(.system(size: 13))
                                            .foregroundStyle(Palette.ink)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                            }
                        }
                        .padding(.top, 2)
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
        }
    }

    private func formatScheduleParamValue(name: String, value: JSONValue?) -> String {
        guard let value, !value.isNull else { return "" }
        if case .string(let s) = value {
            let lower = name.lowercased()
            if lower.contains("thread"), let title = app.knownConversation(s)?.title, !title.isEmpty {
                return title
            }
            if lower == "catid" || lower.hasSuffix("catid") {
                return todo.catDisplayName(s, fallbackCats: app.mentionCats)
            }
            return s
        }
        return formatCompactJSON(value)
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
        let originalOpen = derivation.content?["originalOpen"]?.boolValue ?? false
        let isOriginalExpanded = f221OriginalExpanded ?? originalOpen
        let rawCorrectionReason = derivation.content?["correctionReason"]?.stringValue
        let localizedCorrectionReason: String? = rawCorrectionReason.map { code in
            let key = "domainApprovalCopy.corrections.\(code)"
            return todo.copyStore.hasKey(key) ? todo.t(key) : todo.t("domainApprovalCopy.unknown")
        }
        let patchObj = derivation.content?["patch"]?.objectValue
        let patchRows: [(label: String?, value: String)] = {
            guard let patchObj else { return [] }
            let ordered = ["takeaway", "scene", "quotes", "tags", "dimension"]
            var rows: [(String?, String)] = []
            for key in ordered {
                guard let rawVal = patchObj[key], !rawVal.isNull else { continue }
                let formatted: String
                if case .array(let arr) = rawVal {
                    formatted = arr.compactMap(\.stringValue).filter { !$0.isEmpty }.joined(separator: "\n\n")
                } else if key == "dimension", let dim = rawVal.stringValue {
                    let dimKey = "domainApprovalCopy.dimensions.\(dim)"
                    formatted = todo.copyStore.hasKey(dimKey) ? todo.t(dimKey) : dim
                } else {
                    formatted = rawVal.stringValue ?? formatCompactJSON(rawVal)
                }
                guard !formatted.isEmpty else { continue }
                let labelKey = "domainApprovalCopy.\(key)"
                let label = todo.copyStore.hasKey(labelKey) ? todo.t(labelKey) : nil
                rows.append((label, formatted))
            }
            return rows
        }()
        let hasOriginalSection = !quotes.isEmpty || localizedCorrectionReason != nil || !patchRows.isEmpty

        return VStack(alignment: .leading, spacing: 8) {
            if !takeaway.isEmpty {
                Text(takeaway)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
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
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                        }
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            // Collapsible original quote + localized correction reason + patch (respects `originalOpen` for sensitive privacy).
            if hasOriginalSection {
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        withAnimation(.easeOut(duration: 0.16)) {
                            f221OriginalExpanded = !isOriginalExpanded
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: isOriginalExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Palette.faint)
                            Text(todo.t("domainApprovalCopy.original"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Palette.ink)
                            Spacer()
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("todoF221OriginalToggle-\(approval.proposalId)")

                    if isOriginalExpanded {
                        VStack(alignment: .leading, spacing: 6) {
                            if !quotes.isEmpty {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(quotes.enumerated()), id: \.offset) { _, q in
                                        Text("“\(q)”")
                                            .font(.system(size: 13))
                                            .foregroundStyle(Palette.body)
                                            .fixedSize(horizontal: false, vertical: true)
                                            .padding(.leading, 8)
                                            .overlay(alignment: .leading) {
                                                Rectangle().fill(Palette.primary.opacity(0.45)).frame(width: 2)
                                            }
                                    }
                                }
                            }

                            if let reasonText = localizedCorrectionReason, !reasonText.isEmpty {
                                Text(reasonText)
                                    .font(.system(size: 12.5, weight: .medium))
                                    .foregroundStyle(Palette.warningText)
                                    .fixedSize(horizontal: false, vertical: true)
                            }

                            if !patchRows.isEmpty {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(patchRows.enumerated()), id: \.offset) { _, row in
                                        VStack(alignment: .leading, spacing: 2) {
                                            if let label = row.label {
                                                Text(label)
                                                    .font(.system(size: 11.5, weight: .medium))
                                                    .foregroundStyle(Palette.faint)
                                            }
                                            Text(row.value)
                                                .font(.system(size: 13))
                                                .foregroundStyle(Palette.ink)
                                                .fixedSize(horizontal: false, vertical: true)
                                        }
                                    }
                                }
                                .padding(.top, 2)
                            }
                        }
                        .padding(.top, 2)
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
        }
    }

    // MARK: - Generic Non-Approval Decision Card (`other` / review / runtime / collective)

    private var genericNonApprovalCard: some View {
        let decision = item.decision
        let kindKey = decision?.decisionKindKey ?? "other"
        let badge = todo.t("mailboxV2Copy.nonApprovalKinds.\(kindKey)")
        // Use the full untruncated `decision.summary` (host clips `item.ask` to 80 chars).
        let fullSummary = decision?.fullSummary ?? item.ask ?? item.threadTitle ?? badge
        let work = decision?.workDetail
        let recommendation: String? = {
            if let sysKey = work?.systemRecommendationKey, todo.copyStore.hasKey(sysKey) {
                return todo.t(sysKey)
            }
            return work?.recommendation
        }()
        let runtimePrompt: String? = {
            let src = decision?.runtimeInteraction ?? decision?.choiceRequest
            return src?["prompt"]?.stringValue
                ?? src?["question"]?.stringValue
                ?? src?["description"]?.stringValue
        }()
        let projectAttentionTitle = decision?.collectiveProjectAttention?["projectTitle"]?.stringValue
        let accountabilityProject = decision?.collectiveAccountabilityRequest?["projectTitle"]?.stringValue
        let accountabilityRequester = decision?.collectiveAccountabilityRequest?["requestedByDisplayName"]?.stringValue

        return VStack(alignment: .leading, spacing: 8) {
            headerRow(
                badge: badge,
                catId: item.catId ?? work?.ownerCatId,
                title: fullSummary,
                threadId: item.threadId,
                messageId: nil
            )

            if let projectAttentionTitle, !projectAttentionTitle.isEmpty {
                detailLine(label: todo.t("mailboxEntryCopy.accountabilityProject"), value: projectAttentionTitle)
            }
            if let accountabilityProject, !accountabilityProject.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    detailLine(label: todo.t("mailboxEntryCopy.accountabilityProject"), value: accountabilityProject)
                    if let accountabilityRequester, !accountabilityRequester.isEmpty {
                        detailLine(label: todo.t("mailboxEntryCopy.accountabilityRequester"), value: accountabilityRequester)
                    }
                    Text(todo.t("mailboxEntryCopy.accountabilityHint"))
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let runtimePrompt, !runtimePrompt.isEmpty, runtimePrompt != fullSummary {
                MarkdownView(text: runtimePrompt, fontSize: 13.5, fill: true)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            if let work, !work.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    if let title = work.workTitle, title != fullSummary {
                        Text(title)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(Palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let recommendation, !recommendation.isEmpty {
                        detailLine(label: todo.t("mailboxEntryCopy.suggestion"), value: recommendation)
                    }
                    if let goal = work.goal, !goal.isEmpty {
                        detailLine(label: todo.t("mailboxEntryCopy.goal"), value: goal)
                    }
                    if work.hasPreparedWork {
                        detailLine(label: todo.t("mailboxEntryCopy.artwork"), value: todo.t("mailboxEntryCopy.artwork"))
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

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

    private func detailLine(label: String, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text("\(label)：")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Palette.faint)
            Text(value)
                .font(.system(size: 13))
                .foregroundStyle(Palette.body)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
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
                    if item.decision?.approval?.sourceFeatureId == "F225" && action.id == "reject" {
                        guard let draft = todo.handoffRejection(for: item) else { return }
                        todo.setEditing(item.id, editing: true)
                        rejectingHandoff = draft
                    } else {
                        Task { await todo.executeCardAction(action, for: item, client: app.client) }
                    }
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

    private func receiptPill(_ text: String, isError: Bool, isUnconfirmed: Bool) -> some View {
        HStack(spacing: 6) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .font(.system(size: 12))
                .foregroundStyle(isError ? Palette.critical : Palette.success)
            Text(text)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(isError ? Palette.criticalText : Palette.successText)
                .fixedSize(horizontal: false, vertical: true)
            if isUnconfirmed {
                Spacer(minLength: 4)
                Button {
                    Task { await todo.rereadItem(item.id, client: app.client) }
                } label: {
                    Text(todo.t("mailboxV2Copy.reread"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Palette.primary)
                        .opacity(todo.rereadingItemIds.contains(item.id) ? 0.45 : 1)
                }
                .buttonStyle(.plain)
                .disabled(todo.rereadingItemIds.contains(item.id))
                .accessibilityIdentifier("todoReread-\(item.id)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(isError ? Palette.criticalSoft : Palette.surface2, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func producerBadgeLabel(_ producerId: String) -> String {
        if OriginalApprovalProducer(rawValue: producerId) != nil {
            return todo.t("originalApprovalCopy.kind.\(producerId)")
        }
        if let entry = todo.manifest.first(where: { $0.id == producerId }) {
            let label = todo.language == .en ? (entry.badgeLabel ?? entry.label) : (entry.label ?? entry.badgeLabel)
            if let label, !label.isEmpty { return label }
        }
        switch producerId {
        case "F128": return todo.language == .en ? "Thread" : "线程"
        case "F139": return todo.language == .en ? "Schedule" : "定时"
        case "F221": return todo.language == .en ? "Taste" : "品味"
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

    @ViewBuilder private func fallbackField(_ label: String, _ value: JSONValue) -> some View {
        let text = formatFallbackValue(value)
        if !text.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                if !label.isEmpty {
                    Text(verbatim: label)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Palette.faint)
                }
                MarkdownView(text: text, fontSize: 13.5, fill: true)
            }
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
        let plan = todo.deriveRound(for: items, roundKey: roundKey, nowMs: app.nowMs)
        let firstCatId = items.first?.decision?.approval?.requesterCatId ?? items.first?.catId
        let catName = todo.catDisplayName(firstCatId, fallbackCats: app.mentionCats)
        let hasVerifiedActionable = plan.approve != nil || plan.revision != nil || !plan.waitingIds.isEmpty
        let canNativeRound = ApprovalCardVersionGate.canRenderNatively(producerId: plan.producerId, manifest: todo.manifest) && hasVerifiedActionable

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
                            set: { next in
                                guard !revision.inputDisabled else { return }
                                todo.roundInstructions[roundKey] = next
                            }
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
