import CatCafeKit
import SwiftUI
import UIKit

/// The sky's world: where each star and moon is, the camera, and how one frame is drawn. A port of
/// the desktop's `gal_core.js` (F124 final design, the same constants) for the phone: the layout is
/// a tall ellipse, the camera follows its target exponentially (a new target mid-flight just bends
/// the path), the palettes are the desktop's. Plain reference state, mutated by the frame loop and
/// by gestures; SwiftUI does not observe it.
final class SkyScene {
    struct Moon {
        let kidId: String
        var a: Double
        let o0: Double
        var o: Double
        let sp: Double
        var hot: Bool
        var waiting: Bool
        var screen: CGPoint?
    }

    struct Star {
        let id: String
        let index: Int
        let a0: Double
        let R: Double
        let r: Double
        var outer: Bool
        var wait: Bool
        var avatar: String?
        var initial: String
        var name: String
        var moons: [Moon]
        var x = 0.0
        var y = 0.0
        var hover = 0.0
    }

    enum Hit: Equatable {
        case star(String)
        case moon(star: String, kid: String)
    }

    private(set) var stars: [Star] = []
    private(set) var focusId: String?
    /// A card is open over the focused star: lift it to the top fifth instead of just below centre.
    var lifted = false
    var showWaitLines = false
    var reduceMotion = false
    /// The star under the finger (it glows a little and shows its name).
    var pressedId: String?

    private var cam = (x: 0.0, y: 0.0, z: 1.0)
    private var tgt = (x: 0.0, y: 0.0, z: 1.0)
    private var rot = 0.0
    private var last: Double?
    private var size = CGSize.zero
    private var base = 0.0
    /// Room at the bottom for "上推返回列表" and the home indicator.
    var inset = 44.0

    private static let kx = 0.8, ky = 1.25
    private static let golden = 2.39996
    private static let focusZoom = 1.9

    // MARK: Data

    /// Takes the host's stars in rank order; moons keep their place across updates.
    func update(_ incoming: [HomeStar]) {
        let previous = Dictionary(stars.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        stars = incoming.enumerated().map { i, s in
            let r = max(9, 25 - Double(i) * 0.75)
            let old = previous[s.id]
            let moons = s.kids.prefix(14).enumerated().map { j, kid -> Moon in
                if var kept = old?.moons.first(where: { $0.kidId == kid.id }) {
                    kept.hot = kid.running
                    kept.waiting = kid.waiting
                    return kept
                }
                let o0 = r + 9 + Double(j % 3) * 6
                let sp = (0.00018 + Double((j * 37) % 10) * 0.00002) * (j % 2 == 1 ? 1 : -1)
                return Moon(kidId: kid.id, a: Double(j) * Self.golden, o0: o0, o: o0, sp: sp, hot: kid.running, waiting: kid.waiting)
            }
            var star = Star(id: s.id, index: i, a0: Double(i) * Self.golden + 0.6, R: 118 + 38 * Double(i).squareRoot() + (i >= 12 ? 26 : 0),
                            r: r, outer: s.folded, wait: s.waiting != nil || s.kids.contains(where: \.waiting), avatar: s.conversation.cat?.avatarUrl,
                            initial: String((s.conversation.cat?.name ?? s.name).prefix(1)), name: s.name, moons: Array(moons))
            if let old {
                star.x = old.x
                star.y = old.y
                star.hover = old.hover
            }
            return star
        }
        if let focusId, !stars.contains(where: { $0.id == focusId }) { home() }
    }

    // MARK: Camera

    func focus(_ id: String, lifted: Bool) {
        focusId = id
        self.lifted = lifted
        tgt.z = Self.focusZoom
    }

    func home() {
        focusId = nil
        lifted = false
        tgt = (0, 0, 1)
    }

    /// Where the focused star settles on screen, and its drawn radius there.
    func settledFocus() -> (center: CGPoint, radius: Double)? {
        guard let star = stars.first(where: { $0.id == focusId }), base > 0 else { return nil }
        let h = size.height - inset
        return (CGPoint(x: size.width / 2, y: h * (lifted ? 0.20 : 0.68)), star.r * Self.focusZoom * base)
    }

    private func toScreen(_ x: Double, _ y: Double) -> CGPoint {
        CGPoint(x: (x - cam.x) * cam.z * base + size.width / 2, y: (y - cam.y) * cam.z * base + (size.height - inset) / 2)
    }

    private func toWorld(_ p: CGPoint) -> (Double, Double) {
        ((p.x - size.width / 2) / (cam.z * base) + cam.x, (p.y - (size.height - inset) / 2) / (cam.z * base) + cam.y)
    }

    // MARK: Hit testing

    /// What a tap lands on, by `SkyHit`'s rules: lit moons answer at any zoom; when zoomed in on the
    /// focused star, any of its moons does.
    func hit(_ p: CGPoint) -> Hit? {
        guard base > 0 else { return nil }
        let z = cam.z * base
        let candidates = stars.map { s -> SkyHit.Star in
            let c = toScreen(s.x, s.y)
            let moons = s.moons.compactMap { m in
                m.screen.map { SkyHit.Moon(kid: m.kidId, x: Double($0.x), y: Double($0.y), lit: m.hot || m.waiting) }
            }
            return SkyHit.Star(id: s.id, x: Double(c.x), y: Double(c.y), r: s.r * z, moons: moons)
        }
        let zoomedOn = cam.z >= 1.6 ? focusId : nil
        switch SkyHit.pick(x: Double(p.x), y: Double(p.y), stars: candidates, zoomedOn: zoomedOn) {
        case .star(let id)?: return .star(id)
        case .moon(let star, let kid)?: return .moon(star: star, kid: kid)
        case nil: return nil
        }
    }

    // MARK: Frame

    /// Advances the world to `t` (ms) and draws it. Skips drawing while the canvas has no size yet.
    func frame(_ cx: inout GraphicsContext, size: CGSize, t: Double, theme: SkyTheme, image: (String) -> UIImage?) {
        self.size = size
        base = max(0, min(size.width / 560, (size.height - inset) / 820))
        let dt = max(0, min(50, t - (last ?? t)))
        last = t
        guard size.width >= 20, size.height - inset >= 20, base > 0 else { return }
        step(dt)
        draw(&cx, t: t, theme: theme, image: image)
    }

    private func step(_ dt: Double) {
        if !reduceMotion { rot += dt * 0.000035 }
        for i in stars.indices {
            stars[i].x = cos(stars[i].a0 + rot) * stars[i].R * Self.kx
            stars[i].y = sin(stars[i].a0 + rot) * stars[i].R * Self.ky
        }
        if let focus = stars.first(where: { $0.id == focusId }) {
            let shift = (size.height - inset) * (lifted ? 0.30 : -0.18) / (tgt.z * base)
            tgt.x = focus.x
            tgt.y = focus.y + shift
        }
        let k = 1 - pow(0.0025, dt / 1000)
        cam.x += (tgt.x - cam.x) * k
        cam.y += (tgt.y - cam.y) * k
        cam.z += (tgt.z - cam.z) * k
        if ![cam.x, cam.y, cam.z, tgt.x, tgt.y, tgt.z].allSatisfy(\.isFinite) {
            cam = (0, 0, 1)
            tgt = (0, 0, 1)
        }
        for i in stars.indices {
            let target = stars[i].id == pressedId ? 1.0 : 0.0
            stars[i].hover += (target - stars[i].hover) * 0.2
        }
        advanceMoons(dt, k: k)
    }

    private func advanceMoons(_ dt: Double, k: Double) {
        for i in stars.indices {
            let focused = stars[i].id == focusId
            let count = Double(max(1, stars[i].moons.count))
            for j in stars[i].moons.indices {
                var m = stars[i].moons[j]
                let target = focused ? stars[i].r + 30 + Double(j % 4) * 10 : m.o0
                m.o += (target - m.o) * k
                if focused {
                    let ta = 0.35 + Double(j) * (2 * .pi / count)
                    let d = ((ta - m.a).truncatingRemainder(dividingBy: 2 * .pi) + 3 * .pi).truncatingRemainder(dividingBy: 2 * .pi) - .pi
                    m.a += d * k
                } else if !reduceMotion {
                    m.a += dt * m.sp * (m.hot ? 3.2 : 1)
                }
                stars[i].moons[j] = m
            }
        }
    }

    private func draw(_ cx: inout GraphicsContext, t: Double, theme g: SkyTheme, image: (String) -> UIImage?) {
        let w = size.width, h = size.height, z = cam.z * base
        // dust
        for i in 0..<90 {
            let px = Double((i * 97) % max(1, Int(w))), py = Double((i * 211) % max(1, Int(h)))
            cx.fill(Path(CGRect(x: px, y: py, width: 1, height: 1)), with: .color(g.color(g.dust, g.dustA)))
        }
        let me = toScreen(0, 0)
        drawGrid(&cx, me: me, z: z, g: g)
        if showWaitLines {
            for s in stars where s.wait {
                var line = Path()
                line.move(to: me)
                line.addLine(to: toScreen(s.x, s.y))
                cx.stroke(line, with: .color(g.color(g.amber, 0.45)), style: StrokeStyle(lineWidth: 1, dash: [3, 5]))
            }
        }
        // you, at the centre
        let meR = max(0.5, 18 * z)
        cx.fill(Path(ellipseIn: circle(me, meR)), with: .color(g.placeholder))
        cx.draw(Text("你").font(.system(size: max(9, meR * 0.8), weight: .medium)).foregroundColor(g.color(g.label, 0.9)), at: me)
        cx.stroke(Path(ellipseIn: circle(me, meR + 2)), with: .color(g.color(g.ring, 0.6)), lineWidth: 1.5)

        var labels: [(String, CGPoint, Bool)] = []
        for i in stars.indices {
            let s = stars[i]
            let p = toScreen(s.x, s.y)
            let r = s.r * z
            let dim = focusId.map { $0 == s.id ? 1 : 0.28 } ?? (s.outer ? g.outerA : 1)
            drawMoons(&cx, star: i, at: p, z: z, dim: dim, t: t, g: g)
            let glowA = (g.glowA + 0.25 * s.hover) * dim
            cx.fill(Path(ellipseIn: circle(p, r * 2.2)),
                    with: .radialGradient(Gradient(colors: [g.color(g.glow, glowA), g.color(g.glow, 0)]), center: p, startRadius: r * 0.6, endRadius: r * 2.2))
            if s.wait {
                let pulse = reduceMotion ? 0.5 : (sin(t / 520 + Double(s.index)) + 1) / 2
                cx.stroke(Path(ellipseIn: circle(p, r + 4 + pulse * 3)), with: .color(g.color(g.amber, 0.45 + 0.45 * pulse)), lineWidth: 2)
            }
            drawAvatar(&cx, star: s, at: p, r: r, dim: dim, g: g, image: image)
            let labelled = focusId.map { $0 == s.id } ?? ((!s.outer && s.index < 5) || s.hover > 0.3)
            if labelled { labels.append((s.name, CGPoint(x: p.x, y: p.y + r + 17), s.outer)) }
        }
        drawLabels(&cx, labels, w: w, g: g)
    }

    private func drawGrid(_ cx: inout GraphicsContext, me: CGPoint, z: Double, g: SkyTheme) {
        let color = GraphicsContext.Shading.color(g.color(g.grid, g.gridA))
        for R in [120.0, 200, 280, 360] {
            let rx = R * Self.kx * z, ry = R * Self.ky * z
            cx.stroke(Path(ellipseIn: CGRect(x: me.x - rx, y: me.y - ry, width: rx * 2, height: ry * 2)), with: color, lineWidth: 1)
        }
        var spokes = Path()
        for i in 0..<12 {
            let a = Double(i) * 0.5236 + rot
            spokes.move(to: CGPoint(x: me.x + cos(a) * 40 * Self.kx * z, y: me.y + sin(a) * 40 * Self.ky * z))
            spokes.addLine(to: CGPoint(x: me.x + cos(a) * 380 * Self.kx * z, y: me.y + sin(a) * 380 * Self.ky * z))
        }
        cx.stroke(spokes, with: color, style: StrokeStyle(lineWidth: 1, dash: [2, 6]))
    }

    private func drawMoons(_ cx: inout GraphicsContext, star i: Int, at p: CGPoint, z: Double, dim: Double, t: Double, g: SkyTheme) {
        let grow = max(1, cam.z * 0.7)
        for j in stars[i].moons.indices {
            let m = stars[i].moons[j]
            let mp = CGPoint(x: p.x + cos(m.a) * m.o * z, y: p.y + sin(m.a) * m.o * 0.8 * z)
            stars[i].moons[j].screen = mp
            if m.waiting {
                let pulse = reduceMotion ? 0.5 : (sin(t / 480 + Double(j)) + 1) / 2
                cx.stroke(Path(ellipseIn: circle(mp, (5 + pulse * 2) * max(1, cam.z * 0.6))),
                          with: .color(g.color(g.amber, 0.5 + 0.4 * pulse)), lineWidth: 1.6)
            }
            if m.hot {
                cx.fill(Path(ellipseIn: circle(mp, 6 * grow)), with: .color(g.color(g.hot, 0.25)))
                cx.fill(Path(ellipseIn: circle(mp, 2.6 * grow)), with: .color(g.color(g.hot, 0.95)))
            } else {
                cx.fill(Path(ellipseIn: circle(mp, 1.7 * grow)), with: .color(g.color(g.moon, g.moonA * dim)))
            }
        }
    }

    private func drawAvatar(_ cx: inout GraphicsContext, star s: Star, at p: CGPoint, r: Double, dim: Double, g: SkyTheme, image: (String) -> UIImage?) {
        let rect = circle(p, max(0.5, r))
        cx.drawLayer { layer in
            layer.opacity = dim
            layer.clip(to: Path(ellipseIn: rect))
            if let path = s.avatar, let ui = image(path) {
                layer.draw(Image(uiImage: ui), in: rect)
            } else {
                layer.fill(Path(rect), with: .color(g.placeholder))
                layer.draw(Text(s.initial).font(.system(size: max(8, r * 0.8), weight: .medium)).foregroundColor(g.color(g.label, 0.8)), at: p)
            }
        }
    }

    /// Names last, over everything, with a ring of the background colour so they read on stars and moons.
    private func drawLabels(_ cx: inout GraphicsContext, _ labels: [(String, CGPoint, Bool)], w: Double, g: SkyTheme) {
        let size = max(13, 13 * min(1.25, cam.z))
        for (name, at, outer) in labels {
            let halo = cx.resolve(Text(name).font(.system(size: size, weight: .medium)).foregroundColor(g.color(g.halo, 0.85)))
            let text = cx.resolve(Text(name).font(.system(size: size, weight: .medium)).foregroundColor(g.color(g.label, outer ? 0.75 : 0.95)))
            let tw = text.measure(in: CGSize(width: w, height: 100)).width
            let x = min(max(at.x, tw / 2 + 6), w - tw / 2 - 6)
            for (dx, dy) in [(-1.5, 0.0), (1.5, 0), (0, -1.5), (0, 1.5), (-1.1, -1.1), (1.1, -1.1), (-1.1, 1.1), (1.1, 1.1)] {
                cx.draw(halo, at: CGPoint(x: x + dx, y: at.y + dy))
            }
            cx.draw(text, at: CGPoint(x: x, y: at.y))
        }
    }

    private func circle(_ c: CGPoint, _ r: Double) -> CGRect {
        CGRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2)
    }
}
