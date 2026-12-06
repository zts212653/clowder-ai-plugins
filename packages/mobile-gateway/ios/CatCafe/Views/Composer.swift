import CatCafeKit
import SwiftUI

/// The floating input at the bottom: the brightest thing on screen (paper on the work surface).
/// Voice input in this version is the keyboard's own dictation.
struct ComposerBar: View {
    @Binding var text: String
    let placeholder: String
    var offline: Bool
    var focused: FocusState<Bool>.Binding
    /// Said above the field for a 「问问」 draft: the cat it goes to, or that it cannot be reached.
    var recipient: AskTarget.Recipient? = nil
    var onSend: () -> Void

    private var canSend: Bool {
        !offline && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let recipient { recipientLine(recipient) }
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

    private func recipientLine(_ recipient: AskTarget.Recipient) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            switch recipient {
            case .cat(_, let name):
                Image(systemName: "paperplane").font(.system(size: 11))
                Text("发给 \(name)")
            case .unreachable:
                Image(systemName: "exclamationmark.circle").font(.system(size: 11))
                Text("叫不到发起的猫了：发出去会交给这条线平常回话的猫")
            }
        }
        .font(Fonts.meta)
        .foregroundStyle(recipient == .unreachable ? Palette.warningText : Palette.muted)
        .padding(.leading, 8)
        .padding(.top, 2)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("composerRecipient")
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

/// Above the composer when another device changed the host draft while this one held its own
/// edit: nothing is saved over either until the owner picks one.
struct DraftConflictBar: View {
    var onUseHost: () -> Void
    var onUseLocal: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(Palette.warning).frame(width: 7, height: 7)
            Text("电脑上也改了草稿")
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(Palette.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
            Spacer(minLength: 4)
            choice("用电脑上的", id: "useHostDraft", action: onUseHost)
            choice("用这里的", id: "useLocalDraft", action: onUseLocal)
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 7)
        // The warning tint over paper, so the history does not show through.
        .background(Palette.warningSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.warningBorder))
        .shadow(color: Palette.ink.opacity(0.06), radius: 8, y: 3)
        .padding(.horizontal, 12)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("draftConflictBar")
    }

    private func choice(_ label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(label, action: action)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(Palette.primaryActive)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(Palette.canvas, in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Palette.hairlineStrong))
            .buttonStyle(.plain)
            .fixedSize()
            .accessibilityIdentifier(id)
    }
}
