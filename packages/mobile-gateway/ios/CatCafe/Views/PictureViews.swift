import CatCafeKit
import SwiftUI
import UIKit

/// Pictures in a message (a cat's gallery, or the pictures a message carries): one shown at its own
/// shape, several as a grid of squares. Tapping one opens it full screen.
struct ImagesBlockView: View {
    let images: MessageBlock.Images
    /// The owner's pictures sit at the trailing edge, a cat's at the leading edge.
    var trailing = false
    @State private var opened: PictureViewer.Start?

    var body: some View {
        VStack(alignment: trailing ? .trailing : .leading, spacing: 6) {
            if let title = images.title, !title.isEmpty {
                Text(title)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(Palette.body)
                    .lineLimit(2)
                    .multilineTextAlignment(trailing ? .trailing : .leading)
            }
            PictureGrid(count: images.items.count, alignment: trailing ? .trailing : .leading) { index, single in
                RemotePicture(item: images.items[index], single: single) { opened = .init(index: index) }
            }
        }
        .frame(maxWidth: .infinity, alignment: trailing ? .trailing : .leading)
        .fullScreenCover(item: $opened) { start in
            PictureViewer(items: images.items, title: images.title, index: start.index)
        }
    }
}

/// Lays out picture tiles: one at its own shape (within a box), several as a grid of squares.
struct PictureGrid<Tile: View>: View {
    let count: Int
    /// The side a lone picture narrower than the box keeps to.
    var alignment: HorizontalAlignment = .leading
    @ViewBuilder var tile: (_ index: Int, _ single: Bool) -> Tile

    static var width: CGFloat { 264 }

    var body: some View {
        if count == 1 {
            tile(0, true)
                .frame(maxWidth: Self.width, maxHeight: 320, alignment: Alignment(horizontal: alignment, vertical: .center))
        } else {
            let columns = Array(repeating: GridItem(.flexible(), spacing: 4), count: count >= 5 ? 3 : 2)
            LazyVGrid(columns: columns, spacing: 4) {
                ForEach(0..<count, id: \.self) { index in
                    Color.clear
                        .aspectRatio(1, contentMode: .fit)
                        .overlay { tile(index, false) }
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
            }
            .frame(width: Self.width)
        }
    }
}

/// One picture from the gateway: loading, shown, or 「没取到」 with a tap to try again.
struct RemotePicture: View {
    @Environment(AppModel.self) private var app
    let item: MessageBlock.Images.Item
    var single: Bool
    var onOpen: () -> Void

    var body: some View {
        let state = app.pictures.state(for: item.src)
        Group {
            switch state {
            case .loaded(let image)?:
                Button(action: onOpen) { PictureFace(image: image, single: single) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(item.alt ?? item.caption ?? String(localized: "图片"))
                    .accessibilityHint("点开看大图")
            case .failed?:
                Button {
                    Task { await app.pictures.load(item.src, again: true) }
                } label: {
                    placeholder {
                        VStack(spacing: 4) {
                            Image(systemName: "photo").font(.system(size: 18))
                            Text("没取到，点一下重试").font(Fonts.meta)
                        }
                        .foregroundStyle(Palette.muted)
                    }
                }
                .buttonStyle(.plain)
            case .gone?:
                Button {
                    Task { await app.pictures.load(item.src, again: true) }
                } label: {
                    placeholder {
                        Text("这张图已经看不到了").font(Fonts.meta).foregroundStyle(Palette.muted)
                    }
                }
                .buttonStyle(.plain)
            case .notPicture?:
                if single {
                    UnsupportedLine(title: item.alt ?? item.caption)
                } else {
                    placeholder {
                        Text("手机上还看不了").font(Fonts.meta).foregroundStyle(Palette.muted)
                    }
                }
            default:
                placeholder { ProgressView().controlSize(.small) }
            }
        }
        .accessibilityIdentifier("picture")
        .task(id: item.src) { await app.pictures.load(item.src) }
    }

    private func placeholder<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        RoundedRectangle(cornerRadius: single ? 12 : 8, style: .continuous)
            .fill(Palette.surface2)
            .overlay(content())
            .aspectRatio(single ? 4 / 3 : 1, contentMode: .fit)
            .frame(maxWidth: single ? PictureGrid<EmptyView>.width : .infinity)
    }
}

/// A picture the owner is sending from this phone (its own bytes, before the host has it).
struct LocalPicture: View {
    let data: Data
    var single: Bool
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                PictureFace(image: image, single: single)
            } else {
                RoundedRectangle(cornerRadius: single ? 12 : 8, style: .continuous)
                    .fill(Palette.surface2)
                    .aspectRatio(single ? 4 / 3 : 1, contentMode: .fit)
            }
        }
        .task { image = await PictureCache.decode(data, maxPixels: PictureCache.timelinePixels) }
        .accessibilityIdentifier("pendingPicture")
    }
}

/// The picture itself: at its own shape when it is the only one, filling a square in a grid.
struct PictureFace: View {
    let image: UIImage
    var single: Bool

    var body: some View {
        if single {
            Image(uiImage: image)
                .resizable()
                .aspectRatio(contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.hairline))
        } else {
            Image(uiImage: image)
                .resizable()
                .scaledToFill()
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
                .clipped()
                .contentShape(Rectangle())
        }
    }
}

// MARK: - Viewer

/// Pictures full screen on black: swipe between them, pinch or double-tap to zoom, tap or swipe
/// down to close; share (or save to Photos) from the corner.
struct PictureViewer: View {
    struct Start: Identifiable {
        let index: Int
        var id: Int { index }
    }

    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let items: [MessageBlock.Images.Item]
    var title: String?
    @State var index: Int
    @State private var large: [String: UIImage] = [:]
    @State private var dragged: CGFloat = 0

    var body: some View {
        ZStack {
            Color.black
                .opacity(1 - min(dragged / 500, 0.7))
                .ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(items.indices, id: \.self) { i in
                    page(items[i]).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
            .offset(y: dragged)
            chrome.opacity(dragged > 0 ? 0 : 1)
        }
        .statusBarHidden()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pictureViewer")
    }

    @ViewBuilder private func page(_ item: MessageBlock.Images.Item) -> some View {
        let state = app.pictures.state(for: item.src)
        let gone = state == .gone
        let shown = gone ? nil : large[item.src] ?? {
            if case .loaded(let image)? = state { return image }
            return nil
        }()
        Group {
            if gone {
                Text("这张图已经看不到了").font(.system(size: 15)).foregroundStyle(.white.opacity(0.75))
            } else if let shown {
                ZoomablePicture(image: shown, onClose: { dismiss() }, onDrag: { dragged = $0 }, onDragCancel: {
                    withAnimation(.easeOut(duration: 0.2)) { dragged = 0 }
                })
                .accessibilityLabel(item.alt ?? item.caption ?? String(localized: "图片"))
            } else {
                ProgressView().tint(.white)
            }
        }
        .task(id: item.src) {
            guard large[item.src] == nil, let image = await app.pictures.viewerImage(item.src) else { return }
            large[item.src] = image
        }
    }

    private var current: MessageBlock.Images.Item? { items.indices.contains(index) ? items[index] : nil }

    private var chrome: some View {
        VStack(spacing: 0) {
            HStack {
                roundButton("xmark", label: "关闭") { dismiss() }
                    .accessibilityIdentifier("closePicture")
                Spacer()
                if items.count > 1 {
                    Text(verbatim: "\(index + 1) / \(items.count)")
                        .font(.system(size: 15, weight: .medium).monospacedDigit())
                        .foregroundStyle(.white)
                }
                Spacer()
                if let current, let image = large[current.src] {
                    ShareLink(item: Image(uiImage: image),
                              preview: SharePreview(current.alt ?? title ?? String(localized: "图片"), image: Image(uiImage: image))) {
                        circle("square.and.arrow.up")
                    }
                    .accessibilityLabel("分享或存到相册")
                } else {
                    Color.clear.frame(width: 40, height: 40)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 8)
            Spacer()
            if let words = current.flatMap({ $0.caption ?? $0.alt }) ?? title, !words.isEmpty {
                Text(words)
                    .font(.system(size: 14))
                    .foregroundStyle(.white.opacity(0.9))
                    .lineLimit(3)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 20)
                    .padding(.bottom, 16)
            }
        }
    }

    private func roundButton(_ symbol: String, label: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) { circle(symbol) }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
    }

    private func circle(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 40, height: 40)
            .background(.white.opacity(0.16), in: Circle())
    }
}

/// One picture in the viewer, in a UIScrollView for real pinch zoom. A single tap closes, a double
/// tap zooms in or back out, and a downward swipe while not zoomed pulls the viewer away.
struct ZoomablePicture: UIViewRepresentable {
    let image: UIImage
    var onClose: () -> Void
    var onDrag: (CGFloat) -> Void
    var onDragCancel: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> FittingScrollView {
        let scroll = FittingScrollView()
        let coordinator = context.coordinator
        scroll.delegate = coordinator
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 4
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.decelerationRate = .fast
        scroll.backgroundColor = .clear
        scroll.imageView.image = image
        scroll.addSubview(scroll.imageView)

        let double = UITapGestureRecognizer(target: coordinator, action: #selector(Coordinator.doubleTapped(_:)))
        double.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(double)
        let single = UITapGestureRecognizer(target: coordinator, action: #selector(Coordinator.tapped))
        single.require(toFail: double)
        scroll.addGestureRecognizer(single)
        let pull = UIPanGestureRecognizer(target: coordinator, action: #selector(Coordinator.pulled(_:)))
        pull.delegate = coordinator
        scroll.addGestureRecognizer(pull)
        return scroll
    }

    func updateUIView(_ scroll: FittingScrollView, context: Context) {
        context.coordinator.parent = self
        if scroll.imageView.image !== image {
            scroll.imageView.image = image
            scroll.refit()
        }
    }

    /// Fits its picture to its size whenever the size changes, and keeps it centred while zoomed.
    final class FittingScrollView: UIScrollView {
        let imageView = UIImageView()
        private var fittedSize: CGSize = .zero

        override func layoutSubviews() {
            super.layoutSubviews()
            if bounds.size != fittedSize { refit() }
            centre()
        }

        func refit() {
            guard let image = imageView.image, bounds.width > 0, bounds.height > 0,
                  image.size.width > 0, image.size.height > 0 else { return }
            fittedSize = bounds.size
            zoomScale = 1
            let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
            let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
            imageView.frame = CGRect(origin: .zero, size: size)
            contentSize = size
            centre()
        }

        func centre() {
            let horizontal = max(0, (bounds.width - contentSize.width) / 2)
            let vertical = max(0, (bounds.height - contentSize.height) / 2)
            contentInset = UIEdgeInsets(top: vertical, left: horizontal, bottom: vertical, right: horizontal)
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        var parent: ZoomablePicture

        init(_ parent: ZoomablePicture) { self.parent = parent }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            (scrollView as? FittingScrollView)?.imageView
        }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            (scrollView as? FittingScrollView)?.centre()
        }

        @objc func tapped() { parent.onClose() }

        @objc func doubleTapped(_ gesture: UITapGestureRecognizer) {
            guard let scroll = gesture.view as? FittingScrollView else { return }
            if scroll.zoomScale > scroll.minimumZoomScale + 0.01 {
                scroll.setZoomScale(scroll.minimumZoomScale, animated: true)
                return
            }
            let point = gesture.location(in: scroll.imageView)
            let scale: CGFloat = 2.5
            let size = CGSize(width: scroll.bounds.width / scale, height: scroll.bounds.height / scale)
            scroll.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2,
                                   width: size.width, height: size.height), animated: true)
        }

        @objc func pulled(_ gesture: UIPanGestureRecognizer) {
            let distance = max(0, gesture.translation(in: gesture.view).y)
            switch gesture.state {
            case .changed:
                parent.onDrag(distance)
            case .ended:
                if distance > 120 || gesture.velocity(in: gesture.view).y > 900 {
                    parent.onClose()
                } else {
                    parent.onDragCancel()
                }
            case .cancelled, .failed:
                parent.onDragCancel()
            default:
                break
            }
        }

        /// The pull starts only downward, mostly vertical, and when the picture is not zoomed in:
        /// sideways goes to the next picture, and a zoomed picture pans.
        func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
            guard let pan = gesture as? UIPanGestureRecognizer, let scroll = pan.view as? UIScrollView else { return true }
            guard scroll.zoomScale <= scroll.minimumZoomScale + 0.01 else { return false }
            let velocity = pan.velocity(in: scroll)
            return velocity.y > 0 && velocity.y > abs(velocity.x) * 1.5
        }
    }
}
