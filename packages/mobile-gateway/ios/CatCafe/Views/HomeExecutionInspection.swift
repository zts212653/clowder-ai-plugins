import CatCafeKit
import SwiftUI

struct HomeExecutionInspection: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var output: JSONValue?
    @State private var failed = false
    @State private var attempt = 0
    let execution: HomeLiveExecution

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let output {
                        if execution.kind == "managed_command" {
                            job(output)
                        } else {
                            trajectory(output)
                        }
                    } else if failed {
                        Text(app.todo.t("executionDetailCopy.unavailable"))
                        Button(app.todo.t("executionDetailCopy.retry")) { attempt += 1 }
                            .foregroundStyle(Palette.primary)
                    } else {
                        ProgressView(app.todo.t("executionDetailCopy.loading"))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(18)
            }
            .background(Palette.surface1)
            .navigationTitle(app.todo.t("executionDetailCopy.title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(app.todo.t("executionDetailCopy.close")) { dismiss() }
                }
            }
            .task(id: attempt) { await load() }
        }
    }

    private func load() async {
        guard let client = app.client else { return }
        output = nil
        failed = false
        do {
            let result: JSONValue
            if execution.kind == "managed_command" {
                result = try await client.readHomeJob(execution.executionId)
                guard isMatchingJob(result) else { throw GatewayError.decoding("Job identity did not match") }
            } else {
                result = try await client.readHomeTrajectory(execution)
            }
            guard app.isCurrent(client), !Task.isCancelled else { return }
            output = result
        } catch {
            guard app.isCurrent(client), !Task.isCancelled else { return }
            failed = true
        }
    }

    private func isMatchingJob(_ envelope: JSONValue) -> Bool {
        guard envelope["taskId"]?.stringValue == execution.executionId, envelope["catId"]?.stringValue == execution.catId,
              envelope["access"]?["lifecycleVisibility"]?.stringValue == "full",
              envelope["lifecycle"]?["mode"]?.stringValue == "wake_when" else { return false }
        let job = envelope["job"]
        if job?["originTaskId"]?.stringValue == execution.executionId,
           job?["createdAt"]?.int64Value == execution.startedAt { return job?["command"]?.stringValue != nil }
        let managed = envelope["lifecycle"]?["managedCommand"]
        return managed?["startedAt"]?.int64Value == execution.startedAt
            && managed?["state"]?.stringValue == "command_running" && managed?["command"]?.stringValue != nil
    }

    @ViewBuilder private func job(_ envelope: JSONValue) -> some View {
        let job = envelope["job"]
        let command = job?["command"]?.stringValue ?? envelope["lifecycle"]?["managedCommand"]?["command"]?.stringValue
        if let command {
            Text(verbatim: command).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
        }
        if let state = job?["state"]?.stringValue, let label = jobState(state) {
            Text(label).font(.footnote).foregroundStyle(Palette.muted)
        }
        if let exit = job?["result"]?["exitCode"]?.intValue {
            Text(app.todo.t("managedJobCopy.exit", args: [.int(exit)])).font(.footnote)
        }
        Text(app.todo.t("managedJobCopy.details")).font(.subheadline.weight(.semibold))
        if let tail = job?["tail"]?.stringValue, !tail.isEmpty {
            Text(verbatim: tail).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
        } else {
            Text(app.todo.t("managedJobCopy.noOutput")).font(.footnote).foregroundStyle(Palette.muted)
        }
        if let states = job?["transitions"]?.arrayValue, !states.isEmpty {
            Text(app.todo.t("managedJobCopy.trace")).font(.subheadline.weight(.semibold))
            ForEach(states.indices, id: \.self) { index in
                if let raw = states[index]["state"]?.stringValue, let label = jobState(raw),
                   let at = states[index]["at"]?.int64Value {
                    Text("\(HomeWords.clock(at)) · \(label)").font(.footnote).foregroundStyle(Palette.muted)
                }
            }
        }
        refresh
    }

    @ViewBuilder private func trajectory(_ envelope: JSONValue) -> some View {
        let events = envelope["events"]?.arrayValue ?? []
        let words = events.compactMap(eventText)
        if words.isEmpty {
            Text(app.todo.t("managedJobCopy.noOutput")).font(.footnote).foregroundStyle(Palette.muted)
        } else {
            ForEach(words.indices, id: \.self) { index in
                Text(verbatim: words[index]).font(.footnote).textSelection(.enabled)
            }
        }
        refresh
    }

    private var refresh: some View {
        Button(app.todo.t("managedJobCopy.retryRead")) { attempt += 1 }
            .font(.footnote)
            .foregroundStyle(Palette.primary)
    }

    private func jobState(_ state: String) -> String? {
        let states = ["queued", "running", "cancelling", "succeeded", "failed", "cancelled", "timed_out", "lost"]
        return states.contains(state) ? app.todo.t("managedJobCopy.state.\(state)") : nil
    }

    private func eventText(_ record: JSONValue) -> String? {
        guard let payload = record["event"] else { return nil }
        switch payload["type"]?.stringValue {
        case "assistant", "text", "assistant_text", "user", "context", "system", "tool_result":
            if let content = payload["content"]?.stringValue { return content }
            let chunks = payload["content"]?.arrayValue ?? payload["message"]?["content"]?.arrayValue ?? []
            let text = chunks.compactMap { $0["type"]?.stringValue == "text" ? $0["text"]?.stringValue : nil }
                .joined(separator: "\n")
            return text.isEmpty ? payload["text"]?.stringValue : text
        case "error":
            return payload["error"]?.stringValue ?? payload["message"]?.stringValue
        case "tool_use", "tool_start":
            return payload["toolName"]?.stringValue ?? payload["name"]?.stringValue
        default:
            return nil
        }
    }
}
