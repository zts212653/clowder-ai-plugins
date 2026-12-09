# UU Remote Portrait Workspace

[Chinese](README.md)

A standard Clowder AI plugin (`official.uu-remote`) for streaming Clowder to your phone over NetEase UU Remote. It keeps the native Clowder cat conversation, detects the UU virtual display and rotates it upright, and adds an upright Rime keyboard, finger scrolling, and outbound mobile notifications.

## Capabilities

- **Automatic portrait rotation**: rotates when the UU virtual display appears, with a manual “Rotate UU” control in the sidebar. Configure `auto`, `phone-aspect`, or `off`.
- **Native conversation reuse**: keeps streaming messages, tool cards, approval cards, `@cat` mentions, and live status without copying the conversation.
- **Embedded upright Rime keyboard**: full-pinyin/short-pinyin input, Chinese/English/number switching, cat selection, and one-tap send.
- **Finger scrolling**: maps UU Remote’s drag-style touch input for smooth scrolling over the chat and composer.
- **Outbound mobile notifications**: WxPusher, ntfy, ServerChan3, and WeCom; sends only for decisions, mentions, or completed long-running work, with deduplication and presence gating.
- **Theme-aware UI**: control bar, scrim, composer, and keyboard consume the active PDL theme tokens.

## Configuration

- **`port`**: loopback port, default `48125`, bound to `127.0.0.1` only.
- **`autoRotateMode`**: `phone-aspect` (default: only phone-aspect virtual displays), `auto` (compatibility: every UU virtual display, may misfire), or `off`.
- **`holdToApproveMs`**: hold duration for approval safety, default `600`; `0` enables a two-step confirmation bar.
- **`quickPhrases`**: comma-separated one-tap progression chips.
- **Push**: choose `pushChannel`, then set `pushTarget` and `pushSecret`; ntfy public topics need no secret and support `uuremote://` deep links.
- **`pushEvents`**: `decisions_only` or `decisions_and_done` (default).

## Phone Setup

1. Install and enable **UU Remote Portrait Workspace** in Clowder AI settings → Plugins.
2. Connect NetEase UU Remote on your phone and tap **Rotate Screen**.
3. The desktop rotates automatically; use **Rotate UU** in the sidebar to switch manually.
4. Enable **Touch Mode** in UU Remote and **Privacy Screen** when away from your desk.
5. Tap the composer for the embedded Rime keyboard, or use approval controls and quick chips directly.

## Security Boundary

- Strictly binds to `127.0.0.1`, default port `48125`; never listens on LAN or the public internet.
- Every local write validates `Host`, `Origin`, and a per-boot CSRF token.
- Notifications contain only cat names, thread titles, and truncated summaries; never source blocks or secrets.

## 0.1.10

- Updated plugin details, setup steps, and documentation.
- Removed the deprecated standalone 430×932 companion-window entry.
