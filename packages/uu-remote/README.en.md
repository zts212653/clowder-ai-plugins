# UU Remote Portrait Workspace

[Chinese](README.md)

A standard Clowder AI plugin (`official.uu-remote`) for streaming Clowder to your phone over NetEase UU Remote. It keeps the native Clowder cat conversation, detects the UU virtual display and rotates it upright, and adds an upright Rime keyboard, finger scrolling, a first-run setup guide, and outbound mobile notifications.

## Getting Started

The **带猫出门** (“Take the cat out”) guide in the sidebar walks through three steps:

1. **PC**: detect UU Remote for Windows, launch it when installed, or open the official download page when missing.
2. **Phone**: scan the Android or iPhone QR code, log in with the same account, and connect to this PC; the guide detects the UU session automatically.
3. **WeChat**: log in to ServerChan Turbo with WeChat, copy the `SCT` SendKey, paste it into the guide, and confirm the test notification. No extra ntfy app is required.

The guide opens once when notifications are not configured yet. Existing notification configurations are left untouched, and skipping notifications does not affect the portrait workspace.

## Capabilities

- **Automatic portrait rotation**: rotates when the UU virtual display appears, with a manual “Rotate UU” control in the sidebar. Configure `auto`, `phone-aspect`, or `off`.
- **Native conversation reuse**: keeps streaming messages, tool cards, approval cards, `@cat` mentions, and live status without copying the conversation.
- **Embedded upright Rime keyboard**: full-pinyin/short-pinyin input, Chinese/English/number switching, cat selection, and one-tap send.
- **Finger scrolling**: maps UU Remote’s drag-style touch input for smooth scrolling over the chat and composer.
- **First-run setup guide**: three guided steps for the Windows client, phone QR installation and connection, and notification binding.
- **WeChat without another app**: ServerChan Turbo sends reminders to WeChat after a WeChat QR login; the free tier includes 5 messages per day. ntfy, WxPusher, ServerChan3, and WeCom remain available.
- **Outbound mobile notifications**: sends only for decisions, mentions, or completed long-running work, with deduplication and presence gating.
- **Theme-aware UI**: control bar, scrim, composer, and keyboard consume the active PDL theme tokens.

## Configuration

- **`port`**: loopback port, default `48125`, bound to `127.0.0.1` only.
- **`autoRotateMode`**: `phone-aspect` (default: only phone-aspect virtual displays), `auto` (compatibility: every UU virtual display, may misfire), or `off`.
- **`holdToApproveMs`**: hold duration for approval safety, default `600`; `0` enables a two-step confirmation bar.
- **`quickPhrases`**: comma-separated one-tap progression chips.
- **Notifications**: the guide can bind WeChat automatically. Manual configuration accepts `serverchan` (ServerChan Turbo `SCT` SendKey), `ntfy`, `wxpusher`, `serverchan3`, or `wecom`; ntfy public topics need no secret and support `uuremote://` deep links.
- **`pushEvents`**: `decisions_only` or `decisions_and_done` (default).

## Phone Setup

1. Install and enable **UU Remote Portrait Workspace** in Clowder AI settings → Plugins.
2. Use **带猫出门** in the sidebar to finish the PC client, phone QR connection, and WeChat notification setup.
3. Connect NetEase UU Remote on your phone and tap **Rotate Screen**.
4. The desktop rotates automatically; use **Rotate UU** in the sidebar to switch manually.
5. Enable **Touch Mode** in UU Remote and **Privacy Screen** when away from your desk.
6. Tap the composer for the embedded Rime keyboard, or use approval controls and quick chips directly.

## Security Boundary

- Strictly binds to `127.0.0.1`, default port `48125`; never listens on LAN or the public internet.
- Every local write validates `Host`, `Origin`, and a per-boot CSRF token.
- Notifications contain only cat names, thread titles, and truncated summaries; never source blocks or secrets.

## 0.1.29

- Added the **带猫出门** first-run guide for UU client detection, phone QR onboarding, connection detection, and ServerChan Turbo WeChat binding.
- Added the `serverchan` channel for WeChat notifications without installing ntfy; the free ServerChan Turbo tier allows 5 messages per day.
- Existing notification configurations and channels are preserved.

## 0.1.10

- Updated plugin details, setup steps, and documentation.
- Removed the deprecated standalone 430×932 companion-window entry.
