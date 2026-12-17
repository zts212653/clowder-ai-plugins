import Foundation
import os
import XCTest
@testable import CatCafeKit

/// The phone's picture bytes: kept only as long as the gateway says (never a withdrawn work), and nothing that was
/// on its way when the cache was cleared (unpaired) or pointed at another gateway is written back.
@MainActor
final class MediaCacheTests: XCTestCase {
    private let upload = "/v1/media?u=%2Fuploads%2Fdemo.png"
    private let workspace = "/v1/media?u=%2Fapi%2Fworkspace%2Ffile%2Fraw%3Fpath%3Ddemo.png"
    private var directory: URL!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("media-cache-\(UUID().uuidString)")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    func testAPictureThatNeverChangesIsKeptAcrossALaunchAndAWorkspaceFileIsAskedForAgain() async throws {
        let reads = Reads()
        let fetch: MediaCache.Fetch = { src in
            reads.add(src)
            return MediaCache.Media(data: Data("bytes of \(src)".utf8), keepFor: src.contains("uploads") ? 86400 : nil)
        }
        let first = MediaCache(disk: DiskStore(directory: directory))
        first.connect(fetch)
        _ = try await first.data(upload)
        _ = try await first.data(workspace)

        // The app is opened again: a new cache over the same folder.
        let again = MediaCache(disk: DiskStore(directory: directory))
        again.connect(fetch)
        let kept = try await again.data(upload)
        let fresh = try await again.data(workspace)
        XCTAssertEqual(kept, Data("bytes of \(upload)".utf8))
        XCTAssertEqual(fresh, Data("bytes of \(workspace)".utf8))
        XCTAssertEqual(reads.all, [upload, workspace, workspace], "the upload comes from disk; the workspace file from the gateway again")
    }

    func testAWorkspaceFileShownAWhileAgoIsCheckedAgainAndAnUploadNever() async throws {
        var now = Date(timeIntervalSince1970: 1_000)
        let cache = MediaCache(disk: DiskStore(directory: directory), now: { now })
        cache.connect { src in MediaCache.Media(data: Data(), keepFor: src.contains("uploads") ? 86400 : nil) }
        _ = try await cache.data(upload)
        _ = try await cache.data(workspace)
        XCTAssertFalse(cache.isStale(workspace), "just read")
        now += MediaCache.recheckAfter + 1
        XCTAssertTrue(cache.isStale(workspace), "may have been written over since")
        XCTAssertFalse(cache.isStale(upload), "kept for a day")
        now += 86400
        XCTAssertTrue(cache.isStale(upload), "its day is up: read again")
        XCTAssertFalse(cache.isStale("/v1/media?u=never-read"))
    }

    func testAWorkShownOnceThenWithdrawnIsNotShownAgainAfterReopeningOrRelaunching() async throws {
        let work = "/v1/media?u=%2Fapi%2Fcontent-publications%2Fwork%253Aabcd%2Fmedia%2F1"
        let reads = Reads()
        let withdrawn = OSAllocatedUnfairLock(initialState: false)
        let fetch: MediaCache.Fetch = { src in
            reads.add(src)
            if withdrawn.withLock({ $0 }) { throw GatewayError.http(status: 404, code: "media_not_found", message: nil) }
            return MediaCache.Media(data: Data("the work".utf8), keepFor: nil) // the gateway passes on the host's no-store
        }
        let cache = MediaCache(disk: DiskStore(directory: directory))
        cache.connect(fetch)
        let first = try await cache.data(work)
        XCTAssertEqual(first, Data("the work".utf8))
        XCTAssertTrue((try? FileManager.default.contentsOfDirectory(atPath: directory.path))?.isEmpty ?? true, "never on disk")

        withdrawn.withLock { $0 = true }
        do { _ = try await cache.data(work); XCTFail("opened again: withdrawn") } catch GatewayError.http(404, _, _) {}
        let relaunched = MediaCache(disk: DiskStore(directory: directory))
        relaunched.connect(fetch)
        do { _ = try await relaunched.data(work); XCTFail("after a relaunch: withdrawn") } catch GatewayError.http(404, _, _) {}
        XCTAssertEqual(reads.all, [work, work, work], "asked of the gateway every time")
    }

    func testAKeptPictureIsKeptNoLongerThanTheGatewaySaid() async throws {
        var now = Date(timeIntervalSince1970: 1_000_000)
        let reads = Reads()
        let gone = OSAllocatedUnfairLock(initialState: false)
        let fetch: MediaCache.Fetch = { src in
            reads.add(src)
            if gone.withLock({ $0 }) { throw GatewayError.http(status: 404, code: "media_not_found", message: nil) }
            return MediaCache.Media(data: Data("kept an hour".utf8), keepFor: 3600)
        }
        let first = MediaCache(disk: DiskStore(directory: directory), now: { now })
        first.connect(fetch)
        _ = try await first.data(upload)

        now += 3599
        let inTime = MediaCache(disk: DiskStore(directory: directory), now: { now })
        inTime.connect(fetch)
        let kept = try await inTime.data(upload)
        XCTAssertEqual(kept, Data("kept an hour".utf8))
        XCTAssertEqual(reads.all, [upload], "still in its hour: from disk")

        now += 2
        gone.withLock { $0 = true }
        let late = MediaCache(disk: DiskStore(directory: directory), now: { now })
        late.connect(fetch)
        do { _ = try await late.data(upload); XCTFail("its hour is up: not shown from disk") } catch GatewayError.http(404, _, _) {}
        XCTAssertEqual(reads.all, [upload, upload])
        XCTAssertTrue((try? FileManager.default.contentsOfDirectory(atPath: directory.path))?.isEmpty ?? true, "the old copy is gone")
    }

    func testTheLaunchSweepDropsPicturesWhoseTimeIsUpAndAllButTheNewest() async throws {
        var now = Date(timeIntervalSince1970: 1_000_000)
        let cache = MediaCache(disk: DiskStore(directory: directory), now: { now })
        cache.connect { src in MediaCache.Media(data: Data(src.utf8), keepFor: src.hasSuffix("short") ? 60 : 3600) }
        for name in ["a-short", "b", "c", "d"] {
            _ = try await cache.data("/v1/media?u=\(name)")
            now += 1
        }
        FileManager.default.createFile(atPath: directory.appendingPathComponent("stray").path, contents: Data([1, 2]))
        MediaCache.sweep(directory, keeping: 2, now: now.addingTimeInterval(120))
        let left = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        XCTAssertEqual(left.count, 2, "a-short is past its minute, the stray file cannot say, and b is beyond the newest two: \(left)")
        let reads = Reads()
        let again = MediaCache(disk: DiskStore(directory: directory), now: { now })
        again.connect { src in reads.add(src); return MediaCache.Media(data: Data(), keepFor: nil) }
        for name in ["c", "d"] { _ = try await again.data("/v1/media?u=\(name)") }
        XCTAssertEqual(reads.all, [], "the newest two are the ones left")
    }

    func testWhatArrivesAfterUnpairingOrAnotherGatewayIsDroppedNotKeptNorShown() async throws {
        let gate = AnswerGate()
        let cache = MediaCache(disk: DiskStore(directory: directory))
        cache.connect { _ in
            await gate.hold()
            return MediaCache.Media(data: Data("the old Mac's picture".utf8), keepFor: 86400)
        }
        let late = Task { try await cache.data(upload) }
        await gate.reached()
        cache.clear() // unpaired
        let reads = Reads()
        cache.connect { src in
            reads.add(src)
            return MediaCache.Media(data: Data("the new Mac's picture".utf8), keepFor: 86400)
        }
        await gate.release()
        let dropped = try await late.value
        XCTAssertNil(dropped, "the old answer is dropped")
        let shown = try await cache.data(upload)
        XCTAssertEqual(shown, Data("the new Mac's picture".utf8))
        XCTAssertEqual(reads.all, [upload], "nothing of the old Mac was kept on disk: the new Mac is asked")
    }

    func testAnswersStartedBeforeASwitchAreDroppedEvenWithoutAClear() async throws {
        let gate = AnswerGate()
        let cache = MediaCache(disk: DiskStore(directory: directory))
        cache.connect { _ in
            await gate.hold()
            return MediaCache.Media(data: Data("old".utf8), keepFor: 86400)
        }
        let started = cache.generation
        let late = Task { try await cache.data(upload) }
        await gate.reached()
        cache.connect(nil)
        XCTAssertNotEqual(cache.generation, started)
        await gate.release()
        let dropped = try await late.value
        XCTAssertNil(dropped)
        XCTAssertTrue((try? FileManager.default.contentsOfDirectory(atPath: directory.path))?.isEmpty ?? true, "nothing written")
    }
}

/// Which pictures were asked of the gateway, in order.
private final class Reads: Sendable {
    private let list = OSAllocatedUnfairLock(initialState: [String]())
    func add(_ src: String) { list.withLock { $0.append(src) } }
    var all: [String] { list.withLock { $0 } }
}

/// Holds a gateway answer until the test lets it go.
private actor AnswerGate {
    private var held: CheckedContinuation<Void, Never>?
    private var watchers: [CheckedContinuation<Void, Never>] = []
    private var arrived = false

    func hold() async {
        arrived = true
        for watcher in watchers { watcher.resume() }
        watchers = []
        await withCheckedContinuation { held = $0 }
    }

    func reached() async {
        if arrived { return }
        await withCheckedContinuation { watchers.append($0) }
    }

    func release() {
        held?.resume()
        held = nil
    }
}
