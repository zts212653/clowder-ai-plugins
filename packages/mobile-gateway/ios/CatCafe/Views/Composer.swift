import CatCafeKit
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The floating input at the bottom: paper on the work surface, with `+` attachment sheet
/// (相册 / 拍照 / 文件), floating `@` cat mention picker, grey quote bar, and send button.
struct ComposerBar: View {
    @Environment(AppModel.self) private var app
    @Binding var text: String
    let placeholder: String
    var offline: Bool
    /// True while a non-offline operation (such as creating a new thread) is in flight; keeps the
    /// text field editable for follow-up words while holding the send button and showing `busyText`.
    var busy: Bool = false
    var busyText: String? = nil
    var focused: FocusState<Bool>.Binding
    /// Whom the text goes to, from the host's routing preview; said above the field.
    var routing: ConversationStore.RoutingLine? = nil
    /// Quoted message excerpt waiting to be sent with this message.
    var quote: DraftQuote? = nil
    /// Pictures picked for this message; shown above the field, each with a way to take it out.
    var pictures: [ComposerPicture] = []
    /// Generic files picked for this message; shown above the field as removable chips.
    var files: [ComposerFile] = []
    /// Routable cats in desktop catalog order (`GET /v1/cats`), for `@` completion.
    var mentionCats: [MentionCat] = []
    /// Cats that have spoken in this conversation (most recent first).
    var inThreadCatIds: [String] = []
    /// Whether `@thread` should appear in the `@` picker (false on New Conversation).
    var includeThreadGroup: Bool = true
    /// Callbacks for attachments and quote.
    var onPick: ((ComposerPicture) -> Void)? = nil
    var onRemovePicture: ((ComposerPicture.ID) -> Void)? = nil
    var onPickFile: ((OutgoingFile) -> Void)? = nil
    var onRemoveFile: ((ComposerFile.ID) -> Void)? = nil
    var onClearQuote: (() -> Void)? = nil
    var onNotice: ((String) -> Void)? = nil
    /// Reports whether any photo/camera pick is currently preparing asynchronously.
    var onPreparingChanged: ((Bool) -> Void)? = nil
    var onSend: () -> Void

    @State private var picked: [PhotosPickerItem] = []
    @State private var photoPickerOpen = false
    @State private var cameraOpen = false
    @State private var fileImporterOpen = false
    /// How many photos the picker lets him pick, fixed when it opened.
    @State private var pickerRoom = 1
    /// Picked pictures still being prepared to send.
    @State private var preparing = 0
    @State private var selection: TextSelection?
    @State private var selectionText = ""

    private var hasAttachmentsSupport: Bool { onPick != nil || onPickFile != nil }

    private var hasContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !pictures.isEmpty
            || !files.isEmpty
            || quote != nil
    }

    private var pictureSurplus: Int { max(0, pictures.count - ComposerPicture.maxCount) }
    private var fileSurplus: Int { max(0, files.count - ComposerFile.maxCount) }
    private var totalSurplus: Int { max(0, pictures.count + files.count - ComposerFile.maxTotalAttachments) }
    private var bodyTooLarge: Bool {
        SendLimits.exceedsRequestBodyLimit(
            text: text,
            images: pictures.map(\.image),
            files: files.map(\.file),
            quote: quote?.outgoing
        )
    }

    private var canSend: Bool {
        !offline && !busy && hasContent && routing != .checking && preparing == 0
            && pictureSurplus == 0 && fileSurplus == 0 && totalSurplus == 0 && !bodyTooLarge
    }

    private var cursorUTF16: Int {
        if let selection, selectionText == text {
            switch selection.indices {
            case .selection(let range):
                if let offset = Self.safeUTF16Offset(of: range.upperBound, in: text) {
                    return offset
                }
            case .multiSelection(let rangeSet):
                if let upper = rangeSet.ranges.last?.upperBound,
                   let offset = Self.safeUTF16Offset(of: upper, in: text) {
                    return offset
                }
            @unknown default:
                break
            }
        }
        return text.utf16.count
    }

    /// Resolves a `String.Index` to a UTF-16 offset without ever subscripting with a potentially stale index.
    private static func safeUTF16Offset(of index: String.Index, in string: String) -> Int? {
        if index == string.endIndex { return string.utf16.count }
        var cur = string.startIndex
        var utf16 = 0
        while cur < string.endIndex {
            if cur == index { return utf16 }
            utf16 += string[cur].utf16.count
            cur = string.index(after: cur)
        }
        return nil
    }

    private var activeMention: (trigger: MentionTrigger, options: [MentionOption])? {
        guard !mentionCats.isEmpty,
              let trigger = MentionPicker.detectTrigger(in: text, cursorUTF16: cursorUTF16)
        else { return nil }
        let options = MentionPicker.options(
            cats: mentionCats,
            inThreadCatIds: inThreadCatIds,
            query: trigger.query,
            includeThreadGroup: includeThreadGroup
        )
        return options.isEmpty ? nil : (trigger, options)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let mention = activeMention {
                MentionPopup(options: mention.options) { option in
                    let applied = MentionPicker.apply(option, to: text, trigger: mention.trigger)
                    text = applied.text
                    selectionText = applied.text
                    if let idx = applied.text.utf16.index(applied.text.utf16.startIndex, offsetBy: applied.cursorUTF16, limitedBy: applied.text.utf16.endIndex) {
                        selection = TextSelection(insertionPoint: idx)
                    }
                    focused.wrappedValue = true
                }
                .padding(.horizontal, 12)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            composerBox
                .padding(.horizontal, 12)
        }
        .padding(.top, 6)
        .padding(.bottom, 6)
        .onChange(of: selection) { _, _ in
            selectionText = text
        }
        .onChange(of: text) { _, newValue in
            if selectionText != newValue { selection = nil }
        }
        .animation(.easeOut(duration: 0.16), value: activeMention?.options.map(\.id))
        .animation(.easeOut(duration: 0.16), value: quote)
        .onChange(of: preparing > 0) { _, isPreparing in
            onPreparingChanged?(isPreparing)
        }
        .photosPicker(isPresented: $photoPickerOpen, selection: $picked, maxSelectionCount: max(1, pickerRoom),
                      selectionBehavior: .ordered, matching: .images)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            // Freeze the pick callback (and its originating draft/session ownership) BEFORE async prepare starts.
            let pickCallback = onPick
            preparing += items.count
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self),
                       let picture = await ComposerPicture.prepare(data) {
                        #if DEBUG
                        if let ms = ProcessInfo.processInfo.environment["CATCAFE_PREPARE_DELAY_MS"].flatMap(Int.init) {
                            try? await Task.sleep(for: .milliseconds(ms))
                        }
                        #endif
                        pickCallback?(picture)
                    }
                    preparing -= 1
                }
            }
        }
        .fullScreenCover(isPresented: $cameraOpen) {
            CameraPicker { image in
                cameraOpen = false
                guard let data = image.jpegData(compressionQuality: 0.9) else { return }
                let pickCallback = onPick
                preparing += 1
                Task {
                    if let picture = await ComposerPicture.prepare(data) {
                        pickCallback?(picture)
                    }
                    preparing -= 1
                }
            } onCancel: {
                cameraOpen = false
            }
            .ignoresSafeArea()
        }
        .fileImporter(isPresented: $fileImporterOpen, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            handleImportedFiles(result)
        }
    }

    private var composerBox: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let quote {
                QuoteComposerBar(quote: quote) {
                    onClearQuote?()
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            if let routing, !offline, hasContent { routingLine(routing) }
            if !pictures.isEmpty || preparing > 0 { pictureStrip }
            if !files.isEmpty { fileStrip }
            if pictureSurplus > 0 {
                Text("一条最多 \(ComposerPicture.maxCount) 张图，先去掉 \(pictureSurplus) 张再发")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.warningText)
                    .padding(.leading, 8)
                    .accessibilityIdentifier("composerTooManyPictures")
            } else if fileSurplus > 0 {
                Text("一条最多附 \(ComposerFile.maxCount) 个文件，先去掉 \(fileSurplus) 个再发")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.warningText)
                    .padding(.leading, 8)
                    .accessibilityIdentifier("composerTooManyFiles")
            } else if totalSurplus > 0 {
                Text("一条最多附 \(ComposerFile.maxTotalAttachments) 个图片或文件，先去掉 \(totalSurplus) 个再发")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.warningText)
                    .padding(.leading, 8)
                    .accessibilityIdentifier("composerTooManyAttachments")
            } else if bodyTooLarge {
                Text("这条附件总大小超过单次发送上限（60 MB），先去掉部分附件再发")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.warningText)
                    .padding(.leading, 8)
                    .accessibilityIdentifier("composerBodyTooLarge")
            }
            HStack(alignment: .bottom, spacing: 8) {
                if hasAttachmentsSupport { plusButton }
                TextField(placeholder, text: $text, selection: $selection, axis: .vertical)
                    .font(.system(size: 16))
                    .foregroundStyle(Palette.ink)
                    .tint(Palette.primary)
                    .lineLimit(1...6)
                    .focused(focused)
                    .padding(.vertical, 9)
                    .padding(.leading, hasAttachmentsSupport ? 2 : 8)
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
                .accessibilityLabel(app.todo.t("chatComposerCopy.send"))
                .accessibilityIdentifier("composerSend")
            }
            if busy {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text(busyText ?? app.todo.t("workConversationCopy.sending"))
                }
                .font(Fonts.meta)
                .foregroundStyle(Palette.muted)
                .padding(.leading, 8)
                .padding(.bottom, 2)
                .accessibilityIdentifier("composerBusy")
            } else if offline {
                Text(app.todo.mobileText(hasContent ? "mobile.offline.localDraft" : "mobile.offline.connectToSend"))
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
                    .padding(.leading, 8)
                    .padding(.bottom, 2)
                    .accessibilityIdentifier("composerOfflineNotice")
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 6)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(Palette.hairlineStrong))
        .shadow(color: Palette.ink.opacity(0.08), radius: 14, y: 6)
    }

    private func send() {
        guard canSend else { return }
        onSend()
    }

    private var plusButton: some View {
        Menu {
            if onPick != nil {
                Button {
                    focused.wrappedValue = false
                    openPhotos()
                } label: {
                    Label("相册", systemImage: "photo.on.rectangle")
                }
                Button {
                    focused.wrappedValue = false
                    openCamera()
                } label: {
                    Label("拍照", systemImage: "camera")
                }
            }
            if onPickFile != nil {
                Button {
                    focused.wrappedValue = false
                    openFiles()
                } label: {
                    Label("文件", systemImage: "doc")
                }
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(Palette.ink)
                .frame(width: 36, height: 36)
                .background(Palette.surface2, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(app.todo.t("chatComposerCopy.upload"))
        .accessibilityIdentifier("composerPlus")
    }

    private func openPhotos() {
        let totalRoom = max(0, ComposerFile.maxTotalAttachments - pictures.count - files.count - preparing)
        let photoRoom = min(totalRoom, max(0, ComposerPicture.maxCount - pictures.count - preparing))
        guard photoRoom > 0 else {
            onNotice?("一条最多附 \(ComposerPicture.maxCount) 张图（图片和文件合计最多 \(ComposerFile.maxTotalAttachments) 个）")
            return
        }
        pickerRoom = photoRoom
        photoPickerOpen = true
    }

    private func openCamera() {
        let totalRoom = max(0, ComposerFile.maxTotalAttachments - pictures.count - files.count - preparing)
        let photoRoom = min(totalRoom, max(0, ComposerPicture.maxCount - pictures.count - preparing))
        guard photoRoom > 0 else {
            onNotice?("一条最多附 \(ComposerPicture.maxCount) 张图（图片和文件合计最多 \(ComposerFile.maxTotalAttachments) 个）")
            return
        }
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            onNotice?("这台设备现在用不了相机")
            return
        }
        cameraOpen = true
    }

    private func openFiles() {
        let fileRoom = max(0, ComposerFile.maxCount - files.count)
        let totalRoom = max(0, ComposerFile.maxTotalAttachments - pictures.count - files.count - preparing)
        guard fileRoom > 0 else {
            onNotice?("一条最多附 \(ComposerFile.maxCount) 个文件")
            return
        }
        guard totalRoom > 0 else {
            onNotice?("一条最多附 \(ComposerFile.maxTotalAttachments) 个图片或文件")
            return
        }
        fileImporterOpen = true
    }

    private func handleImportedFiles(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result else { return }
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url), !data.isEmpty else {
                onNotice?("没能读取「\(url.lastPathComponent)」")
                continue
            }
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            onPickFile?(OutgoingFile(name: url.lastPathComponent, type: mime, data: data))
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

    private var fileStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(files) { item in
                    HStack(spacing: 6) {
                        Image(systemName: "doc")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(Palette.primary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(item.name)
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(Palette.ink)
                                .lineLimit(1)
                                .frame(maxWidth: 150, alignment: .leading)
                            Text(item.sizeText)
                                .font(.system(size: 11))
                                .foregroundStyle(Palette.faint)
                        }
                        Button {
                            onRemoveFile?(item.id)
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(Palette.muted)
                                .frame(width: 20, height: 20)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("移除文件 \(item.name)")
                    }
                    .padding(.leading, 9)
                    .padding(.trailing, 5)
                    .padding(.vertical, 6)
                    .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.hairline))
                    .accessibilityIdentifier("composerFile")
                }
            }
            .padding(.top, 4)
            .padding(.horizontal, 8)
        }
    }

    @ViewBuilder private func routingLine(_ line: ConversationStore.RoutingLine) -> some View {
        switch line {
        case .ready(let preview): previewLine(preview)
        case .checking: quietLine("paperplane", app.todo.t("composerRoutingCopy.confirming"))
        case .unknown: quietLine("questionmark.circle", app.todo.t("composerRoutingCopy.unavailable"))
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

    private func previewLine(_ routing: RoutingPreview) -> some View {
        let separator = app.todo.language == .en ? ", " : "、"
        let names = routing.targets.map(\.name).joined(separator: separator)
        let blocked = routing.unavailable.map(\.name).joined(separator: separator)
        let target = app.todo.t("composerRoutingCopy.sendTo") + " " + names
        let explanation = routing.reasonCopyKey.map { app.todo.t($0, args: [.string(names)]) }
        return HStack(alignment: .firstTextBaseline, spacing: 5) {
            Image(systemName: blocked.isEmpty ? "paperplane" : "exclamationmark.circle").font(.system(size: 11))
            if !blocked.isEmpty {
                let redirected = !routing.requiresConfirmation && !names.isEmpty
                Text(redirected
                     ? app.todo.t("composerRoutingCopy.unavailableRedirect", args: [.string(blocked), .string(names)])
                     : app.todo.t("composerRoutingCopy.unavailablePluginOnly", args: [.string(blocked)]))
                    .foregroundStyle(Palette.warningText)
            } else if !names.isEmpty {
                Text(target).foregroundStyle(Palette.muted)
                if let explanation {
                    Text(verbatim: "· " + explanation).foregroundStyle(Palette.faint)
                }
            }
        }
        .font(Fonts.meta)
        .lineLimit(2)
        .padding(.leading, 8)
        .padding(.top, 2)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("composerRecipient")
    }
}

/// Grey warm quote strip sitting directly above the composer while quoting a message excerpt.
struct QuoteComposerBar: View {
    @Environment(AppModel.self) private var app
    let quote: DraftQuote
    var onClear: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                if let author = quote.authorName, !author.isEmpty {
                    Text(app.todo.t("replyBodyCopy.replyBy", args: [.string(author)]))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Palette.primaryActive)
                }
                Text(quote.text)
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.body)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
            .padding(.leading, 9)
            .overlay(alignment: .leading) {
                Capsule()
                    .fill(Palette.primary)
                    .frame(width: 2.5)
                    .padding(.vertical, 1)
            }
            Spacer(minLength: 4)
            Button(action: onClear) {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Palette.muted)
                    .frame(width: 24, height: 24)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(app.todo.t("replyBodyCopy.remove", args: [.string(app.todo.t("replyBodyCopy.quote"))]))
            .accessibilityIdentifier("clearQuoteButton")
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Palette.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composerQuoteBar")
    }
}

/// Floating `@` cat mention picker matching v6 `.mpop` style above the composer.
struct MentionPopup: View {
    let options: [MentionOption]
    var onSelect: (MentionOption) -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 2) {
                ForEach(Array(options.prefix(12).enumerated()), id: \.element.id) { index, option in
                    Button {
                        onSelect(option)
                    } label: {
                        row(option, highlight: index == 0)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("mentionOption-\(option.handle)")
                }
            }
            .padding(6)
        }
        .frame(maxHeight: 220)
        .fixedSize(horizontal: false, vertical: true)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.hairlineStrong))
        .shadow(color: Color(red: 60 / 255, green: 40 / 255, blue: 20 / 255, opacity: 0.14), radius: 14, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mentionPopup")
    }

    @ViewBuilder private func row(_ option: MentionOption, highlight: Bool) -> some View {
        HStack(spacing: 10) {
            switch option {
            case .cat(let cat, let inThread):
                AvatarView(cat: CatRef(id: cat.id, name: cat.name, model: cat.model, avatarUrl: cat.avatarUrl), size: 26, ring: false)
                Text(cat.name)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(1)
                if inThread {
                    Text("本帖")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Palette.primaryActive)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Palette.primarySoft, in: Capsule())
                }
                Spacer(minLength: 6)
                Text(cat.handle)
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.faint)
                    .lineLimit(1)
            case .group(let group):
                Image(systemName: "person.2")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Palette.primary)
                    .frame(width: 26, height: 26)
                    .background(Palette.primarySoft, in: Circle())
                VStack(alignment: .leading, spacing: 1) {
                    Text(group.label)
                        .font(.system(size: 14.5, weight: .medium))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                    Text(group.subtitle)
                        .font(.system(size: 11.5))
                        .foregroundStyle(Palette.faint)
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                Text(group.handle)
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.faint)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(highlight ? Palette.surface2 : Color.clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .contentShape(Rectangle())
    }
}

/// System camera wrapper for the composer `+` menu.
private struct CameraPicker: UIViewControllerRepresentable {
    var onCapture: (UIImage) -> Void
    var onCancel: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onCapture: onCapture, onCancel: onCancel) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onCapture: (UIImage) -> Void
        let onCancel: () -> Void

        init(onCapture: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
            self.onCapture = onCapture
            self.onCancel = onCancel
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage {
                onCapture(image)
            } else {
                onCancel()
            }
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
    @Environment(AppModel.self) private var app
    var onUseHost: () -> Void
    var onUseLocal: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(Palette.warning).frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 6) {
                Text(app.todo.t("chatComposerCopy.draftConflictTitle"))
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                choice(app.todo.t("chatComposerCopy.draftConflictRemoteLabel"), id: "useHostDraft", action: onUseHost)
                choice(app.todo.t("chatComposerCopy.draftConflictLocalLabel"), id: "useLocalDraft", action: onUseLocal)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 7)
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
            .frame(minHeight: 30)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Palette.hairlineStrong))
            .buttonStyle(.plain)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier(id)
    }
}
