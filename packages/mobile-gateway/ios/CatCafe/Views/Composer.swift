import CatCafeKit
import PhotosUI
import SwiftUI

/// The floating input at the bottom: the brightest thing on screen (paper on the work surface).
/// Voice input in this version is the keyboard's own dictation.
struct ComposerBar: View {
    @Binding var text: String
    let placeholder: String
    var offline: Bool
    var focused: FocusState<Bool>.Binding
    /// Whom the text goes to, from the host's routing preview; said above the field. While it is being
    /// checked for the current text, the send waits (what the owner sees is what is sent).
    var routing: ConversationStore.RoutingLine? = nil
    /// Pictures picked for this message; shown above the field, each with a way to take it out.
    var pictures: [ComposerPicture] = []
    /// Set where a message may carry pictures: the photo button then shows, and a picked one comes here.
    var onPick: ((ComposerPicture) -> Void)? = nil
    var onRemovePicture: ((ComposerPicture.ID) -> Void)? = nil
    var onSend: () -> Void

    @State private var picked: [PhotosPickerItem] = []
    @State private var pickerOpen = false
    /// How many the picker lets him pick, fixed when it opened.
    @State private var pickerRoom = 1
    /// Picked pictures still being made ready to send.
    @State private var preparing = 0

    private var hasContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pictures.isEmpty
    }

    /// Pictures past what one message takes (some came back while others were picked).
    private var surplus: Int { max(0, pictures.count - ComposerPicture.maxCount) }

    private var canSend: Bool {
        !offline && hasContent && routing != .checking && preparing == 0 && surplus == 0
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let routing, !offline, hasContent { routingLine(routing) }
            if !pictures.isEmpty || preparing > 0 { pictureStrip }
            if surplus > 0 {
                Text("一条最多 \(ComposerPicture.maxCount) 张，先去掉 \(surplus) 张再发")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.warningText)
                    .padding(.leading, 8)
                    .accessibilityIdentifier("composerTooManyPictures")
            }
            HStack(alignment: .bottom, spacing: 8) {
                if onPick != nil { photoButton }
                TextField(placeholder, text: $text, axis: .vertical)
                    .font(.system(size: 16))
                    .foregroundStyle(Palette.ink)
                    .tint(Palette.primary)
                    .lineLimit(1...6)
                    .focused(focused)
                    .padding(.vertical, 9)
                    .padding(.leading, 8)
                    .accessibilityLabel(placeholder)
                    .accessibilityIdentifier("composerField")
                Button(action: send) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(canSend ? Palette.canvas : Palette.muted)
                        .frame(width: 36, height: 36)
                        .background(canSend ? Palette.primary : Palette.surface3, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel("发送")
                .accessibilityIdentifier("composerSend")
            }
            if offline {
                Text(text.isEmpty ? "连上家里才能发送" : "草稿已保存在本机，连上即可发送")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
                    .padding(.leading, 8)
                    .padding(.bottom, 2)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 6)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(Palette.hairlineStrong))
        .shadow(color: Palette.ink.opacity(0.08), radius: 14, y: 6)
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 6)
    }

    private func send() {
        guard canSend else { return }
        onSend()
    }

    /// Opens Photos (screenshots are there too); up to four pictures a message. How many it lets him pick is fixed
    /// when it opens: a send given back meanwhile does not change it under his fingers, and what he picked is all kept.
    private var photoButton: some View {
        let room = max(0, ComposerPicture.maxCount - pictures.count - preparing)
        return Button {
            pickerRoom = room
            pickerOpen = true
        } label: {
            Image(systemName: "photo")
                .font(.system(size: 17, weight: .regular))
                .foregroundStyle(room > 0 ? Palette.body : Palette.faint)
                .frame(width: 36, height: 36)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(room <= 0)
        .accessibilityLabel("从相册选图")
        .accessibilityIdentifier("composerPhotos")
        .photosPicker(isPresented: $pickerOpen, selection: $picked, maxSelectionCount: max(1, pickerRoom),
                      selectionBehavior: .ordered, matching: .images)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            preparing += items.count
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self),
                       let picture = await ComposerPicture.prepare(data) {
                        #if DEBUG
                        // UI tests only (PictureFlowTests): a slow Photos read, so the Mac can be switched meanwhile.
                        if let ms = ProcessInfo.processInfo.environment["CATCAFE_PREPARE_DELAY_MS"].flatMap(Int.init) {
                            try? await Task.sleep(for: .milliseconds(ms))
                        }
                        #endif
                        onPick?(picture)
                    }
                    preparing -= 1
                }
            }
        }
    }

    private var pictureStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(pictures) { picture in
                    Image(uiImage: picture.thumb)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 60, height: 60)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.hairline))
                        .accessibilityIdentifier("composerPicture")
                        .overlay(alignment: .topTrailing) {
                            Button {
                                onRemovePicture?(picture.id)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 18))
                                    .symbolRenderingMode(.palette)
                                    .foregroundStyle(.white, Palette.ink.opacity(0.7))
                            }
                            .buttonStyle(.plain)
                            .offset(x: 5, y: -5)
                            .accessibilityLabel("不发这张")
                            .accessibilityIdentifier("composerRemovePicture")
                        }
                }
                ForEach(0..<preparing, id: \.self) { _ in
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Palette.surface2)
                        .frame(width: 60, height: 60)
                        .overlay(ProgressView().controlSize(.small))
                        .accessibilityElement()
                        .accessibilityLabel("正在准备图片")
                        .accessibilityIdentifier("composerPreparing")
                }
            }
            .padding(.top, 8)
            .padding(.horizontal, 8)
        }
    }

    @ViewBuilder private func routingLine(_ line: ConversationStore.RoutingLine) -> some View {
        switch line {
        case .ready(let preview): previewLine(preview)
        case .checking: quietLine("paperplane", String(localized: "正在确认发给谁…"))
        case .unknown: quietLine("questionmark.circle", String(localized: "暂时看不到会发给谁：照这条线平常的规则发"))
        }
    }

    private func quietLine(_ symbol: String, _ words: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Image(systemName: symbol).font(.system(size: 11))
            Text(verbatim: words)
        }
        .font(Fonts.meta)
        .foregroundStyle(Palette.faint)
        .lineLimit(1)
        .padding(.leading, 8)
        .padding(.top, 2)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("composerRecipient")
    }

    /// 「发给 奶盖、小太阳」, with why when no @ in the text decides it; @-ed cats the host cannot run in
    /// warning colour.
    private func previewLine(_ routing: RoutingPreview) -> some View {
        let names = routing.targets.map(\.name).joined(separator: "、")
        let blocked = routing.unavailable.map(\.name).joined(separator: "、")
        return HStack(alignment: .firstTextBaseline, spacing: 5) {
            Image(systemName: blocked.isEmpty ? "paperplane" : "exclamationmark.circle").font(.system(size: 11))
            if !blocked.isEmpty {
                Text(routing.requiresConfirmation ? "\(blocked) 现在叫不到，这样发不出去" : "\(blocked) 现在叫不到")
                    .foregroundStyle(Palette.warningText)
            }
            if !names.isEmpty {
                Text("发给 \(names)").foregroundStyle(Palette.muted)
                if let why = Self.why(routing.reason) {
                    Text(verbatim: "· " + why).foregroundStyle(Palette.faint)
                }
            }
        }
        .font(Fonts.meta)
        .lineLimit(1)
        .padding(.leading, 8)
        .padding(.top, 2)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("composerRecipient")
    }

    /// Why the host picked them when no @ in the text did (the desktop's words); nil when the text's own
    /// @s decide it or the reason is one the app does not know.
    static func why(_ reason: String) -> String? {
        switch reason {
        case "previous_user_mentions": String(localized: "你上一次 @ 的")
        case "recent_replier": String(localized: "最近回过你")
        case "preferred_cat", "preferred_parallel", "concierge_preferred": String(localized: "这条线的首选猫")
        case "default_cat": String(localized: "默认猫")
        case "available_participant": String(localized: "这条线里能接的猫")
        default: nil
        }
    }
}

/// Fades the work surface out under the floating composer so text does not collide with it.
struct ComposerBackdrop: View {
    var body: some View {
        LinearGradient(
            stops: [
                .init(color: Palette.surface1.opacity(0), location: 0),
                .init(color: Palette.surface1.opacity(0.92), location: 0.35),
                .init(color: Palette.surface1, location: 1),
            ],
            startPoint: .top, endPoint: .bottom
        )
        .ignoresSafeArea(edges: .bottom)
    }
}

/// Above the composer when another device changed the host draft while this one held its own
/// edit: nothing is saved over either until the owner picks one.
struct DraftConflictBar: View {
    var onUseHost: () -> Void
    var onUseLocal: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(Palette.warning).frame(width: 7, height: 7)
            Text("电脑上也改了草稿")
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(Palette.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
            Spacer(minLength: 4)
            choice("用电脑上的", id: "useHostDraft", action: onUseHost)
            choice("用这里的", id: "useLocalDraft", action: onUseLocal)
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 7)
        // The warning tint over paper, so the history does not show through.
        .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.warningBorder))
        .shadow(color: Palette.ink.opacity(0.06), radius: 8, y: 3)
        .padding(.horizontal, 12)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("draftConflictBar")
    }

    private func choice(_ label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(label, action: action)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(Palette.primaryActive)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Palette.hairlineStrong))
            .buttonStyle(.plain)
            .fixedSize()
            .accessibilityIdentifier(id)
    }
}
