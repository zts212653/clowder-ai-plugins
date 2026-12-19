import CatCafeKit
import SwiftUI

extension HomeWords {
    static func duration(_ ms: EpochMs, copy: TodoStore, verbose: Bool = false) -> String {
        let seconds = max(0, ms / 1_000)
        let prefix = "happeningCopy.dur."
        if seconds < 60 && !verbose { return copy.t(prefix + "seconds", args: [.int64(seconds)]) }
        if seconds < 3_600 {
            return copy.t(prefix + (verbose ? "verboseMinutes" : "minutes"), args: [.int64(max(1, seconds / 60))])
        }
        let hours = seconds / 3_600
        let minutes = seconds % 3_600 / 60
        if minutes == 0 || verbose {
            return copy.t(prefix + (verbose ? "verboseHours" : "hours"), args: [.int64(hours)])
        }
        return copy.t(prefix + "hoursMinutes", args: [.int64(hours), .int64(minutes)])
    }

    static func clock(_ ms: EpochMs) -> String {
        let date = Date(timeIntervalSince1970: Double(ms) / 1_000)
        let components = Calendar.current.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", components.hour ?? 0, components.minute ?? 0)
    }

    static func cafeCat(_ id: String, app: AppModel) -> CatRef {
        let info = app.mentionCats.first { $0.id == id }
        return CatRef(id: id, name: app.todo.catDisplayName(id, fallbackCats: app.mentionCats),
                      model: info?.model, avatarUrl: info?.avatarUrl ?? "/v1/avatars/\(id)")
    }
}

struct HomeWorkingLine: View {
    @Environment(AppModel.self) private var app
    let entry: HomeWorkingEntry
    let now: EpochMs
    let controlsEnabled: Bool
    let stopping: Bool
    let onInspect: () -> Void
    let onStop: () -> Void

    var body: some View {
        let run = entry.execution
        let watching = run.executionKind == "watcher"
        let cat = HomeWords.cafeCat(run.catId, app: app)
        HomeExecutionLine(
            execution: run, cat: cat,
            title: run.threadTitle ?? app.todo.t("threadSignalsCopy.untitled"),
            status: app.todo.t(watching ? "happeningCopy.working.watching" : "executionRowCopy.compact.working"),
            detail: detail,
            time: HomeWords.duration(now - run.startedAt, copy: app.todo),
            controlsEnabled: controlsEnabled, stopping: stopping,
            onInspect: onInspect, onStop: onStop
        )
    }

    private var detail: String? {
        let count = entry.companionJobs
        let companions = count > 0 ? app.todo.t("happeningCopy.working.companionJobs", args: [.int(count)]) : nil
        guard let activity = entry.liveness, activity.kind == "quiet" || activity.elapsedMs >= 180_000 else {
            return companions
        }
        let time = HomeWords.duration(activity.elapsedMs, copy: app.todo, verbose: true)
        let isStuck = entry.anomalous
        let words: String
        if activity.errorTail == true {
            words = app.todo.t("happeningCopy.working.errorNoOutput", args: [.string(time)])
        } else if let tool = activity.step?.toolName, !tool.isEmpty {
            let key = isStuck ? "happeningCopy.working.noOutputToolStuck" : "happeningCopy.working.noOutputTool"
            words = app.todo.t(key, args: [.string(time), .string(tool)])
        } else {
            let key = isStuck ? "happeningCopy.working.noOutputStuck" : "happeningCopy.working.noOutput"
            words = app.todo.t(key, args: [.string(time)])
        }
        return entry.anomalous ? words : [words, companions].compactMap { $0 }.joined(separator: " · ")
    }
}

struct HomeJobLine: View {
    @Environment(AppModel.self) private var app
    let entry: HomeJobEntry
    let now: EpochMs
    let controlsEnabled: Bool
    let stopping: Bool
    let onInspect: () -> Void
    let onStop: () -> Void

    var body: some View {
        let run = entry.execution
        let cat = HomeWords.cafeCat(run.catId, app: app)
        let elapsed = HomeWords.duration(now - run.startedAt, copy: app.todo)
        VStack(alignment: .leading, spacing: 4) {
            HomeExecutionLine(
                execution: run, cat: cat,
                title: run.summary ?? run.threadTitle ?? app.todo.t("threadSignalsCopy.untitled"),
                status: app.todo.t("managedJobCopy.title"), detail: detail(elapsed, cat: cat),
                time: elapsed, controlsEnabled: controlsEnabled, stopping: stopping,
                onInspect: onInspect, onStop: onStop
            )
            if let percent = entry.progressPct {
                ProgressView(value: Double(percent), total: 100)
                    .tint(entry.overdue ? Palette.warning : Palette.primary)
                    .padding(.leading, 31)
                    .accessibilityLabel(detail(elapsed, cat: cat))
            }
        }
    }

    private func detail(_ elapsed: String, cat: CatRef) -> String {
        guard let limitMs = entry.limitMs else {
            return app.todo.t("happeningCopy.job.noLimitWakes", args: [.string(cat.name)])
        }
        let limit = HomeWords.duration(limitMs, copy: app.todo)
        let time: [JSONValue?] = [.string(elapsed), .string(limit)]
        if entry.overdue { return app.todo.t("happeningCopy.job.pastLimit", args: time) }
        if entry.execution.watchMode == true, let deadline = entry.execution.deadlineAt {
            return app.todo.t("happeningCopy.job.progressWatching", args: time + [.string(HomeWords.clock(deadline))])
        }
        return app.todo.t("happeningCopy.job.progressWakes", args: time + [.string(cat.name)])
    }
}

private struct HomeExecutionLine: View {
    @Environment(AppModel.self) private var app
    let execution: HomeLiveExecution
    let cat: CatRef
    let title: String
    let status: String
    let detail: String?
    let time: String
    let controlsEnabled: Bool
    let stopping: Bool
    let onInspect: () -> Void
    let onStop: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            Button {
                app.open(conversationId: execution.threadId, title: execution.threadTitle ?? title)
            } label: {
                HStack(alignment: .top, spacing: 7) {
                    AvatarView(cat: cat, size: 24, ring: false)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(cat.name).font(.footnote.weight(.semibold))
                        Text(title).font(.subheadline).lineLimit(2)
                        Text("\(status) · \(time)").font(.caption).foregroundStyle(Palette.muted)
                            .monospacedDigit()
                        if let detail { Text(detail).font(.caption).foregroundStyle(Palette.muted) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if execution.canInspect {
                Button(action: onInspect) {
                    Image(systemName: "chevron.right").frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(app.todo.t("workspaceV3Copy.trajectoryNamed", args: [.string(cat.name)]))
                .accessibilityIdentifier("homeActivityDetail-\(execution.executionId)")
            }
            if execution.canStop && controlsEnabled {
                Button(action: onStop) {
                    Image(systemName: stopping ? "ellipsis" : "stop.fill")
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .disabled(stopping)
                .accessibilityLabel(app.todo.t("workspaceV3Copy.stopNamed", args: [.string(cat.name)]))
                .accessibilityIdentifier("homeActivityStop-\(execution.executionId)")
            }
        }
        .foregroundStyle(Palette.ink)
    }
}

struct HomeRestartImpact: View {
    @Environment(AppModel.self) private var app
    let impact: HomeHappeningNow.Model.Impact
    let hasWaits: Bool
    let coverage: HomeHappeningNow.Coverage
    let stale: Bool

    var body: some View {
        if !stale && (impact.workingTurns > 0 || impact.backgroundJobs > 0
            || (impact.releases ?? 0) > 0 || (coverage == .ready && hasWaits)) {
            Text(app.todo.t("happeningCopy.restartFoot.lead") + parts.joined(separator: " · "))
                .font(.footnote)
                .foregroundStyle(Palette.muted)
                .accessibilityIdentifier("homeRestartImpact")
        }
    }

    private var parts: [String] {
        let prefix = "happeningCopy.restartFoot."
        var parts: [String] = []
        if impact.workingTurns > 0 {
            let key = coverage == .ready ? "stopsTurns" : "stopsAtLeastTurns"
            parts.append(app.todo.t(prefix + key, args: [.int(impact.workingTurns)]))
        } else {
            parts.append(app.todo.t(prefix + (coverage == .ready ? "stopsNoTurns" : "turnsUnverified")))
        }
        if impact.backgroundJobs > 0 {
            parts.append(app.todo.t(prefix + "jobsKeepRunning", args: [.int(impact.backgroundJobs)]))
        }
        if let releases = impact.releases, releases > 0 {
            parts.append(app.todo.t(prefix + "releases", args: [.int(releases)]))
        }
        return parts
    }
}
