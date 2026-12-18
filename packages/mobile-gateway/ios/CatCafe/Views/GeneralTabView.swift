import CatCafeKit
import SwiftUI

/// v6 Screen 3: the dedicated 「总」 bottom tab.
/// Opens the conversation carrying the 「总」 label directly; when none is tagged yet, asks the owner
/// which conversation is their 「总」 without guessing by title.
struct GeneralTabView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if let generalId = app.home?.generalConversationId {
            ConversationScreen(
                store: app.store(for: generalId),
                focusMessageId: nil,
                embeddedAsGeneral: true
            )
            .id("general-\(generalId)")
            .onAppear {
                if let conv = app.home?.generalConversation ?? app.knownConversation(generalId) {
                    app.seed(conv)
                }
            }
        } else {
            GeneralPickerView()
        }
    }
}

/// Shown on the 「总」 tab when no conversation carries the 「总」 label yet.
/// Lists pinned and recent conversations as-is without guessing by title.
struct GeneralPickerView: View {
    @Environment(AppModel.self) private var app
    @State private var extra: [Conversation] = []
    @State private var loading = false
    @State private var selectingId: String?

    var body: some View {
        VStack(spacing: 0) {
            OfflineBar()
            topBar
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(spacing: 8) {
                        CatTabIcon(active: true)
                            .scaleEffect(1.5)
                            .frame(width: 48, height: 48)
                            .background(Palette.canvas, in: Circle())
                            .overlay(Circle().strokeBorder(Palette.hairline))
                        Text("哪条是你的「总」？")
                            .font(.system(size: 19, weight: .semibold))
                            .foregroundStyle(Palette.ink)
                        Text("选一次就行。以后点底下的「总」直接进这条线，随时可在对话右上角「⋯」里改换。")
                            .font(.system(size: 13.5))
                            .foregroundStyle(Palette.muted)
                            .multilineTextAlignment(.center)
                            .lineSpacing(3)
                            .padding(.horizontal, 12)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 20)
                    .padding(.bottom, 8)

                    let pinned = pinnedCandidates
                    if !pinned.isEmpty {
                        sectionHeader("置顶")
                        candidateGroup(pinned)
                    }

                    let recent = recentCandidates(excluding: Set(pinned.map(\.id)))
                    if !recent.isEmpty {
                        sectionHeader("最近")
                        candidateGroup(recent)
                    } else if loading {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    } else if pinned.isEmpty {
                        Text("还没有可选的对话。点右上角开一条新对话吧。")
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 24)
            }
            .background(Palette.surface1.ignoresSafeArea())
        }
        .background(Palette.surface1.ignoresSafeArea())
        .task { await loadCandidates() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("generalPicker")
    }

    private var topBar: some View {
        HStack(spacing: 12) {
            HeaderCircleButton(systemName: "line.3.horizontal", accessibilityLabel: "打开抽屉", identifier: "drawerButton") {
                withAnimation(.easeOut(duration: 0.22)) { app.drawerOpen = true }
            }
            Spacer()
            Text("总")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Palette.ink)
            Spacer()
            HeaderCircleButton(systemName: "square.and.pencil", accessibilityLabel: "新对话", identifier: "newConversationButton") {
                app.openNewConversation()
            }
        }
        .padding(.horizontal, 18)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .background(Palette.surface1)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(Fonts.section)
            .foregroundStyle(Palette.muted)
            .padding(.horizontal, 4)
    }

    private func candidateGroup(_ list: [Conversation]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(list.enumerated()), id: \.element.id) { index, conv in
                if index > 0 {
                    Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, 54)
                }
                Button {
                    guard selectingId == nil else { return }
                    selectingId = conv.id
                    Task {
                        _ = await app.setGeneral(conv)
                        selectingId = nil
                    }
                } label: {
                    HStack(spacing: 12) {
                        CatAvatarOrBlank(cat: conv.cat, size: 34)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(displayName(for: conv))
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(Palette.ink)
                                .lineLimit(1)
                            if let cat = conv.cat {
                                Text(cat.nameWithModel)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(Palette.muted)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 6)
                        if selectingId == conv.id {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(Palette.faint)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("pickGeneral-\(conv.id)")
            }
        }
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.hairline))
    }

    private var pinnedCandidates: [Conversation] {
        var out: [Conversation] = []
        var seen = Set<String>()
        for star in app.home?.v6PinnedRows ?? [] where seen.insert(star.id).inserted {
            out.append(star.conversation)
        }
        for conv in extra where conv.homePinned && seen.insert(conv.id).inserted {
            out.append(conv)
        }
        return out
    }

    private func recentCandidates(excluding excluded: Set<String>) -> [Conversation] {
        var out: [Conversation] = []
        var seen = excluded
        for star in app.home?.v6UnpinnedRows ?? [] where seen.insert(star.id).inserted {
            out.append(star.conversation)
        }
        for conv in extra where seen.insert(conv.id).inserted {
            out.append(conv)
        }
        return Array(out.prefix(20))
    }

    private func displayName(for conversation: Conversation) -> String {
        if let star = app.home?.stars.first(where: { $0.id == conversation.id }), !star.name.isEmpty {
            return star.name
        }
        return conversation.title
    }

    private func loadCandidates() async {
        guard let client = app.client, extra.isEmpty, !loading else { return }
        loading = true
        defer { loading = false }
        if let page = try? await client.allConversations(cursor: nil) {
            extra = page.conversations
        }
    }
}

/// v6 Screen 7 shell for PR1: keeps the 3-tab bar honest until PR2 brings the full works grid and viewer.
struct WorksTabView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(spacing: 0) {
            OfflineBar()
            HStack(spacing: 12) {
                HeaderCircleButton(systemName: "line.3.horizontal", accessibilityLabel: "打开抽屉", identifier: "drawerButton") {
                    withAnimation(.easeOut(duration: 0.22)) { app.drawerOpen = true }
                }
                Spacer()
                HeaderCircleButton(systemName: "square.and.pencil", accessibilityLabel: "新对话", identifier: "newConversationButton") {
                    app.openNewConversation()
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 6)
            .padding(.bottom, 6)

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("作品")
                        .font(.system(size: 28, weight: .semibold))
                        .foregroundStyle(Palette.ink)
                        .padding(.horizontal, 4)

                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 10) {
                            Image(systemName: "square.grid.2x2")
                                .font(.system(size: 20, weight: .medium))
                                .foregroundStyle(Palette.primary)
                            Text("作品格将在下一批上线")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(Palette.ink)
                        }
                        Text("猫猫画的图、视频、网页和报告都会收在这里，可以按版本翻看和划字批注。现在聊天里的图片已经可以直接点开放大。")
                            .font(.system(size: 14))
                            .foregroundStyle(Palette.muted)
                            .lineSpacing(4)
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.hairline))
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
            }
            .background(Palette.surface1.ignoresSafeArea())
        }
        .background(Palette.surface1.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("worksPlaceholder")
    }
}
