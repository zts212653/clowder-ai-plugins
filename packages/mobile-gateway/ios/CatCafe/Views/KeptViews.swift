import CatCafeKit
import SwiftUI
import UIKit

/// One thing a kept set holds, read for showing him.
private struct KeptItem: Identifiable {
    enum Kind { case draft, unconfirmed, pictures }
    let id: String
    let kind: Kind
    let conversationId: String
    let text: String
    let images: [OutgoingImage]

    static func read(_ set: KeptSet, from disk: DiskStore) -> [KeptItem] {
        set.fileNames.flatMap { name -> [KeptItem] in
            guard let unsent = LocalKeys.Unsent(fileName: name), let data = disk.read(fileName: name, in: set) else { return [] }
            let decoder = JSONDecoder()
            let conversation = unsent.conversationId
            switch unsent {
            case .pendingDraft:
                guard let draft = try? decoder.decode(PendingDraft.self, from: data), !draft.text.isEmpty else { return [] }
                return [KeptItem(id: name, kind: .draft, conversationId: conversation, text: draft.text, images: [])]
            case .legacyDraft:
                let text = String(decoding: data, as: UTF8.self)
                return text.isEmpty ? [] : [KeptItem(id: name, kind: .draft, conversationId: conversation, text: text, images: [])]
            case .outbox:
                let pending = (try? decoder.decode([PendingMessage].self, from: data)) ?? []
                return pending.map {
                    KeptItem(id: name + $0.clientId, kind: .unconfirmed, conversationId: conversation, text: $0.text, images: $0.images ?? [])
                }
            case .pictures:
                let images = (try? decoder.decode([OutgoingImage].self, from: data)) ?? []
                return images.isEmpty ? [] : [KeptItem(id: name, kind: .pictures, conversationId: conversation, text: "", images: images)]
            }
        }
    }

    var label: String {
        switch kind {
        case .draft: String(localized: "草稿")
        case .unconfirmed: String(localized: "没确认送到")
        case .pictures: String(localized: "没发的图")
        }
    }
}

/// In 「全部」: what earlier pairings kept and no pairing took back. Absent when there is none.
struct KeptSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if !app.kept.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline) {
                    Text("之前没发出去的").font(Fonts.section).foregroundStyle(Palette.muted)
                    Spacer()
                }
                .padding(.horizontal, 4)
                ForEach(app.kept) { set in
                    NavigationLink {
                        KeptSetView(set: set)
                    } label: {
                        row(set)
                    }
                    .accessibilityIdentifier("keptSet")
                }
            }
        }
    }

    private func row(_ set: KeptSet) -> some View {
        let items = KeptItem.read(set, from: app.disk)
        let words = items.filter { $0.kind != .pictures }.count
        let pictures = items.reduce(0) { $0 + $1.images.count }
        return HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(summary(words: words, pictures: pictures))
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.body)
                Text("\(set.keptAt.formatted(.relative(presentation: .named)))断开时留下")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
            }
            Spacer()
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.muted)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline))
    }

    private func summary(words: Int, pictures: Int) -> String {
        switch (words, pictures) {
        case (0, let p): String(localized: "\(p) 张图")
        case (let w, 0): String(localized: "\(w) 段话")
        case (let w, let p): String(localized: "\(w) 段话、\(p) 张图")
        }
    }
}

/// One kept set: what it holds, then bring it back or forget it.
struct KeptSetView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let set: KeptSet
    @State private var confirmForget = false

    var body: some View {
        let items = KeptItem.read(set, from: app.disk)
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text(item.label).font(Fonts.meta).foregroundStyle(Palette.warningText)
                            if let title = app.knownConversation(item.conversationId)?.title {
                                Text("· \(title)").font(Fonts.meta).foregroundStyle(Palette.muted).lineLimit(1)
                            }
                        }
                        if !item.text.isEmpty {
                            Text(item.text).font(.system(size: 15)).foregroundStyle(Palette.body).textSelection(.enabled)
                        }
                        if !item.images.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(Array(item.images.enumerated()), id: \.offset) { _, image in
                                        if let picture = UIImage(data: image.data) {
                                            Image(uiImage: picture)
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
                Button {
                    app.bringBack(set)
                    dismiss()
                } label: {
                    Text("放回来").font(.system(size: 15, weight: .semibold)).frame(maxWidth: .infinity).padding(.vertical, 12)
                }
                .buttonStyle(.borderedProminent)
                .tint(Palette.primaryActive)
                .accessibilityIdentifier("bringBack")
                Text("没确认送到的，放回来以后要你点重试才会发。")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
                Button("不要了", role: .destructive) { confirmForget = true }
                    .font(.system(size: 15))
                    .frame(maxWidth: .infinity)
                    .padding(.top, 8)
                    .accessibilityIdentifier("forgetKept")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
        }
        .background(Palette.surface1)
        .navigationTitle("之前没发出去的")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("不要这些了？", isPresented: $confirmForget, titleVisibility: .visible) {
            Button("删掉", role: .destructive) {
                app.forget(set)
                dismiss()
            }
        } message: {
            Text("删掉后找不回来。")
        }
    }
}
