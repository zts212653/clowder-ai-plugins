import AVFoundation
import CatCafeKit
import SwiftUI
import UIKit

struct PairingView: View {
    @Environment(AppModel.self) private var app
    let notice: String?
    /// A link that arrived from outside (the Camera app opened `catcafe://pair?...`).
    @Binding var incomingLink: String?

    @State private var pasted = ""
    @State private var busy = false
    @State private var error: String?
    @State private var cameraState: CameraState = .unknown
    @State private var lastScanned: String?
    @FocusState private var fieldFocused: Bool

    enum CameraState { case unknown, ready, denied, unavailable }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Cat Café")
                        .font(Fonts.brand)
                        .foregroundStyle(Palette.ink)
                    Text("连上家里的 Mac")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(Palette.ink)
                    Text("在 Mac 上打开 Cat Café 的手机配对码，用这里扫一下。Mac 没填外网地址时，手机要和它连同一个 Wi‑Fi。")
                        .font(.system(size: 15))
                        .lineSpacing(4)
                        .foregroundStyle(Palette.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 24)

                if let notice {
                    Label(notice, systemImage: "exclamationmark.circle")
                        .font(.system(size: 14))
                        .foregroundStyle(Palette.warningText)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 10))
                }

                scanner

                VStack(alignment: .leading, spacing: 8) {
                    Text("或者粘贴配对链接")
                        .font(Fonts.section)
                        .foregroundStyle(Palette.muted)
                    HStack(spacing: 8) {
                        TextField("catcafe://pair?…", text: $pasted, axis: .vertical)
                            .font(.system(size: 15, design: .monospaced))
                            .lineLimit(1...4)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .focused($fieldFocused)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 11)
                            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12))
                            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairlineStrong))
                            .accessibilityLabel("配对链接")
                            .accessibilityIdentifier("pairLinkField")
                        Button {
                            if let clip = UIPasteboard.general.string { pasted = clip }
                        } label: {
                            Image(systemName: "doc.on.clipboard")
                                .font(.system(size: 16))
                                .frame(width: 44, height: 44)
                                .foregroundStyle(Palette.body)
                                .background(Palette.surface2, in: RoundedRectangle(cornerRadius: 12))
                        }
                        .accessibilityLabel("从剪贴板粘贴")
                    }
                    Button {
                        fieldFocused = false
                        Task { await pair(pasted) }
                    } label: {
                        HStack {
                            if busy { ProgressView().tint(Palette.canvas) }
                            Text(busy ? "正在连…" : "连接")
                        }
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(Palette.canvas)
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                        .background(pasted.isEmpty || busy ? Palette.primary.opacity(0.45) : Palette.primary,
                                    in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(pasted.isEmpty || busy)
                    .accessibilityIdentifier("pairConnect")
                }

                if let error {
                    Text(error)
                        .font(.system(size: 14))
                        .foregroundStyle(Palette.criticalText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 30)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Palette.surface1.ignoresSafeArea())
        .task { await prepareCamera() }
        .task(id: incomingLink) {
            guard let link = incomingLink else { return }
            incomingLink = nil
            pasted = link
            await pair(link)
        }
    }

    @ViewBuilder private var scanner: some View {
        ZStack {
            switch cameraState {
            case .ready:
                QRScannerView { code in
                    guard !busy, code != lastScanned else { return }
                    lastScanned = code
                    pasted = code
                    Task { await pair(code) }
                }
                RoundedRectangle(cornerRadius: 18)
                    .strokeBorder(Palette.canvas.opacity(0.85), style: StrokeStyle(lineWidth: 2, dash: [10, 8]))
                    .padding(40)
            case .unknown:
                ProgressView()
            case .denied:
                cameraNote("相机权限没开。到「设置 › Cat Café」打开相机，或者在下面粘贴链接。", icon: "camera")
            case .unavailable:
                cameraNote("这台设备没有可用的相机，在下面粘贴配对链接就行。", icon: "camera.metering.unknown")
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 260)
        .background(cameraState == .ready ? Color.black : Palette.surface2)
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Palette.hairline))
    }

    private func cameraNote(_ text: String, icon: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 28)).foregroundStyle(Palette.muted)
            Text(text)
                .font(.system(size: 14))
                .foregroundStyle(Palette.body)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(24)
    }

    private func prepareCamera() async {
        guard AVCaptureDevice.default(for: .video) != nil else {
            cameraState = .unavailable
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: cameraState = .ready
        case .notDetermined: cameraState = await AVCaptureDevice.requestAccess(for: .video) ? .ready : .denied
        default: cameraState = .denied
        }
    }

    private func pair(_ raw: String) async {
        error = nil
        let link: PairingLink
        do {
            link = try PairingLink(parsing: raw)
        } catch {
            self.error = "这不是 Cat Café 的配对链接。它应该以 catcafe://pair 开头。"
            return
        }
        busy = true
        defer { busy = false }
        do {
            try await app.pair(with: link)
        } catch let gateway as GatewayError {
            lastScanned = nil
            switch gateway {
            case .http(_, let code, let message):
                error = message ?? "配对没成功（\(code ?? "unknown")）。配对码 5 分钟内有效、只能用一次，在 Mac 上换一个新的再试。"
            case .certificateMismatch:
                error = "连到的不是配对码里那台 Mac（证书对不上），没有继续。"
            case .unreachable:
                if let tunnel = link.endpoint.tunnelHost {
                    error = "连不上家里的 Mac（经 \(tunnel)）。确认手机能上网、Mac 上的 Cat Café 开着。"
                } else {
                    error = "连不上家里的 Mac。确认手机和 Mac 在同一个 Wi‑Fi、Mac 上的 Cat Café 开着。"
                }
            default:
                error = AppModel.describe(gateway)
            }
        } catch let keeping as AppModel.KeepingFailed {
            lastScanned = nil
            self.error = "手机上还有没发出去的内容，没能先存好，所以先没配对：\(keeping.localizedDescription)"
        } catch {
            lastScanned = nil
            self.error = "没存进钥匙串：\(error.localizedDescription)"
        }
    }
}

/// Camera preview that reports the first QR code it sees.
struct QRScannerView: UIViewRepresentable {
    var onCode: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        let session = AVCaptureSession()
        if let device = AVCaptureDevice.default(for: .video),
           let input = try? AVCaptureDeviceInput(device: device),
           session.canAddInput(input) {
            session.addInput(input)
            let output = AVCaptureMetadataOutput()
            if session.canAddOutput(output) {
                session.addOutput(output)
                output.setMetadataObjectsDelegate(context.coordinator, queue: .main)
                output.metadataObjectTypes = output.availableMetadataObjectTypes.contains(.qr) ? [.qr] : []
            }
        }
        view.previewLayer.session = session
        view.previewLayer.videoGravity = .resizeAspectFill
        context.coordinator.session = session
        DispatchQueue.global(qos: .userInitiated).async { session.startRunning() }
        return view
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {
        context.coordinator.onCode = onCode
    }

    static func dismantleUIView(_ uiView: PreviewView, coordinator: Coordinator) {
        let session = coordinator.session
        DispatchQueue.global(qos: .userInitiated).async { session?.stopRunning() }
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        var onCode: (String) -> Void
        var session: AVCaptureSession?

        init(onCode: @escaping (String) -> Void) { self.onCode = onCode }

        func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
            guard let code = metadataObjects.compactMap({ $0 as? AVMetadataMachineReadableCodeObject }).first?.stringValue,
                  code.lowercased().hasPrefix("catcafe://")
            else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onCode(code)
        }
    }
}
