import Foundation

/// What a tap in the sky lands on (F124 12-05: the owner could not tap the moons; moons that show
/// something now answer at any zoom, with a wider reach). Screen points throughout; pure, so tested here.
public enum SkyHit {
    public enum Target: Equatable, Sendable {
        case star(String)
        case moon(star: String, kid: String)
    }

    public struct Moon: Sendable {
        public let kid: String
        public let x: Double
        public let y: Double
        /// A cat at work there or a cat waiting: drawn so it can be seen, so it can be tapped.
        public let lit: Bool

        public init(kid: String, x: Double, y: Double, lit: Bool) {
            self.kid = kid
            self.x = x
            self.y = y
            self.lit = lit
        }
    }

    public struct Star: Sendable {
        public let id: String
        public let x: Double
        public let y: Double
        /// The drawn radius on screen.
        public let r: Double
        public let moons: [Moon]

        public init(id: String, x: Double, y: Double, r: Double, moons: [Moon]) {
            self.id = id
            self.x = x
            self.y = y
            self.r = r
            self.moons = moons
        }
    }

    /// Reach around a moon when its star is focused and zoomed in, around a lit moon otherwise, and
    /// past a star's edge.
    public static let zoomedMoonReach = 32.0
    public static let moonReach = 18.0
    public static let starSlack = 8.0

    /// `zoomedOn`: the focused star when the camera is zoomed in on it, else nil. Then any of its moons
    /// within `zoomedMoonReach` is hit first. Otherwise a tap on a star's own disc is that star; else the
    /// nearest lit moon within `moonReach`; else the nearest star within its radius plus `starSlack`.
    public static func pick(x: Double, y: Double, stars: [Star], zoomedOn: String? = nil) -> Target? {
        func distance(_ a: Double, _ b: Double) -> Double { hypot(a - x, b - y) }
        if let zoomedOn, let star = stars.first(where: { $0.id == zoomedOn }),
           let moon = star.moons.map({ ($0, distance($0.x, $0.y)) }).filter({ $0.1 < zoomedMoonReach }).min(by: { $0.1 < $1.1 }) {
            return .moon(star: star.id, kid: moon.0.kid)
        }
        let onDisc = stars.map { ($0, distance($0.x, $0.y)) }.filter { $0.1 < $0.0.r }.min { $0.1 < $1.1 }
        if let onDisc { return .star(onDisc.0.id) }
        var bestMoon: (star: String, kid: String, d: Double)?
        for star in stars {
            for moon in star.moons where moon.lit {
                let d = distance(moon.x, moon.y)
                if d < moonReach, d < (bestMoon?.d ?? .infinity) { bestMoon = (star.id, moon.kid, d) }
            }
        }
        if let bestMoon { return .moon(star: bestMoon.star, kid: bestMoon.kid) }
        let near = stars.map { ($0, distance($0.x, $0.y)) }.filter { $0.1 < $0.0.r + starSlack }.min { $0.1 < $1.1 }
        return near.map { .star($0.0.id) }
    }
}
