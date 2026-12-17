# UU Remote Portrait Workspace

[Chinese](README.md)

A standard Clowder AI plugin (`official.uu-remote`) for streaming Clowder to your phone over NetEase UU Remote. It keeps the native Clowder cat conversation, detects the UU virtual display and rotates it upright, and adds an upright Rime keyboard, finger scrolling, a first-run setup guide, and outbound mobile notifications through the WeChat Personal Connector.

## Getting Started

The **带猫出门** (“Take the cat out”) guide in the sidebar walks through three steps:

1. **PC**: detect UU Remote for Windows, launch it when installed, or open the official download page when missing.
2. **Phone**: scan the Android or iPhone QR code, log in with the same account, and connect to this PC; the guide detects the UU session automatically.
3. **WeChat**: enable **WeChat Personal Connector** in Clowder and complete its WeChat QR login, then send a message from WeChat to the connector so it binds a `WeChat …` thread. Pick that thread in the guide, send a test reminder, and confirm receipt. No ServerChan account, SendKey, daily 5-message limit, or ntfy app is required.

The guide opens once when notifications are not configured yet. Existing notification configurations are left untouched, and skipping notifications does not affect the portrait workspace.

## Capabilities

- **Automatic portrait rotation**: rotates when the UU virtual display appears, with a manual “Rotate UU” control in the sidebar. Configure `auto`, `phone-aspect`, or `off`.
- **Native conversation reuse**: keeps streaming messages, tool cards, approval cards, `@cat` mentions, and live status without copying the conversation.
- **Embedded upright Rime keyboard**: full-pinyin/short-pinyin input, Chinese/English/number switching, cat selection, and one-tap send.
- **Finger scrolling**: maps UU Remote’s drag-style touch input for smooth scrolling over the chat and composer.
- **First-run setup guide**: three guided steps for the Windows client, phone QR installation and connection, and notification binding.
- **WeChat notifications without ServerChan**: **WeChat Personal Connector** (iLink) relays reminders to a bound WeChat conversation. The connector must stay logged in and running, and a bound `WeChat …` thread must exist. No ServerChan account, SendKey, or daily 5-message limit is involved. ntfy and WxPusher remain available; ServerChan channels are kept only for old configurations.
- **Outbound mobile notifications**: sends only for decisions, mentions, or completed long-running work, with deduplication and presence gating. WeChat reminders are authored as “UU 远程提醒” plugin messages in the bound Clowder thread and relayed by the connector; no cat is woken.
- **Theme-aware UI**: control bar, scrim, composer, and keyboard consume the active PDL theme tokens.

## Configuration

- **`port`**: loopback port, default `48125`, bound to `127.0.0.1` only.
- **`autoRotateMode`**: `phone-aspect` (default: only phone-aspect virtual displays), `auto` (compatibility: every UU virtual display, may misfire), or `off`.
- **`holdToApproveMs`**: hold duration for approval safety, default `600`; `0` enables a two-step confirmation bar.
- **`quickPhrases`**: comma-separated one-tap progression chips.
- **WeChat notifications (`wechat-personal`)**: the guide walks through WeChat Personal Connector and selects its bound `WeChat …` thread. No key is required. The connector must be installed, enabled, and running; use a dedicated WeChat conversation for notifications when possible.
- **WeChat notification thread (`wechatThread`)**: optional manual selection of the Clowder thread bound by WeChat Personal Connector. When empty, the newest `WeChat …` thread is used. Re-select it or re-run the guide after using `/new` to switch the connector's thread.
- **Other channels**: `ntfy`, `wxpusher`, `wecom`, and the legacy `serverchan` / `serverchan3` channels remain available via manual `pushTarget` / `pushSecret` configuration.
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
- WeChat notifications use the local Clowder plugin messaging channel. UU never reads WeChat Personal Connector's botToken or private thread mappings. Reminders also appear in the bound Clowder thread, with no `wake` and therefore no cat invocation.

## 0.1.30

- Switched the recommended WeChat path to **WeChat Personal Connector**: UU authors a “UU 远程提醒” plugin message into the connector's bound Clowder thread, and the connector relays it to WeChat without ServerChan or its daily 5-message limit.
- Reworked the setup guide's third step to detect the connector and its `WeChat …` notification thread, send a test reminder, and enable notifications after confirmation.
- Added the `wechat-personal` channel and optional `wechatThread` setting. Legacy channels remain compatible; ServerChan is no longer recommended by the guide.

> Compatibility note: the current Clowder Host includes a `reason` field on plugin message-subscription deliveries. The catalog WeChat Personal Connector `0.1.0-alpha.8` validates deliveries with an older SDK that rejects that field, causing a `TypeError` on send. This machine has the compatibility bridge installed in connector `0.1.0-alpha.9`; reinstalling `0.1.0-alpha.8` from the catalog will break WeChat delivery again.

## 0.1.29 (historical)

- Added the **带猫出门** first-run guide for UU client detection, phone QR onboarding, connection detection, and ServerChan Turbo WeChat binding.
- Added the `serverchan` channel for WeChat notifications without installing ntfy; the free ServerChan Turbo tier allows 5 messages per day.
- Existing notification configurations and channels are preserved.

## 0.1.10

- Updated plugin details, setup steps, and documentation.
- Removed the deprecated standalone 430×932 companion-window entry.
