import CatCafeKit
import SwiftUI
import UIKit

/// One thing an earlier pairing's folder holds, read for showing him.
private struct EarlierItem: Identifiable {
    enum Kind { case draft, unconfirmed, pictures, files, newConversation }
    let id: String
    let kind: Kind
    let conversationId: String
    let text: String
    let images: [UIImage]
    let fileNames: [String]

    static func read(_ pairing: EarlierPairing) -> [EarlierItem] {
        pairing.fileNames.flatMap { name -> [EarlierItem] in
            guard let unsent = LocalKeys.Unsent(fileName: name), let data = pairing.read(name) else { return [] }
            let decoder = JSONDecoder()
            let conversation = unsent.conversationId
            switch unsent {
            case .pendingDraft:
                guard let draft = try? decoder.decode(PendingDraft.self, from: data),
                      !draft.text.isEmpty || draft.quote != nil else { return [] }
                let text = draft.text.isEmpty ? (draft.quote.map { "引用：\($0.text)" } ?? "") : draft.text
                return [EarlierItem(id: name, kind: .draft, conversationId: conversation, text: text, images: [], fileNames: [])]
            case .legacyDraft:
                let text = String(decoding: data, as: UTF8.self)
                return text.isEmpty ? [] : [EarlierItem(id: name, kind: .draft, conversationId: conversation, text: text, images: [], fileNames: [])]
            case .outbox:
                let pending = (try? decoder.decode([PendingMessage].self, from: data)) ?? []
                return pending.map {
                    EarlierItem(id: name + $0.clientId, kind: .unconfirmed, conversationId: conversation, text: $0.text,
                                images: ($0.images ?? []).compactMap { UIImage(data: $0.data) },
                                fileNames: ($0.files ?? []).map(\.name))
                }
            case .pictures:
                let images = ((try? decoder.decode([OutgoingImage].self, from: data)) ?? []).compactMap { UIImage(data: $0.data) }
                return images.isEmpty ? [] : [EarlierItem(id: name, kind: .pictures, conversationId: conversation, text: "", images: images, fileNames: [])]
            case .files:
                let files = (try? decoder.decode([OutgoingFile].self, from: data)) ?? []
                return files.isEmpty ? [] : [EarlierItem(id: name, kind: .files, conversationId: conversation, text: "", images: [], fileNames: files.map(\.name))]
            case .newConversationDraft:
                guard let draft = try? decoder.decode(NewConversationDraft.self, from: data) else { return [] }
                let allText = [draft.inFlight?.text, draft.text]
                    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                    .joined(separator: "\n\n")
                let allPictures = ((draft.inFlight?.pictures ?? []) + draft.pictures).compactMap { UIImage(data: $0.data) }
                let allFiles = ((draft.inFlight?.files ?? []) + draft.files).map(\.name)
                guard !allText.isEmpty || !allPictures.isEmpty || !allFiles.isEmpty else { return [] }
                return [EarlierItem(id: name, kind: .newConversation, conversationId: "", text: allText, images: allPictures, fileNames: allFiles)]
            }
        }
    }

    var label: String {
        switch kind {
        case .draft: String(localized: "草稿")
        case .unconfirmed: String(localized: "没确认送到")
        case .pictures: String(localized: "没发的图")
        case .files: String(localized: "没发的文件")
        case .newConversation: String(localized: "新对话草稿")
        }
    }
}

private extension EarlierPairing {
    var name: String { macName ?? String(localized: "之前那台 Mac") }
}

/// In 「全部」: other pairings' folders that still hold his unsent words. Absent when there is none.
struct EarlierPairingSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if !app.earlier.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("之前配对时没发出去的").font(Fonts.section).foregroundStyle(Palette.muted).padding(.horizontal, 4)
                ForEach(app.earlier) { pairing in
                    NavigationLink {
                        EarlierPairingView(pairing: pairing)
                    } label: {
                        row(pairing)
                    }
                    .accessibilityIdentifier("earlierPairing")
                }
            }
        }
    }

    private func row(_ pairing: EarlierPairing) -> some View {
        let items = EarlierItem.read(pairing)
        let words = items.filter { !$0.text.isEmpty }.count
        let pictures = items.reduce(0) { $0 + $1.images.count }
        let files = items.reduce(0) { $0 + $1.fileNames.count }
        return HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(pairing.name) · \(summary(words: words, pictures: pictures, files: files))")
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.body)
                    .lineLimit(1)
                if let closedAt = pairing.closedAt {
                    Text("\(closedAt.formatted(.relative(presentation: .named)))断开")
                        .font(Fonts.meta)
                        .foregroundStyle(Palette.muted)
                }
            }
            Spacer()
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.muted)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
    }

    private func summary(words: Int, pictures: Int, files: Int) -> String {
        var parts: [String] = []
        if words > 0 { parts.append(String(localized: "\(words) 段话")) }
        if pictures > 0 { parts.append(String(localized: "\(pictures) 张图")) }
        if files > 0 { parts.append(String(localized: "\(files) 个文件")) }
        return parts.isEmpty ? String(localized: "未发内容") : parts.joined(separator: "、")
    }
}

/// One earlier pairing's words and pictures, read-only: copy the words, share the pictures.
struct EarlierPairingView: View {
    @Environment(AppModel.self) private var app
    let pairing: EarlierPairing

    var body: some View {
        let items = EarlierItem.read(pairing)
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Text("这些留在这台手机上，不会发到现在这台 Mac。要用就拷贝出来，在对话里重新发。")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text(item.label).font(Fonts.meta).foregroundStyle(Palette.warningText)
                            if let title = pairing.titles[item.conversationId] {
                                Text("· \(title)").font(Fonts.meta).foregroundStyle(Palette.muted).lineLimit(1)
                            }
                            Spacer()
                            if !item.text.isEmpty {
                                Button("拷贝") {
                                    UIPasteboard.general.string = item.text
                                    app.toast = String(localized: "已拷贝")
                                }
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(Palette.primaryActive)
                                .accessibilityIdentifier("copyEarlier")
                            }
                        }
                        if !item.text.isEmpty {
                            Text(item.text).font(.system(size: 15)).foregroundStyle(Palette.body).textSelection(.enabled)
                        }
                        if !item.fileNames.isEmpty {
                            HStack(spacing: 6) {
                                Image(systemName: "doc").font(.system(size: 12)).foregroundStyle(Palette.muted)
                                Text(item.fileNames.joined(separator: "、"))
                                    .font(Fonts.meta)
                                    .foregroundStyle(Palette.body)
                                    .lineLimit(2)
                            }
                        }
                        if !item.images.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(Array(item.images.enumerated()), id: \.offset) { _, picture in
                                        let image = Image(uiImage: picture)
                                        ShareLink(item: image, preview: SharePreview(item.label, image: image)) {
                                            image
                                                .resizable()
                                                .scaledToFill()
                                                .frame(width: 64, height: 64)
                                                .clipShape(RoundedRectangle(cornerRadius: 8))
                                        }
                                    }
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
        }
        .background(Palette.surface1)
        .navigationTitle(pairing.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}
