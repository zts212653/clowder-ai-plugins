import CatCafeKit
import CryptoKit
import Foundation
import ImageIO
import Observation
import UIKit

/// Pictures in messages come from the gateway (`/v1/media?u=…`, read with the device key), so they are
/// fetched through the pinned client: kept small in memory for the timeline, whole on disk for the viewer.
@MainActor
@Observable
final class PictureCache {
    enum State: Equatable {
        case loading
        case loaded(UIImage)
        case failed
        /// The gateway says it is not a picture (a video work, say): nothing to try again.
        case notPicture
    }

    @ObservationIgnored var client: GatewayClient?
    private(set) var states: [String: State] = [:]
    /// Timeline pictures in memory, oldest first; the oldest are let go past `memoryLimit`.
    @ObservationIgnored private var order: [String] = []
    @ObservationIgnored private let disk = DiskStore(folder: "CatCafePictures")

    private static let memoryLimit = 60
    private static let diskLimit = 400
    /// Long side of a picture in the timeline, in pixels (about twice its widest show).
    static let timelinePixels: CGFloat = 900
    /// Long side in the viewer: enough to zoom in, without decoding a huge upload whole.
    static let viewerPixels: CGFloat = 3000

    init() {
        let directory = disk.directory
        Task.detached(priority: .background) { Self.prune(directory, keeping: Self.diskLimit) }
    }

    func state(for src: String) -> State? { states[src] }

    /// `again`: try a picture that failed before (the owner tapped it).
    func load(_ src: String, again: Bool = false) async {
        switch states[src] {
        case .loading?, .loaded?, .notPicture?: return
        case .failed?: guard again else { return }
        case nil: break
        }
        states[src] = .loading
        let image: UIImage
        do {
            guard let decoded = await Self.decode(try await data(src), maxPixels: Self.timelinePixels) else {
                states[src] = .failed
                return
            }
            image = decoded
        } catch GatewayError.http(415, _, _) {
            states[src] = .notPicture
            return
        } catch {
            states[src] = .failed
            return
        }
        states[src] = .loaded(image)
        order.removeAll { $0 == src }
        order.append(src)
        while order.count > Self.memoryLimit { states[order.removeFirst()] = nil }
    }

    /// The picture for the viewer, larger than the timeline's.
    func viewerImage(_ src: String) async -> UIImage? {
        guard let data = try? await data(src) else { return nil }
        return await Self.decode(data, maxPixels: Self.viewerPixels)
    }

    func clear() {
        states = [:]
        order = []
        disk.removeAll()
    }

    /// From disk when it was fetched before (uploads never change), else from the gateway.
    private func data(_ src: String) async throws -> Data {
        let key = Self.key(src)
        if let data = disk.read(key: key) { return data }
        guard let client else { throw GatewayError.notPaired }
        let data = try await client.resource(src)
        guard !data.isEmpty else { throw GatewayError.decoding("an empty picture") }
        disk.write(data, key: key)
        return data
    }

    private static func key(_ src: String) -> String {
        SHA256.hash(data: Data(src.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// Keeps the newest files on disk.
    nonisolated private static func prune(_ directory: URL, keeping limit: Int) {
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys),
              files.count > limit else { return }
        let dated = files.map { ($0, (try? $0.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast) }
        for (file, _) in dated.sorted(by: { $0.1 > $1.1 }).dropFirst(limit) {
            try? FileManager.default.removeItem(at: file)
        }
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
