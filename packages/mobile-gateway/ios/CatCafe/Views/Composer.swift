import CatCafeKit
import SwiftUI

/// The floating input at the bottom: the brightest thing on screen (paper on the work surface).
/// Voice input in this version is the keyboard's own dictation.
struct ComposerBar: View {
    @Binding var text: String
    let placeholder: String
    var offline: Bool
    var focused: FocusState<Bool>.Binding
    var onSend: () -> Void

    private var canSend: Bool {
        !offline && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 8) {
                TextField(placeholder, text: $text, axis: .vertical)
                    .font(.system(size: 16))
                    .foregroundStyle(Palette.ink)
                    .tint(Palette.primary)
                    .lineLimit(1...6)
                    .focused(focused)
                    .padding(.vertical, 9)
                    .padding(.leading, 8)
                    .accessibilityLabel(placeholder)
                    .accessibilityIdentifier("composerField")
                Button(action: send) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(canSend ? Palette.canvas : Palette.muted)
                        .frame(width: 36, height: 36)
                        .background(canSend ? Palette.primary : Palette.surface3, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel("发送")
                .accessibilityIdentifier("composerSend")
            }
            if offline {
                Text(text.isEmpty ? "连上家里才能发送" : "草稿已保存在本机，连上即可发送")
                    .font(Fonts.meta)
                    .foregroundStyle(Palette.muted)
                    .padding(.leading, 8)
                    .padding(.bottom, 2)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 6)
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(Palette.hairlineStrong))
        .shadow(color: Palette.ink.opacity(0.08), radius: 14, y: 6)
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 6)
    }

    private func send() {
        guard canSend else { return }
        onSend()
    }
}

/// Fades the work surface out under the floating composer so text does not collide with it.
struct ComposerBackdrop: View {
    var body: some View {
        LinearGradient(
            stops: [
                .init(color: Palette.surface1.opacity(0), location: 0),
                .init(color: Palette.surface1.opacity(0.92), location: 0.35),
                .init(color: Palette.surface1, location: 1),
            ],
            startPoint: .top, endPoint: .bottom
        )
        .ignoresSafeArea(edges: .bottom)
    }
}
