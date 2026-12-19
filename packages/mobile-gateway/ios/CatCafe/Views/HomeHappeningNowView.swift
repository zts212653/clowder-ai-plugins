import CatCafeKit
import SwiftUI

struct HomeHappeningNowView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @State private var snapshot: HomeHappeningNow?
    @State private var lastClient: GatewayClient?
    @State private var failedRead = false
    @State private var opened: [Group: Bool] = [:]
    @State private var showAllWorking = false
    @State private var showAllScheduled = false
    @State private var target: HomeLiveExecution?
    @State private var inspecting: HomeLiveExecution?
    @State private var presentingSchedule = false
    @State private var stopping: Set<String> = []
    @State private var readSequence = 0

    private enum Group: String { case needsLook, working, jobs, scheduled, restart }

    private struct PollKey: Equatable {
        let connection: ObjectIdentifier?
        let active: Bool
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(app.todo.t("homeCopy.live.title"))
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            if let snapshot, let client = app.client, lastClient === client {
                let running = !(snapshot.sources.executions.data?.executions.isEmpty ?? true)
                TimelineView(.periodic(from: .now, by: running ? 1 : 30)) { _ in
                    content(snapshot, now: app.nowMs)
                }
            } else {
                Text(app.todo.t(failedRead ? "homeCopy.live.unverified" : "homeCopy.live.loading"))
                    .font(.footnote)
                    .foregroundStyle(Palette.muted)
                    .accessibilityIdentifier("homeActivityStatus")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .accessibilityIdentifier("homeHappeningNow")
        .task(id: PollKey(connection: app.client.map(ObjectIdentifier.init), active: scenePhase == .active)) {
            guard scenePhase == .active, let client = app.client else { return }
            if lastClient !== client {
                snapshot = nil
                failedRead = false
                target = nil
                inspecting = nil
                stopping.removeAll()
                lastClient = client
            }
            while !Task.isCancelled {
                await refresh(client)
                do { try await Task.sleep(for: .seconds(failedRead ? 15 : 4)) }
                catch { return }
            }
        }
        .confirmationDialog(
            app.todo.t("workspaceV3Copy.confirmStopNamed", args: [.string(target.map { catName($0.catId) } ?? "")]),
            isPresented: Binding(get: { target != nil }, set: { if !$0 { target = nil } }),
            titleVisibility: .visible, presenting: target
        ) { item in
            Button(app.todo.t("executionDetailCopy.stop"), role: .destructive) {
                Task { await stop(item) }
            }
            .accessibilityIdentifier("homeConfirmStop")
            Button(app.todo.t("executionDetailCopy.cancel"), role: .cancel) { target = nil }
        } message: { _ in
            Text(app.todo.t("workspaceV3Copy.confirmExecutionMessage"))
        }
        .sheet(item: $inspecting) { execution in HomeExecutionInspection(execution: execution) }
        .sheet(isPresented: $presentingSchedule) {
            if let snapshot {
                HomeUpcomingSchedule(
                    overdue: snapshot.model.needsLook.compactMap {
                        if case .scheduled(let entry) = $0.entry { return entry }
                        return nil
                    },
                    today: snapshot.model.scheduledToday,
                    later: snapshot.model.scheduledLater,
                    controlsEnabled: !failedRead,
                    onCancel: { wait in await cancel(wait) }
                )
            }
        }
    }

    @ViewBuilder private func content(_ projection: HomeHappeningNow, now: EpochMs) -> some View {
        let model = projection.model
        let coverage = projection.sources
        let scopes = [
            scope(.needsLook, model.needsLook.count), scope(.working, model.working.count),
            scope(.jobs, model.jobs.count), scope(.scheduled, model.scheduledToday.count),
            scope(.restart, model.waitingForRestart.count),
        ].compactMap { $0 }
        if !scopes.isEmpty { note(scopes.joined(separator: " · ")) }
        if !model.hasAnyContent {
            let unavailable = coverage.executions.status != .ready || coverage.schedule.status != .ready
                || coverage.deployment.status != .ready || failedRead
            Text(app.todo.t(unavailable ? "homeCopy.live.unverified" : "workspaceV3Copy.empty"))
                .font(.footnote)
                .foregroundStyle(Palette.muted)
                .accessibilityIdentifier("homeActivityStatus")
        }
        if !model.needsLook.isEmpty {
            group(.needsLook, count: model.needsLook.count, initiallyOpen: true) {
                ForEach(model.needsLook) { item in
                    switch item.entry {
                    case .working(let entry): working(entry, now: now)
                    case .job(let entry): job(entry, now: now)
                    case .scheduled(let entry): scheduled(entry)
                    }
                }
            }
        }
        if !model.working.isEmpty {
            let limit = showAllWorking ? model.working.count : 5
            group(.working, count: model.working.count, cats: model.workingByCat,
                  initiallyOpen: model.needsLook.isEmpty) {
                ForEach(model.working.prefix(limit)) { working($0, now: now) }
                if model.working.count > 5 {
                    Button(showAllWorking ? app.todo.t("happeningCopy.showLess")
                           : app.todo.t("happeningCopy.more", args: [.int(model.working.count - limit)])) {
                        showAllWorking.toggle()
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Palette.primary)
                }
            }
        }
        if !model.jobs.isEmpty {
            group(.jobs, count: model.jobs.count, summary: jobSummary(model.jobs.first)) {
                ForEach(model.jobs) { job($0, now: now) }
            }
        }
        if !model.scheduledToday.isEmpty || model.scheduledLaterCount > 0 {
            let limit = showAllScheduled ? model.scheduledToday.count : 5
            group(.scheduled, count: model.scheduledToday.count, summary: scheduleSummary(model)) {
                ForEach(model.scheduledToday.prefix(limit)) { scheduled($0) }
                if model.scheduledToday.count > 5 {
                    Button(showAllScheduled ? app.todo.t("happeningCopy.showLess")
                           : app.todo.t("happeningCopy.scheduled.moreToday", args: [.int(model.scheduledToday.count - limit)])) {
                        showAllScheduled.toggle()
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Palette.primary)
                }
                Button {
                    presentingSchedule = true
                } label: {
                    HStack {
                        Text(app.todo.t("happeningCopy.scheduled.openSchedule"))
                        Spacer()
                        if model.scheduledLaterCount > 0 {
                            Text(app.todo.t("happeningCopy.scheduled.laterCount", args: [.int(model.scheduledLaterCount)]))
                        }
                        Image(systemName: "chevron.right").accessibilityHidden(true)
                    }
                }
                .buttonStyle(.plain)
                .foregroundStyle(Palette.primary)
            }
        }
        if !model.waitingForRestart.isEmpty || coverage.deployment.status == .unavailable {
            group(.restart, count: model.waitingForRestart.count, summary: restartSummary(projection)) {
                ForEach(model.waitingForRestart) { HomeRestartWaitRow(item: $0) }
                if let candidate = coverage.deployment.data?.candidate {
                    note(app.todo.t("homeCopy.wait.resumeForecast", args: [.int(candidate.satisfiableCount)]))
                    if candidate.unknownCount > 0 {
                        note(app.todo.t("homeCopy.wait.unknownEvidence", args: [.int(candidate.unknownCount)]))
                    }
                }
                if coverage.deployment.status == .unavailable {
                    note(app.todo.t("homeCopy.wait.error"))
                }
            }
        }
        HomeRestartImpact(impact: model.restartImpact,
                          hasWaits: !model.waitingForRestart.isEmpty,
                          coverage: coverage.executions.status, stale: failedRead)
        if coverage.executions.status == .partial { note(app.todo.t("happeningCopy.partialProjects")) }
        if coverage.schedule.status == .unavailable { note(app.todo.t("happeningCopy.scheduleUnavailable")) }
        if failedRead || (model.hasAnyContent && coverage.executions.status == .unavailable) {
            note(app.todo.t("homeCopy.live.stale"))
        }
    }

    private func scope(_ group: Group, _ count: Int) -> String? {
        count > 0 ? app.todo.t("happeningCopy.scope.\(group.rawValue)", args: [.int(count)]) : nil
    }

    private func jobSummary(_ longest: HomeJobEntry?) -> String? {
        guard let longest else { return nil }
        let time = HomeWords.duration(longest.elapsedMs, copy: app.todo)
        guard let title = longest.execution.summary ?? longest.execution.threadTitle else {
            return app.todo.t("happeningCopy.summary.longestJobShort", args: [.string(time)])
        }
        let label = app.todo.t("happeningCopy.summary.catJob", args: [.string(catName(longest.execution.catId)), .string(title)])
        return app.todo.t("happeningCopy.summary.longestJob", args: [.string(time), .string(label)])
    }

    private func scheduleSummary(_ model: HomeHappeningNow.Model) -> String {
        guard let next = model.scheduledToday.first else {
            return app.todo.t("happeningCopy.summary.scheduledLaterOnly", args: [.int(model.scheduledLaterCount)])
        }
        let time = HomeWords.clock(next.fireAt)
        guard let hold = next.wait else { return app.todo.t("happeningCopy.summary.nextScheduledTime", args: [.string(time)]) }
        let who = app.todo.t("happeningCopy.summary.catChecksBack", args: [.string(catName(hold.catId))])
        return app.todo.t("happeningCopy.summary.nextScheduled", args: [.string(time), .string(who)])
    }

    private func restartSummary(_ projection: HomeHappeningNow) -> String {
        if projection.sources.deployment.status == .unavailable {
            return app.todo.t("homeCopy.wait.error")
        }
        if projection.model.restartReadyCount > 0 {
            return app.todo.t("happeningCopy.summary.readyToResume", args: [.int(projection.model.restartReadyCount)])
        }
        return app.todo.t("happeningCopy.summary.nextRestart")
    }

    private func group<Content: View>(
        _ key: Group, count: Int, summary: String? = nil, cats: [HomeHappeningNow.Model.WorkingCat] = [],
        initiallyOpen: Bool = false, @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        DisclosureGroup(isExpanded: Binding(
            get: { opened[key] ?? initiallyOpen }, set: { opened[key] = $0 }
        )) {
            VStack(alignment: .leading, spacing: 7, content: content)
                .padding(.vertical, 5)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(app.todo.t("happeningCopy.groups.\(key.rawValue)"))
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Text(count.formatted()).font(.footnote).monospacedDigit().foregroundStyle(Palette.muted)
                }
                if let summary { note(summary) }
                if !cats.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing: 9) {
                            ForEach(cats) { item in
                                let cat = HomeWords.cafeCat(item.catId, app: app)
                                HStack(spacing: 3) {
                                    AvatarView(cat: cat, size: 16, ring: false)
                                    Text(item.count.formatted()).font(.caption).monospacedDigit()
                                }
                                .accessibilityLabel("\(cat.name), \(item.count)")
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                }
            }
        }
        .padding(.vertical, 3)
        .tint(Palette.ink)
        .accessibilityIdentifier("homeHappening-\(key.rawValue)")
    }

    private func working(_ entry: HomeWorkingEntry, now: EpochMs) -> some View {
        HomeWorkingLine(entry: entry, now: now, controlsEnabled: !failedRead, stopping: stopping.contains(entry.id),
                        onInspect: { inspecting = entry.execution }, onStop: { target = entry.execution })
    }

    private func job(_ entry: HomeJobEntry, now: EpochMs) -> some View {
        HomeJobLine(entry: entry, now: now, controlsEnabled: !failedRead, stopping: stopping.contains(entry.id),
                    onInspect: { inspecting = entry.execution }, onStop: { target = entry.execution })
    }

    private func scheduled(_ entry: HomeScheduledEntry) -> some View {
        HomeScheduledLine(entry: entry, controlsEnabled: !failedRead, showSchedule: { presentingSchedule = true },
                          onCancel: { wait in await cancel(wait) })
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(Palette.muted)
    }

    private func catName(_ id: String) -> String {
        app.todo.catDisplayName(id, fallbackCats: app.mentionCats)
    }

    private func refresh(_ client: GatewayClient) async {
        readSequence += 1
        let sequence = readSequence
        do {
            let next = try await client.readHomeHappeningNow()
            guard app.isCurrent(client), !Task.isCancelled, sequence == readSequence else { return }
            snapshot = next
            failedRead = false
        } catch {
            guard app.isCurrent(client), !Task.isCancelled, sequence == readSequence else { return }
            failedRead = true
        }
    }

    private func stop(_ execution: HomeLiveExecution) async {
        target = nil
        guard !failedRead, let client = app.client,
              let current = snapshot?.sources.executions.data?.executions.first(where: { $0.id == execution.id }),
              current.canStop, stopping.insert(execution.id).inserted else { return }
        defer { if app.isCurrent(client) { stopping.remove(execution.id) } }
        do {
            if current.kind == "managed_command" {
                try await client.cancelHomeHold(current.executionId)
            } else {
                let receipt = try await client.stopHomeLiveExecution(current)
                if app.isCurrent(client), receipt.stopIntentPersistence == "unconfirmed" {
                    app.toast = app.todo.t("executionDetailCopy.stopRequested") + " · "
                        + app.todo.t("executionDetailCopy.stopPersistenceUnconfirmed")
                }
            }
        } catch {
            if app.isCurrent(client) { app.toast = app.todo.t("executionDetailCopy.stopFailed") }
        }
        if app.isCurrent(client) { await refresh(client) }
    }

    private func cancel(_ wait: HomeHoldWait) async {
        guard !failedRead, let client = app.client,
              let current = snapshot?.sources.executions.data?.waits.first(where: { $0.waitId == wait.waitId }),
              current.canCancel else { return }
        do {
            try await client.cancelHomeHold(wait.waitId)
        } catch {
            if app.isCurrent(client) { app.toast = app.todo.t("executionDetailCopy.stopFailed") }
        }
        if app.isCurrent(client) { await refresh(client) }
    }
}
