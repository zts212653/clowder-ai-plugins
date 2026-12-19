import Foundation

public struct HomeStarFields: Codable, Hashable, Sendable {
    public let nameSource: String?
    public let leadCatSource: String?
    public let appearedCatIds: [String]?
    public let lastOtherAt: EpochMs?
    public let ownRunningCount: Int?
}

public struct HomeFaces: Decodable, Sendable {
    public let primaryCats: [String: String]?
    public let primaryAvatarRefs: [String: String]?
}

public struct HomeMembershipReceipt: Decodable, Sendable {
    public let id: String
    public let homeExcluded: Bool
}

public struct HomePortrait: Decodable, Identifiable, Sendable {
    public struct Record: Decodable, Sendable {
        public let name: String
        public let indexedVersionRef: String
    }

    public let record: Record
    public var id: String { record.indexedVersionRef }

    public static func imagePath(catId: String, ref: String) -> String {
        var components = URLComponents()
        components.path = "/v1/home/portraits/\(catId)/image"
        components.queryItems = [URLQueryItem(name: "ref", value: ref)]
        return components.string ?? ""
    }
}

private struct HomeNameReceipt: Decodable {
    let id: String
    let homeName: String?
}

private struct HomePortraitRead: Decodable {
    let candidates: Page

    struct Page: Decodable {
        let items: [HomePortrait]
        let nextAfter: Int?
    }
}

public extension GatewayClient {
    func readHomeFaces() async throws -> HomeFaces {
        let (data, _) = try await perform("GET", path: ["v1", "config", "thread-attention"])
        return try decode(HomeFaces.self, data)
    }

    func setHomeName(_ threadId: String, name: String?) async throws {
        let body = try encoder.encode(["homeName": name])
        let (data, _) = try await perform("PATCH", path: ["v1", "conversations", threadId, "home"], body: body)
        let receipt = try decode(HomeNameReceipt.self, data)
        guard receipt.id == threadId, receipt.homeName == name else {
            throw GatewayError.decoding("Home name receipt did not match")
        }
    }

    func setHomeExcluded(_ threadId: String, excluded: Bool) async throws -> HomeMembershipReceipt {
        let body = try encoder.encode(["homeExcluded": excluded])
        let (data, _) = try await perform("PATCH", path: ["v1", "conversations", threadId, "home"], body: body)
        return try decode(HomeMembershipReceipt.self, data)
    }

    func setHomeFace(_ threadId: String, catId: String?, portrait: String?) async throws -> HomeFaces {
        var payload: [String: String?] = ["primaryCatId": catId]
        if let portrait { payload["primaryAvatarRef"] = portrait }
        let body = try encoder.encode(payload)
        let (data, _) = try await perform("PUT", path: ["v1", "conversations", threadId, "home-face"], body: body)
        return try decode(HomeFaces.self, data)
    }

    func readHomePortraits(_ catId: String) async throws -> [HomePortrait] {
        var portraits: [HomePortrait] = []
        var seen: Set<String> = []
        var offset = 0
        repeat {
            let query = offset == 0 ? [] : [URLQueryItem(name: "after", value: String(offset))]
            let (data, _) = try await perform("GET", path: ["v1", "home", "portraits", catId], query: query)
            let page = try decode(HomePortraitRead.self, data).candidates
            portraits.append(contentsOf: page.items.filter { seen.insert($0.id).inserted })
            guard let next = page.nextAfter else { return portraits }
            guard next > offset else { throw GatewayError.decoding("Invalid portrait page") }
            offset = next
        } while !Task.isCancelled
        throw CancellationError()
    }
}
