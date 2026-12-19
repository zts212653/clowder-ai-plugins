import CatCafeKit
import SwiftUI

struct HomeTrajectoryTimeline: View {
    @Environment(AppModel.self) private var app
    let timeline: HomeTrajectory
    let onOpenMessage: (String) -> Void

    var body: some View {
        trigger
        if timeline.rows.isEmpty {
            Text(app.todo.t("managedJobCopy.noOutput")).font(.footnote).foregroundStyle(Palette.muted)
        }
        ForEach(timeline.rows) { row in
            switch row.content {
            case .text(let words):
                Text(verbatim: words).font(.footnote).textSelection(.enabled)
            case .tool(let tool):
                toolRow(tool, id: row.id)
            }
        }
    }

    private var trigger: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(app.todo.t("trajectoryCopy.triggerInput")).font(.subheadline.weight(.semibold))
            if let messages = timeline.triggerMessages {
                ForEach(messages) { message in
                    switch message.content {
                    case .available(let excerpt):
                        Text(verbatim: excerpt).textSelection(.enabled)
                        Button(app.todo.t("trajectoryCopy.returnMessage")) { onOpenMessage(message.id) }
                            .foregroundStyle(Palette.primary)
                    case .deleted:
                        Text(app.todo.t("trajectoryCopy.deletedMessage")).foregroundStyle(Palette.muted)
                    case .invisible:
                        Text(app.todo.t("trajectoryCopy.invisibleMessage")).foregroundStyle(Palette.muted)
                    case .missing:
                        Text(app.todo.t("trajectoryCopy.missingMessage")).foregroundStyle(Palette.muted)
                    }
                }
            } else {
                Text(app.todo.t("trajectoryCopy.triggerUnavailable")).foregroundStyle(Palette.muted)
            }
        }
        .font(.footnote)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 8))
    }

    private func toolRow(_ tool: HomeTrajectory.Tool, id: Int) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(verbatim: tool.name ?? app.todo.t("trajectoryCopy.tool")).fontWeight(.semibold)
                Spacer()
                Text(app.todo.t("trajectoryCopy.\(tool.status.rawValue)"))
                    .foregroundStyle(tool.status == .error ? Palette.warningText : Palette.muted)
            }
            if tool.input != nil || tool.result != nil {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 8) {
                        if let input = tool.inputText { toolContent(input) }
                        if let result = tool.resultText { toolContent(result) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 6)
                } label: {
                    Text(app.todo.t("trajectoryCopy.toolDetails"))
                }
                .tint(Palette.primary)
                .accessibilityIdentifier("homeToolDetails-\(id)")
            }
        }
        .font(.footnote)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 8))
    }

    private func toolContent(_ text: String) -> some View {
        Text(verbatim: text)
            .font(.system(.footnote, design: .monospaced))
            .textSelection(.enabled)
    }
}
