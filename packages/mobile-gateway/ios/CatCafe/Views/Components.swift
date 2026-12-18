import CatCafeKit
import Observation
import SwiftUI
import UIKit

/// Avatars come from the gateway (`avatarUrl` is gateway-relative and needs the device key),
/// so they are fetched through the pinned client and kept in memory and on disk. One still on its way when the
/// cache is cleared (unpaired, or paired to another Mac) is dropped: it is the old Mac's.
@MainActor
@Observable
final class AvatarCache {
    @ObservationIgnored var client: GatewayClient?
    private(set) var images: [String: UIImage] = [:]
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var failed: Set<String> = []
    @ObservationIgnored private let disk = DiskStore(folder: "CatCafeAvatars")
    /// Bumped by `clear`: what was asked for before is dropped when it arrives.
    @ObservationIgnored private var generation = 0

    func image(for path: String) -> UIImage? {
        images[path]
    }

    func load(_ path: String) async {
        guard images[path] == nil, !inFlight.contains(path), !failed.contains(path) else { return }
        if let data = disk.read(key: path), let image = UIImage(data: data) {
            images[path] = image
            return
        }
        guard let client else { return }
        let asked = generation
        inFlight.insert(path)
        defer { if asked == generation { inFlight.remove(path) } }
        do {
            let data = try await client.resource(path)
            guard asked == generation else { return }
            guard let image = UIImage(data: data) else { failed.insert(path); return }
            images[path] = image
            disk.write(data, key: path)
        } catch {
            // Cancelled because its row went off screen: not failed, read again when it shows.
            if asked == generation, !Task.isCancelled { failed.insert(path) }
        }
    }

    func clear() {
        generation += 1
        images = [:]
        inFlight = []
        failed = []
        disk.removeAll()
    }
}

struct AvatarView: View {
    @Environment(AppModel.self) private var app
    let cat: CatRef
    var size: CGFloat = 34
    var ring: Bool = true
    var spinning: Bool = false

    var body: some View {
        let image = cat.avatarUrl.flatMap { app.avatars.image(for: $0) }
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                Palette.surface2
                Text(String(cat.name.prefix(1)))
                    .font(.system(size: size * 0.42, weight: .medium))
                    .foregroundStyle(Palette.body)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .overlay {
            if ring { Circle().strokeBorder(Palette.catColor(cat.id), lineWidth: max(1.2, size * 0.05)) }
        }
        .overlay {
            if spinning { SpinningRing(color: Palette.catColor(cat.id)).padding(-3) }
        }
        .task(id: cat.avatarUrl) {
            if let path = cat.avatarUrl { await app.avatars.load(path) }
        }
        .accessibilityHidden(true)
    }
}

/// The turning ring around an avatar while that conversation's cat is on a run.
struct SpinningRing: View {
    let color: Color
    @State private var turning = false

    var body: some View {
        Circle()
            .trim(from: 0, to: 0.28)
            .stroke(color.opacity(0.85), style: StrokeStyle(lineWidth: 2, lineCap: .round))
            .rotationEffect(.degrees(turning ? 360 : 0))
            .onAppear {
                withAnimation(.linear(duration: 1.6).repeatForever(autoreverses: false)) { turning = true }
            }
    }
}

/// Small rounded count badge: "6 在跑", "1 等你", "2 未读".
struct CountBadge: View {
    enum Style { case running, needsYou, unread }
    let count: Int
    let style: Style

    var body: some View {
        Text(label)
            .font(.system(size: 11.5, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(foreground)
            .padding(.horizontal, 7)
            .frame(height: 20)
            .background(background, in: Capsule())
            .fixedSize()
    }

    private var label: String {
        switch style {
        case .running: "\(count) 在跑"
        case .needsYou: "等你 \(count) 件"
        case .unread: "\(count) 未读"
        }
    }

    private var foreground: Color {
        switch style {
        case .running: Palette.infoText
        case .needsYou: Palette.warningText
        case .unread: Palette.primaryActive
        }
    }

    private var background: Color {
        switch style {
        case .running: Palette.infoSoft
        case .needsYou: Palette.warningSoft
        case .unread: Palette.primarySoft
        }
    }
}

struct StatusDot: View {
    let kind: StatusKind
    var body: some View {
        Circle().fill(Palette.statusDot(kind)).frame(width: 7, height: 7)
    }
}

/// The thin bar at the top while the event stream is down. History stays readable underneath.
struct OfflineBar: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if case .offline(let retryAt) = app.connection {
            HStack(spacing: 8) {
                Circle().fill(Palette.warning).frame(width: 7, height: 7)
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let seconds = Int(max(0, retryAt.timeIntervalSince(context.date)).rounded(.up))
                    Text(seconds > 0 ? "连不上家里，正在重连（\(seconds) 秒后重试）" : "连不上家里，正在重连")
                        .font(.system(size: 13))
                        .foregroundStyle(Palette.ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
                Spacer(minLength: 4)
                Button("重试") { app.retryNow() }
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Palette.primaryActive)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 6))
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.hairlineStrong))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Palette.warningSoft)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.warningBorder).frame(height: 1) }
            .transition(.move(edge: .top).combined(with: .opacity))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("offlineBar")
        }
    }
}

/// A short notice floating under the header, gone after a few seconds.
struct ToastModifier: ViewModifier {
    @Binding var text: String?

    func body(content: Content) -> some View {
        content.overlay(alignment: .top) {
            if let text {
                Text(text)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Palette.ink)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(Palette.canvas, in: Capsule())
                    .overlay(Capsule().strokeBorder(Palette.hairlineStrong))
                    .shadow(color: .black.opacity(0.08), radius: 10, y: 4)
                    .padding(.top, 10)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: text) {
                        try? await Task.sleep(for: .seconds(2.6))
                        withAnimation { self.text = nil }
                    }
            }
        }
        .animation(.easeOut(duration: 0.2), value: text)
    }
}

extension View {
    func toast(_ text: Binding<String?>) -> some View { modifier(ToastModifier(text: text)) }
}

/// 38×38 rounded circle button used in v6 top bars (hamburger, new conversation, `⋯`, settings).
struct HeaderCircleButton: View {
    let systemName: String
    var accessibilityLabel: String
    var identifier: String? = nil
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(Palette.ink)
                .frame(width: 38, height: 38)
                .background(Palette.canvas, in: Circle())
                .overlay(Circle().strokeBorder(Palette.hairlineStrong))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier(identifier ?? "")
    }
}

/// Cat-head silhouette matching the v6 「总」 bottom tab icon (`phone-ia.html`).
struct CatTabIcon: View {
    var active: Bool

    var body: some View {
        Canvas { ctx, size in
            let w = size.width
            let h = size.height
            let s = min(w, h) / 20.0
            let ox = (w - 20 * s) / 2
            let oy = (h - 20 * s) / 2
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * s, y: oy + y * s) }

            var head = Path()
            head.move(to: pt(4.2, 8.6))
            head.addLine(to: pt(4.6, 2.6))
            head.addLine(to: pt(8.4, 5.3))
            head.addQuadCurve(to: pt(11.6, 5.3), control: pt(10.0, 4.8))
            head.addLine(to: pt(15.4, 2.6))
            head.addLine(to: pt(15.8, 8.6))
            head.addQuadCurve(to: pt(10.0, 16.6), control: pt(16.6, 15.6))
            head.addQuadCurve(to: pt(4.2, 8.6), control: pt(3.4, 15.6))
            head.closeSubpath()

            let color = active ? Palette.ink : Palette.faint
            ctx.stroke(head, with: .color(color), style: StrokeStyle(lineWidth: 1.6 * s, lineCap: .round, lineJoin: .round))
            let eyeR = 0.9 * s
            for ex in [7.6, 12.4] as [CGFloat] {
                let c = pt(ex, 10.6)
                ctx.fill(Path(ellipseIn: CGRect(x: c.x - eyeR, y: c.y - eyeR, width: eyeR * 2, height: eyeR * 2)), with: .color(color))
            }
        }
        .frame(width: 22, height: 22)
    }
}
