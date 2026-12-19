import CatCafeKit
import SwiftUI

struct HomeScheduledLine: View {
    @Environment(AppModel.self) private var app
    @State private var cancelling = false
    let entry: HomeScheduledEntry
    let controlsEnabled: Bool
    var showSchedule: (() -> Void)?
    var onCancel: ((HomeHoldWait) async -> Void)?
    var onOpen: ((String, String) -> Void)?

    var body: some View {
        if let wait = entry.wait {
            hold(wait)
        } else if let task = entry.task {
            routine(task)
        }
    }

    private func hold(_ wait: HomeHoldWait) -> some View {
        let cat = HomeWords.cafeCat(wait.catId, app: app)
        let title = wait.summary ?? wait.threadTitle ?? app.todo.t("threadSignalsCopy.untitled")
        let remaining = wait.wakeAt - app.nowMs
        let subline: String
        if entry.overdue {
            subline = app.todo.t("happeningCopy.scheduled.overdueHold",
                                 args: [.string(HomeWords.duration(entry.overdueMs, copy: app.todo, verbose: true))])
        } else if remaining < 3_600_000 {
            subline = app.todo.t("happeningCopy.scheduled.onceIn",
                                 args: [.string(HomeWords.duration(remaining, copy: app.todo, verbose: true))])
        } else {
            subline = app.todo.t("happeningCopy.scheduled.onceAt", args: [.string(HomeWords.clock(wait.wakeAt))])
        }
        return HStack {
            Button {
                open(wait.threadId, title: wait.threadTitle ?? title)
            } label: {
                row(title: title, detail: "\(cat.name) · \(subline)", cat: cat)
            }
            .buttonStyle(.plain)
            if controlsEnabled, wait.canCancel, let onCancel {
                Button {
                    Task {
                        guard !cancelling else { return }
                        cancelling = true
                        defer { cancelling = false }
                        await onCancel(wait)
                    }
                } label: {
                    Image(systemName: cancelling ? "ellipsis" : "xmark").frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .disabled(cancelling)
                .accessibilityLabel(app.todo.t("homeCopy.live.cancelHold", args: [.string(cat.name)]))
                .accessibilityIdentifier("homeCancelHold-\(wait.waitId)")
            }
        }
    }

    private func routine(_ task: HomeScheduledEntry.Schedule) -> some View {
        let title = task.subjectPreview ?? task.display?.label ?? app.todo.t("happeningCopy.scheduled.recurring")
        let subline = entry.overdue
            ? app.todo.t("happeningCopy.scheduled.overdueTask",
                         args: [.string(HomeWords.duration(entry.overdueMs, copy: app.todo, verbose: true))])
            : recurrence(task.trigger)
        return Group {
            if let thread = task.deliveryThreadId {
                Button {
                    open(thread, title: title)
                } label: {
                    row(title: title, detail: subline)
                }
                .buttonStyle(.plain)
            } else if let showSchedule {
                Button(action: showSchedule) { row(title: title, detail: subline) }.buttonStyle(.plain)
            } else {
                row(title: title, detail: subline)
            }
        }
    }

    private func open(_ id: String, title: String) {
        if let onOpen { onOpen(id, title) }
        else { app.open(conversationId: id, title: title) }
    }

    private func row(title: String, detail: String, cat: CatRef? = nil) -> some View {
        HStack(alignment: .top, spacing: 7) {
            Group {
                if let cat {
                    AvatarView(cat: cat, size: 24, ring: false)
                } else {
                    Image(systemName: "clock").frame(width: 24, height: 24).accessibilityHidden(true)
                }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.subheadline).lineLimit(2)
                Text(detail).font(.caption).foregroundStyle(Palette.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(HomeWords.clock(entry.fireAt)).font(.caption).monospacedDigit().foregroundStyle(Palette.muted)
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }

    private func recurrence(_ trigger: HomeScheduledEntry.Schedule.Trigger) -> String {
        let key = "happeningCopy.scheduled."
        switch trigger.type {
        case "once": return app.todo.t(key + "onceRoutine")
        case "interval":
            guard let ms = trigger.ms else { return app.todo.t(key + "recurring") }
            if ms == 3_600_000 { return app.todo.t(key + "everyHour") }
            if ms >= 3_600_000 && ms % 3_600_000 == 0 {
                return app.todo.t(key + "everyHours", args: [.int64(ms / 3_600_000)])
            }
            return app.todo.t(key + "everyMinutes", args: [.int64(max(1, ms / 60_000))])
        case "cron":
            let parts = trigger.expression?.split(separator: " ") ?? []
            if parts.count == 5 && parts[2] == "*" && parts[3] == "*" {
                if parts[4] != "*" { return app.todo.t(key + "everyWeek") }
                if parts[1] != "*" { return app.todo.t(key + "everyDay") }
                if parts[0] != "*" { return app.todo.t(key + "everyHour") }
            }
            return app.todo.t(key + "recurring")
        default: return app.todo.t(key + "recurring")
        }
    }
}

struct HomeRestartWaitRow: View {
    @Environment(AppModel.self) private var app
    @State private var expanded = false
    let item: HomeRestartWait

    private var ready: Bool { item.state == "ready_to_return" }

    var body: some View {
        let name = item.registrantCatId.map { HomeWords.cafeCat($0, app: app) }
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Button {
                    app.open(conversationId: item.threadId, title: item.threadTitle ?? item.taskTitle)
                } label: {
                    HStack(alignment: .top, spacing: 7) {
                        if let name { AvatarView(cat: name, size: 24, ring: false) }
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.taskTitle).font(.subheadline).lineLimit(2)
                            Text((name?.name ?? app.todo.t("homeCopy.wait.ownerUnknown")) + " · " + status)
                                .font(.caption)
                                .foregroundStyle(Palette.muted)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Button {
                    expanded.toggle()
                } label: {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right").frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(app.todo.t(ready ? "homeCopy.wait.readyDetails" : "homeCopy.wait.returnDetails"))
            }
            if expanded {
                Text(condition)
                if let reason { Text(reason) }
                let step = item.nextStep ?? app.todo.t("homeCopy.wait.nextStepFallback")
                Text(app.todo.t(ready ? "homeCopy.wait.canContinue" : "homeCopy.wait.afterReturn", args: [.string(step)]))
            }
        }
        .font(.footnote)
        .foregroundStyle(Palette.ink)
    }

    private var status: String {
        let key = ready ? "readyShort" : item.state == "unknown" ? "unknownShort" : "updateShort"
        return app.todo.t("homeCopy.wait." + key)
    }

    private var condition: String {
        let services = item.condition.services.map { $0.uppercased() }.joined(separator: " + ")
        if let revision = item.condition.revision {
            return app.todo.t(ready ? "homeCopy.wait.satisfiedRevision" : "homeCopy.wait.awaitingRevision",
                              args: [.string(String(revision.prefix(8))), .string(services)])
        }
        return app.todo.t(ready ? "homeCopy.wait.satisfiedNewBoot" : "homeCopy.wait.awaitingNewBoot", args: [.string(services)])
    }

    private var reason: String? {
        switch item.stateReason {
        case "deployment_evidence_unavailable": return app.todo.t("homeCopy.wait.reasonUnavailable")
        case "deployment_evidence_incomplete": return app.todo.t("homeCopy.wait.reasonIncomplete")
        case "deployment_match_pending_recheck": return app.todo.t("homeCopy.wait.reasonRecheck")
        default: return item.state == "unknown" ? app.todo.t("homeCopy.wait.undetermined") : nil
        }
    }
}

struct HomeUpcomingSchedule: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let overdue: [HomeScheduledEntry]
    let today: [HomeScheduledEntry]
    let later: [HomeScheduledEntry]
    let controlsEnabled: Bool
    let onCancel: (HomeHoldWait) async -> Void

    var body: some View {
        NavigationStack {
            List {
                if !overdue.isEmpty {
                    Section(app.todo.t("happeningCopy.groups.needsLook")) { rows(overdue) }
                }
                if !today.isEmpty {
                    Section(app.todo.t("homeConstellationCopy.buckets.today")) { rows(today) }
                }
                if !later.isEmpty {
                    Section(app.todo.t("happeningCopy.scheduled.laterCount", args: [.int(later.count)])) { rows(later) }
                }
            }
            .navigationTitle(app.todo.t("happeningCopy.groups.scheduled"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(app.todo.t("identityCopy.close")) { dismiss() }
                }
            }
        }
    }

    private func rows(_ entries: [HomeScheduledEntry]) -> some View {
        ForEach(entries) { entry in
            HomeScheduledLine(entry: entry, controlsEnabled: controlsEnabled, onCancel: onCancel, onOpen: { id, title in
                dismiss()
                app.open(conversationId: id, title: title)
            })
        }
    }
}
