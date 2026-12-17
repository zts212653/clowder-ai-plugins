import Foundation
import os
import XCTest
@testable import CatCafeKit

/// The phone's picture bytes: kept only when the gateway says they never change, and nothing that was on its way
/// when the cache was cleared (unpaired) or pointed at another gateway is written back.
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
            return MediaCache.Media(data: Data("bytes of \(src)".utf8), lasting: src.contains("uploads"))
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
        cache.connect { src in MediaCache.Media(data: Data(), lasting: src.contains("uploads")) }
        _ = try await cache.data(upload)
        _ = try await cache.data(workspace)
        XCTAssertFalse(cache.isStale(workspace), "just read")
        now += MediaCache.recheckAfter + 1
        XCTAssertTrue(cache.isStale(workspace), "may have been written over since")
        XCTAssertFalse(cache.isStale(upload), "never changes")
        XCTAssertFalse(cache.isStale("/v1/media?u=never-read"))
    }

    func testWhatArrivesAfterUnpairingOrAnotherGatewayIsDroppedNotKeptNorShown() async throws {
        let gate = AnswerGate()
        let cache = MediaCache(disk: DiskStore(directory: directory))
        cache.connect { _ in
            await gate.hold()
            return MediaCache.Media(data: Data("the old Mac's picture".utf8), lasting: true)
        }
        let late = Task { try await cache.data(upload) }
        await gate.reached()
        cache.clear() // unpaired
        let reads = Reads()
        cache.connect { src in
            reads.add(src)
            return MediaCache.Media(data: Data("the new Mac's picture".utf8), lasting: true)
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
            return MediaCache.Media(data: Data("old".utf8), lasting: true)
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
