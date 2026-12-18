import CatCafeKit
import SwiftUI

/// Sheet opened from a conversation's `⋯` menu (`这条线里的任务`).
/// Lists tasks associated with the conversation; tapping a task closes the sheet and pushes `TaskDetailView`.
struct ConversationTasksSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    let conversationId: String
    let conversationTitle: String
    let onSelect: (TaskSummary) -> Void

    @State private var tasks: [TaskSummary] = []
    @State private var loading = true
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Group {
                if loading && tasks.isEmpty {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("正在读取任务…")
                            .font(Fonts.rowSub)
                            .foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let errorMessage, tasks.isEmpty {
                    VStack(spacing: 10) {
                        Text(errorMessage)
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                        Button("再试一次") {
                            Task { await load() }
                        }
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Palette.primary)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(Palette.primarySoft, in: Capsule())
                        .buttonStyle(.plain)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if tasks.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "checklist")
                            .font(.system(size: 26))
                            .foregroundStyle(Palette.faint)
                        Text("这条对话里还没有任务")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(Palette.ink)
                        Text("当你在对话里把一件事交给猫猫做，这里会列出每件事的进度和做出来的东西。")
                            .font(.system(size: 13.5))
                            .foregroundStyle(Palette.muted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 28)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        VStack(spacing: 10) {
                            ForEach(tasks) { task in
                                Button {
                                    onSelect(task)
                                } label: {
                                    TaskSummaryRow(task: task)
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("taskRow-\(task.id)")
                            }
                        }
                        .padding(16)
                    }
                    .refreshable { await load() }
                }
            }
            .background(Palette.surface1.ignoresSafeArea())
            .navigationTitle("这条线里的任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                        .accessibilityIdentifier("tasksSheetDone")
                }
            }
            .task { await load() }
        }
    }

    private func load() async {
        guard let client = app.client else { return }
        loading = true
        errorMessage = nil
        defer { loading = false }
        do {
            let list = try await client.conversationTasks(conversationId)
            guard app.isCurrent(client) else { return }
            tasks = list
        } catch is CancellationError {
            return
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            errorMessage = "没能读取任务列表：\(AppModel.describe(error))"
        }
    }
}

private struct TaskSummaryRow: View {
    let task: TaskSummary

    var body: some View {
        HStack(alignment: .top, spacing: 11) {
            TaskStatusIndicator(status: task.status)
                .padding(.top, 3)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(task.title)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    TaskStatusPill(status: task.status, label: task.statusLabel)
                }

                if !task.plan.isEmpty {
                    Text(task.plan)
                        .font(.system(size: 13.5))
                        .foregroundStyle(Palette.muted)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                HStack(spacing: 6) {
                    if let cat = task.ownerCat {
                        AvatarView(cat: cat, size: 15, ring: false)
                    }
                    if !task.targetThreadTitle.isEmpty {
                        Text(task.targetThreadTitle)
                    }
                    if task.updatedAt > 0 {
                        if !task.targetThreadTitle.isEmpty { Text("·") }
                        Text(TimeText.short(task.updatedAt))
                    }
                }
                .font(.system(size: 12))
                .foregroundStyle(Palette.faint)
            }

            Image(systemName: "chevron.right")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(Palette.faint)
                .padding(.top, 6)
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(task.status == .awaitingReview ? Palette.amberBorder : Palette.hairline)
        )
    }
}

// MARK: - v6 Screen 6: Task Detail View

/// v6 Screen 6: dedicated Task Page showing title, plan, status line, collapsible steps
/// (folding earlier steps when awaiting review), produced works («做出来的»), accept action,
/// `⋯` menu (rename, view child conversation, stop with confirmation), and a bottom bar with
/// a jump-to-chat bubble + shared `ComposerBar` replying into the execution thread.
struct TaskDetailView: View {
    @Environment(AppModel.self) private var app
    let taskId: String
    var initialTitle: String? = nil

    @State private var detail: TaskDetail?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var earlierStepsExpanded = false
    @State private var remainingStepsExpanded = false

    @State private var showRenameAlert = false
    @State private var renameText = ""
    @State private var showStopConfirm = false
    @State private var acting = false
    @State private var acceptAttempt = EntrustedDecisionAttempt()
    @State private var stopAttempt = EntrustedDecisionAttempt()
    @State private var toast: String?
    @FocusState private var composerFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            OfflineBar()
            if loading && detail == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("正在读取任务…")
                        .font(Fonts.rowSub)
                        .foregroundStyle(Palette.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMessage, detail == nil {
                VStack(spacing: 12) {
                    Text(errorMessage)
                        .font(.system(size: 14))
                        .foregroundStyle(Palette.muted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    Button("再试一次") {
                        Task { await load() }
                    }
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Palette.primary)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(Palette.primarySoft, in: Capsule())
                    .buttonStyle(.plain)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let task = detail {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        headerSection(task)
                        if task.status != .done && task.status != .cancelled, let blocker = task.blocker, !blocker.isEmpty {
                            blockerCard(blocker)
                        }
                        if !task.steps.isEmpty {
                            stepsSection(task)
                        }
                        if !task.works.isEmpty {
                            producedWorksSection(task)
                        }
                        if !task.threadWorks.isEmpty {
                            threadWorksSection(task)
                        }
                        if task.canAccept {
                            acceptActionSection(task)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .padding(.bottom, 28)
                }
                .refreshable { await load() }
            }
        }
        .background(Palette.surface1.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let task = detail, !task.targetThreadId.isEmpty {
                TaskBottomComposerStrip(
                    targetThreadId: task.targetThreadId,
                    targetThreadTitle: task.targetThreadTitle,
                    focused: $composerFocused,
                    onOpenThread: {
                        composerFocused = false
                        app.open(conversationId: task.targetThreadId, title: task.targetThreadTitle)
                    },
                    onSent: {
                        toast = "已发给「\(task.targetThreadTitle.isEmpty ? "对话" : task.targetThreadTitle)」"
                    },
                    onNotice: { notice in
                        toast = notice
                    }
                )
            }
        }
        .navigationTitle("任务")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarRole(.editor)
        .toolbar(.visible, for: .navigationBar)
        .toolbarBackground(Palette.surface1, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                taskMenuButton
            }
        }
        .alert("重命名任务", isPresented: $showRenameAlert) {
            TextField("新名字", text: $renameText)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let next = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !next.isEmpty else { return }
                Task { await performRename(title: next) }
            }
        }
        .confirmationDialog(
            detail?.stopAction == .cancelWait ? "取消当前等待？" : "停下这件事？",
            isPresented: $showStopConfirm,
            titleVisibility: .visible
        ) {
            Button(detail?.stopAction == .cancelWait ? "取消等待" : "停下这件事", role: .destructive) {
                Task { await performStop() }
            }
            Button("继续做", role: .cancel) {}
        } message: {
            Text(
                detail?.stopAction == .cancelWait
                    ? "会取消这项任务当前的外部等待，任务本身不会被标为已完成。"
                    : "会取消这项托付并尝试停下正在执行的动作。"
            )
        }
        .toast($toast)
        .task(id: taskId) { await load() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("taskDetail")
    }

    // MARK: Sections

    private func headerSection(_ task: TaskDetail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(task.title)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                TaskStatusPill(status: task.status, label: task.statusLabel)
                if let cat = task.ownerCat {
                    AvatarView(cat: cat, size: 18, ring: false)
                }
                Text(statusMetaLine(task))
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.muted)
                    .lineLimit(1)
            }

            if !task.plan.isEmpty {
                Text(task.plan)
                    .font(.system(size: 15))
                    .foregroundStyle(Palette.body)
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 2)
            }
        }
    }

    private func statusMetaLine(_ task: TaskDetail) -> String {
        var parts: [String] = []
        if !task.targetThreadTitle.isEmpty {
            parts.append(task.status == .doing ? "\(task.targetThreadTitle)在做" : task.targetThreadTitle)
        }
        if task.updatedAt > 0 {
            parts.append("\(TimeText.short(task.updatedAt))更新")
        }
        return parts.joined(separator: " · ")
    }

    private func blockerCard(_ blocker: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "hand.raised.fill")
                .font(.system(size: 14))
                .foregroundStyle(Palette.waitingDot)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text("需要你确认")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Palette.waitingLabel)
                Text(blocker)
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.ink)
                    .lineSpacing(3)
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.amberSoft, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).strokeBorder(Palette.amberBorder))
    }

    private func stepsSection(_ task: TaskDetail) -> some View {
        let steps = task.steps
        // Duet-aligned awaiting-review pattern: fold earlier done steps so the owner's eye lands on what to verify now.
        let foldEarlier = task.status == .awaitingReview && steps.count >= 3
        let earlierSteps = foldEarlier ? Array(steps.dropLast(1)) : []
        let highlightedSteps = foldEarlier ? Array(steps.suffix(1)) : steps

        // While doing, fold long tail of future todo steps behind "还有 N 步 ›".
        let todoSteps = !foldEarlier ? steps.filter { $0.status == .todo } : []
        let foldTodoTail = !foldEarlier && todoSteps.count > 2
        let visibleNonFolded: [TaskStep] = {
            guard foldTodoTail else { return highlightedSteps }
            var shownTodos = 0
            return highlightedSteps.filter { step in
                if step.status != .todo { return true }
                shownTodos += 1
                return shownTodos <= 1
            }
        }()
        let hiddenTodoCount = foldTodoTail ? max(0, todoSteps.count - 1) : 0

        return VStack(alignment: .leading, spacing: 8) {
            Text("进度")
                .font(Fonts.section)
                .foregroundStyle(Palette.muted)
                .padding(.horizontal, 4)

            VStack(alignment: .leading, spacing: 0) {
                if foldEarlier && !earlierSteps.isEmpty {
                    Button {
                        withAnimation(.easeOut(duration: 0.18)) { earlierStepsExpanded.toggle() }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: earlierStepsExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Palette.faint)
                            Text("较早的 \(earlierSteps.count) 个步骤")
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(Palette.muted)
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("taskToggleEarlierSteps")

                    if earlierStepsExpanded {
                        ForEach(Array(earlierSteps.enumerated()), id: \.offset) { _, step in
                            Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, 38)
                            TaskStepRow(step: step, emphasized: false)
                        }
                    }

                    Rectangle().fill(Palette.hairline).frame(height: 1)
                }

                let isTerminal = task.status == .done || task.status == .cancelled
                let isAwaitingReview = task.status == .awaitingReview
                let shownList = remainingStepsExpanded ? highlightedSteps : visibleNonFolded
                ForEach(Array(shownList.enumerated()), id: \.offset) { idx, step in
                    if idx > 0 {
                        Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, 38)
                    }
                    TaskStepRow(
                        step: step,
                        emphasized: !isTerminal && (foldEarlier || step.status == .doing),
                        isTerminal: isTerminal,
                        isAwaitingReview: isAwaitingReview
                    )
                }

                if hiddenTodoCount > 0 && !remainingStepsExpanded {
                    Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, 38)
                    Button {
                        withAnimation(.easeOut(duration: 0.18)) { remainingStepsExpanded = true }
                    } label: {
                        HStack(spacing: 6) {
                            Text("还有 \(hiddenTodoCount) 步")
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(Palette.muted)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Palette.faint)
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous).strokeBorder(Palette.hairline))
        }
    }

    private func producedWorksSection(_ task: TaskDetail) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("做出来的")
                .font(Fonts.section)
                .foregroundStyle(Palette.muted)
                .padding(.horizontal, 4)

            VStack(spacing: 8) {
                ForEach(task.works) { work in
                    WorkCardView(
                        title: work.title,
                        kind: work.kind,
                        revision: work.ownerRevision,
                        coverSrc: work.coverSrc,
                        subtitleExtra: work.updatedAt > 0 ? TimeText.short(work.updatedAt) : nil,
                        accessibilityId: "taskWork-\(work.contentRef)"
                    ) {
                        composerFocused = false
                        app.openWork(work)
                    }
                }
            }
        }
    }

    private func threadWorksSection(_ task: TaskDetail) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text("这条对话里的其它作品")
                    .font(Fonts.section)
                    .foregroundStyle(Palette.muted)
                Text("来自同一条执行线，暂未明确归属本任务")
                    .font(.system(size: 12))
                    .foregroundStyle(Palette.faint)
            }
            .padding(.horizontal, 4)

            VStack(spacing: 8) {
                ForEach(task.threadWorks) { work in
                    WorkCardView(
                        title: work.title,
                        kind: work.kind,
                        revision: work.ownerRevision,
                        coverSrc: work.coverSrc,
                        subtitleExtra: work.updatedAt > 0 ? TimeText.short(work.updatedAt) : nil,
                        accessibilityId: "taskThreadWork-\(work.contentRef)"
                    ) {
                        composerFocused = false
                        app.openWork(work)
                    }
                }
            }
        }
    }

    private func acceptActionSection(_ task: TaskDetail) -> some View {
        let primaryHighlight = task.status == .awaitingReview
        return Button {
            Task { await performAccept() }
        } label: {
            HStack(spacing: 8) {
                if acting {
                    ProgressView()
                        .tint(primaryHighlight ? .white : Palette.primary)
                        .controlSize(.small)
                } else {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .bold))
                }
                Text("收下")
                    .font(.system(size: 15.5, weight: .semibold))
            }
            .foregroundStyle(primaryHighlight ? .white : Palette.primary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 13)
            .background(
                primaryHighlight ? Palette.primary : Palette.primarySoft,
                in: RoundedRectangle(cornerRadius: 13, style: .continuous)
            )
            .overlay {
                if !primaryHighlight {
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .strokeBorder(Palette.primary.opacity(0.28))
                }
            }
        }
        .buttonStyle(.plain)
        .disabled(acting)
        .accessibilityIdentifier("taskAcceptButton")
    }

    // MARK: Top-Right Menu

    private var taskMenuButton: some View {
        Menu {
            if let task = detail {
                if !task.targetThreadId.isEmpty {
                    let targetName = task.targetThreadTitle.isEmpty ? "执行" : task.targetThreadTitle
                    Button("看「\(targetName)」的对话", systemImage: "bubble.left.and.bubble.right") {
                        composerFocused = false
                        app.open(conversationId: task.targetThreadId, title: targetName)
                    }
                }
                Button("重命名", systemImage: "pencil") {
                    renameText = task.title
                    showRenameAlert = true
                }
            }
            Button("刷新", systemImage: "arrow.clockwise") {
                Task { await load() }
            }
            if detail?.canStop == true {
                Divider()
                Button(
                    detail?.stopAction == .cancelWait ? "取消等待" : "停下这件事",
                    systemImage: "stop.circle",
                    role: .destructive
                ) {
                    showStopConfirm = true
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Palette.ink)
        }
        .accessibilityLabel("任务操作")
        .accessibilityIdentifier("taskMoreMenu")
    }

    // MARK: Actions

    private func load() async {
        guard let client = app.client else { return }
        loading = true
        errorMessage = nil
        defer { loading = false }
        do {
            let fetched = try await client.taskDetail(taskId)
            guard app.isCurrent(client) else { return }
            detail = fetched
        } catch is CancellationError {
            return
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            if detail == nil {
                errorMessage = "没能读取任务详情：\(AppModel.describe(error))"
            } else {
                toast = "刷新失败：\(AppModel.describe(error))"
            }
        }
    }

    private func performRename(title: String) async {
        guard let client = app.client, !acting else { return }
        acting = true
        defer { acting = false }
        do {
            let updated = try await client.renameTask(taskId, title: title)
            guard app.isCurrent(client) else { return }
            detail = updated
            toast = "已改名"
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            toast = "没能改名：\(AppModel.describe(error))"
        }
    }

    private func performAccept() async {
        guard let client = app.client, !acting, let current = detail else { return }
        if current.isEntrusted && current.entrustedRevision == nil {
            toast = "任务版本缺失，正在刷新…"
            await load()
            return
        }
        let expectedRevision = current.isEntrusted ? current.entrustedRevision : nil
        let decisionId = current.isEntrusted ? acceptAttempt.token(for: expectedRevision) : nil
        acting = true
        defer { acting = false }
        do {
            let updated = try await client.acceptTask(taskId, expectedRevision: expectedRevision, decisionId: decisionId)
            guard app.isCurrent(client) else { return }
            detail = updated
            acceptAttempt.reset()
            stopAttempt.reset()
            toast = "已收下这件事"
        } catch GatewayError.http(409, let code, _) {
            guard app.isCurrent(client) else { return }
            switch code {
            case "revision_conflict":
                toast = "任务刚有更新，已刷新到最新版，请确认后再收下"
            case "task_running":
                toast = "猫猫还在忙这一步，等它跑完再收下"
            case "already_closed":
                toast = "这件事已经在别处结束了"
            default:
                toast = "任务状态刚变化，已刷新，请确认后再试"
            }
            await load()
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            toast = "没能收下：\(AppModel.describe(error))"
        }
    }

    private func performStop() async {
        guard let client = app.client, !acting, let current = detail else { return }
        if current.isEntrusted && current.entrustedRevision == nil {
            toast = "任务版本缺失，正在刷新…"
            await load()
            return
        }
        let expectedRevision = current.isEntrusted ? current.entrustedRevision : nil
        let decisionId = current.isEntrusted ? stopAttempt.token(for: expectedRevision) : nil
        acting = true
        defer { acting = false }
        do {
            let response = try await client.stopTask(
                taskId,
                reason: "在手机上停下了这件事",
                expectedRevision: expectedRevision,
                decisionId: decisionId
            )
            guard app.isCurrent(client) else { return }
            detail = response.task
            acceptAttempt.reset()
            stopAttempt.reset()
            if response.stopOutcome?.kind == "wait_cancelled" {
                toast = "已取消当前等待"
            } else if response.stopOutcome?.executionStopState == .notStopped ||
                      response.stopOutcome?.executionStopState?.rawValue == "unknown" {
                toast = "已取消托付，但正在执行的动作尚未确认停下，请留意执行线"
            } else {
                toast = "已停下这件事"
            }
        } catch GatewayError.http(409, let code, _) {
            guard app.isCurrent(client) else { return }
            switch code {
            case "revision_conflict":
                toast = "任务刚有更新，已刷新到最新版，请确认后再决定"
            case "task_not_stoppable":
                toast = "这项普通任务没有正在等待的操作，无法直接停下"
            case "already_closed":
                toast = "这件事已经在别处结束了"
            default:
                toast = "任务状态刚变化，已刷新，请确认后再试"
            }
            await load()
        } catch {
            guard app.isCurrent(client) else { return }
            app.handle(error)
            toast = "没能停下：\(AppModel.describe(error))"
        }
    }
}

// MARK: - Task Components

private struct TaskStepRow: View {
    let step: TaskStep
    let emphasized: Bool
    var isTerminal: Bool = false
    var isAwaitingReview: Bool = false

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            icon
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text(step.title)
                    .font(.system(size: 14.5, weight: emphasized ? .medium : .regular))
                    .foregroundStyle(step.status == .done && !emphasized ? Palette.muted : Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if !isTerminal, let note = step.note, !note.isEmpty {
                    Text(note)
                        .font(.system(size: 12.5))
                        .foregroundStyle(Palette.waitingLabel)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(emphasized ? Palette.amberSoft.opacity(0.32) : Color.clear)
    }

    @ViewBuilder
    private var icon: some View {
        switch step.status {
        case .done:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 16))
                .foregroundStyle(Palette.success)
        case .doing:
            Circle()
                .fill(isAwaitingReview ? Palette.waitingDot : Palette.info)
                .frame(width: 10, height: 10)
                .padding(3)
        case .todo:
            Circle()
                .strokeBorder(Palette.hairlineStrong, lineWidth: 1.5)
                .frame(width: 14, height: 14)
                .padding(1)
        }
    }
}

private struct TaskStatusIndicator: View {
    let status: TaskStatusKind

    var body: some View {
        switch status {
        case .awaitingReview:
            Circle().fill(Palette.waitingDot).frame(width: 9, height: 9)
        case .doing:
            Circle().fill(Palette.info).frame(width: 9, height: 9)
        case .done:
            Image(systemName: "checkmark.circle.fill").font(.system(size: 13)).foregroundStyle(Palette.success)
        case .cancelled:
            Image(systemName: "stop.circle.fill").font(.system(size: 13)).foregroundStyle(Palette.faint)
        default:
            Circle().strokeBorder(Palette.hairlineStrong, lineWidth: 1.5).frame(width: 9, height: 9)
        }
    }
}

private struct TaskStatusPill: View {
    let status: TaskStatusKind
    let label: String

    var body: some View {
        Text(displayLabel)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(foreground)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(background, in: Capsule())
    }

    private var displayLabel: String {
        if !label.isEmpty { return label }
        switch status {
        case .awaitingReview: return "等你看"
        case .doing: return "进行中"
        case .todo: return "待开始"
        case .done: return "已完成"
        case .cancelled: return "已停下"
        case .unknown(let raw): return raw
        }
    }

    private var foreground: Color {
        switch status {
        case .awaitingReview: Palette.waitingLabel
        case .doing: Palette.infoText
        case .done: Palette.successText
        case .cancelled: Palette.muted
        default: Palette.muted
        }
    }

    private var background: Color {
        switch status {
        case .awaitingReview: Palette.amberSoft
        case .doing: Palette.infoSoft
        case .done: Palette.success.opacity(0.12)
        default: Palette.surface2
        }
    }
}

/// Bottom bar for Screen 6: left chat-bubble shortcut into the execution thread + shared `ComposerBar`
/// wired directly to that thread's `ConversationStore`.
private struct TaskBottomComposerStrip: View {
    @Environment(AppModel.self) private var app
    let targetThreadId: String
    let targetThreadTitle: String
    var focused: FocusState<Bool>.Binding
    let onOpenThread: () -> Void
    let onSent: () -> Void
    let onNotice: (String) -> Void

    var body: some View {
        let store = app.store(for: targetThreadId)
        HStack(alignment: .bottom, spacing: 6) {
            Button(action: onOpenThread) {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(Palette.ink)
                    .frame(width: 38, height: 38)
                    .background(Palette.canvas, in: Circle())
                    .overlay(Circle().strokeBorder(Palette.hairline))
            }
            .buttonStyle(.plain)
            .padding(.leading, 12)
            .padding(.bottom, 10)
            .accessibilityLabel("去看\(targetThreadTitle)的对话")
            .accessibilityIdentifier("taskOpenThreadButton")

            ComposerBar(
                text: Binding(get: { store.draft }, set: { store.editDraft($0) }),
                placeholder: targetThreadTitle.isEmpty ? "跟做这件事的猫说一句…" : "跟\(targetThreadTitle)说一句…",
                offline: app.connection.isOffline,
                focused: focused,
                routing: store.routing,
                quote: store.draftQuote,
                pictures: store.pictures,
                files: store.files,
                mentionCats: app.mentionCats,
                inThreadCatIds: store.inThreadCatIds,
                includeThreadGroup: true,
                onPick: store.attach,
                onRemovePicture: store.detach,
                onPickFile: store.attachFile,
                onRemoveFile: store.detachFile,
                onClearQuote: { store.setQuote(nil) },
                onNotice: onNotice
            ) {
                if store.sendComposer() {
                    onSent()
                } else if let err = store.toast {
                    store.toast = nil
                    onNotice(err)
                }
            }
        }
        .onChange(of: store.draft) { _, _ in store.refreshRouting() }
        .onChange(of: store.toast) { _, next in
            if let next {
                store.toast = nil
                onNotice(next)
            }
        }
        .task(id: targetThreadId) {
            if store.conversation == nil {
                if let known = app.knownConversation(targetThreadId) {
                    app.seed(known)
                } else {
                    app.seed(Conversation(id: targetThreadId, title: targetThreadTitle, cat: nil, status: ConversationStatus(kind: .idle, text: "")))
                }
            }
            store.refreshRouting(after: .zero)
        }
        .background(ComposerBackdrop())
    }
}
