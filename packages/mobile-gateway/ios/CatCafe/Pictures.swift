import CatCafeKit
import Foundation
import ImageIO
import Observation
import UIKit

/// Pictures in messages come from the gateway (`/v1/media?u=…`, read with the device key). Their bytes go through
/// `MediaCache` (kept on disk only as long as the gateway says); here they are decoded small for the timeline,
/// larger for the viewer.
@MainActor
@Observable
final class PictureCache {
    enum State: Equatable {
        case loading
        case loaded(UIImage)
        case failed
        /// The gateway says it is not a picture (a video work, say): nothing to try again.
        case notPicture
        /// The gateway says it is not there (any more): a work withdrawn, say. Taken off the screen at once.
        case gone
    }

    /// The gateway pictures are read from. Setting it (paired elsewhere, unpaired) drops what was on its way.
    @ObservationIgnored var client: GatewayClient? {
        didSet {
            let client = client
            bytes.connect(client.map { client in { src in try await client.media(src) } })
        }
    }
    private(set) var states: [String: State] = [:]
    /// Timeline pictures in memory, oldest first; the oldest are let go past `memoryLimit`.
    @ObservationIgnored private var order: [String] = []
    /// Shown pictures being read again now (one read at a time each).
    @ObservationIgnored private var rechecking: Set<String> = []
    /// The timeline's and the viewer's reads of each picture, in the order they started: an older 200 arriving last
    /// does not bring back a picture a newer read found withdrawn.
    @ObservationIgnored private var reads = ReadOrder<String>()
    @ObservationIgnored private let bytes: MediaCache

    private static let memoryLimit = 60
    private static let diskLimit = 400
    /// Long side of a picture in the timeline, in pixels (about twice its widest show).
    static let timelinePixels: CGFloat = 900
    /// Long side in the viewer: enough to zoom in, without decoding a huge upload whole.
    static let viewerPixels: CGFloat = 3000

    init() {
        let disk = DiskStore(folder: "CatCafePictures")
        bytes = MediaCache(disk: disk)
        let directory = disk.directory
        Task.detached(priority: .background) { MediaCache.sweep(directory, keeping: Self.diskLimit) }
    }

    func state(for src: String) -> State? { states[src] }

    /// Shows a picture: read once, or again when what was read no longer holds (not kept and read a while ago, or
    /// its time to be kept is up); the old one stays meanwhile. `again`: try a picture that failed before, or was
    /// gone (the owner tapped it).
    func load(_ src: String, again: Bool = false) async {
        switch states[src] {
        case .loading?, .notPicture?:
            return
        case .loaded?:
            guard bytes.isStale(src), !rechecking.contains(src) else { return }
            rechecking.insert(src)
        case .failed?, .gone?:
            guard again else { return }
            states[src] = .loading
        case nil:
            states[src] = .loading
        }
        defer { rechecking.remove(src) }
        let asked = bytes.generation
        let read = reads.start(src)
        let outcome: State
        do {
            // Nil: cleared or another gateway meanwhile, and the bytes were dropped.
            guard let data = try await bytes.data(src) else { return }
            outcome = await Self.decode(data, maxPixels: Self.timelinePixels).map(State.loaded) ?? .failed
        } catch GatewayError.http(415, _, _) {
            outcome = .notPicture
        } catch GatewayError.http(404, _, _) {
            outcome = .gone
        } catch {
            outcome = .failed
        }
        // Unpaired or paired elsewhere since it was asked for: what it brought is not shown.
        guard asked == bytes.generation else { return }
        // Its row went off screen (scrolled past) and the read was cancelled: that is no failure. One still loading
        // is read again when it shows; one shown stays.
        if Task.isCancelled {
            if case .loading? = states[src] { states[src] = nil }
            return
        }
        // A recheck that failed on the way (offline, say) leaves the picture shown; one the gateway says is gone does not.
        if case .failed = outcome, case .loaded? = states[src] { return }
        settle(src, outcome, read: read)
    }

    /// The picture for the viewer, larger than the timeline's. Nil when it could not be read; when the gateway says
    /// it is gone (a work withdrawn since the timeline showed it), the timeline's copy goes too.
    /// What it read also settles the timeline's copy (a timeline read still on its way then counts as older).
    func viewerImage(_ src: String) async -> UIImage? {
        let asked = bytes.generation
        let read = reads.start(src)
        do {
            guard let data = try await bytes.data(src) else { return nil }
            async let large = Self.decode(data, maxPixels: Self.viewerPixels)
            let small = await Self.decode(data, maxPixels: Self.timelinePixels)
            guard asked == bytes.generation else { return nil }
            if let small { settle(src, .loaded(small), read: read) }
            return await large
        } catch GatewayError.http(404, _, _) {
            if asked == bytes.generation { settle(src, .gone, read: read) }
            return nil
        } catch {
            return nil
        }
    }

    /// The answer of `read` becomes what the timeline shows, unless a read started after it settled already.
    private func settle(_ src: String, _ state: State, read: Int) {
        guard reads.use(read, of: src) else { return }
        states[src] = state
        order.removeAll { $0 == src }
        guard case .loaded = state else { return }
        order.append(src)
        while order.count > Self.memoryLimit { states[order.removeFirst()] = nil }
    }

    /// Forgets every picture, in memory and on disk; answers on their way are dropped.
    func clear() {
        states = [:]
        order = []
        rechecking = []
        reads = ReadOrder()
        bytes.clear()
    }

    /// Decodes at most `maxPixels` on the long side, upright, off the main thread.
    nonisolated static func decode(_ data: Data, maxPixels: CGFloat) async -> UIImage? {
        await Task.detached(priority: .userInitiated) { downsample(data, maxPixels: maxPixels) }.value
    }

    nonisolated static func downsample(_ data: Data, maxPixels: CGFloat) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }
}

/// A picture picked for the next message: what will be sent, and a small copy for the composer.
struct ComposerPicture: Identifiable, Equatable {
    let id = UUID()
    let image: OutgoingImage
    let thumb: UIImage

    /// Pictures go out as JPEG, at most 2048 px on the long side: a screenshot stays readable, a
    /// 48-megapixel photo becomes about a megabyte.
    static let sendPixels: CGFloat = 2048
    static let thumbPixels: CGFloat = 200
    /// The gateway takes 1 to 4 pictures per message.
    static let maxCount = 4

    init?(sending image: OutgoingImage) {
        guard let thumb = PictureCache.downsample(image.data, maxPixels: Self.thumbPixels) else { return nil }
        self.image = image
        self.thumb = thumb
    }

    /// Picked bytes (HEIC, PNG, JPEG, …) made ready to send, off the main thread.
    static func prepare(_ picked: Data) async -> ComposerPicture? {
        await Task.detached(priority: .userInitiated) { () -> ComposerPicture? in
            guard let scaled = PictureCache.downsample(picked, maxPixels: sendPixels),
                  let jpeg = scaled.jpegData(compressionQuality: 0.82) else { return nil }
            return ComposerPicture(sending: OutgoingImage(type: "image/jpeg", data: jpeg))
        }.value
    }
}
