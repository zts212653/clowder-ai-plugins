# Clowder remote access

[Chinese](README.md)

Version 0.2.0 retains the `official.uu-remote` ID, UU keyboard and notification settings. Open **带猫出门** in the sidebar. Choose one browser channel or NetEase UU. WeChat reminders can be configured independently.

* **LAN** selects one private IPv4 interface. HTTP sends credentials and chats in cleartext. Use a trusted private network only. Stop before changing networks. Never forward the LAN port to the internet.
* **Cloudflare** requires cloudflared on PATH. Use the Cloudflare login button to authorize a zone in the browser, or run `cloudflared tunnel login` locally and refresh. Reuse a locally authorized tunnel or confirm creation of a new subdomain and DNS record.
* **HTTPS server** uses SSH with an already verified host key and noninteractive authentication. Enter `ssh my-server` or `ssh -p 2222 user@example.com`. Forward the original Host header to a server loopback port from your existing proxy, then save and start SSH forwarding. On a blank Linux machine you can explicitly authorize Caddy installation with admin privileges, ports 80/443 and an sslip.io certificate.
* **UU** uses the existing native portrait desktop and requires no browser gateway.

## Pair a mobile browser

Start a channel, select **配对设备** and scan the address. For HTTPS you can add the page to the Home Screen before entering the code. The QR contains only a URL. Enter the eight-character single-use code within five minutes and the optional passphrase. Five mistakes, cancellation or switching origins invalidates the code. Return to the root address after pairing.

Only pair your own devices. They can read chats, send messages, answer questions, approve requests and stop tasks. Channel, desktop and WeChat management remain local. Devices are origin-bound and expire after 90 inactive days. Revoke individual devices from the computer or tap 解除配对 on the phone. Changing the passphrase affects new pairings only.

The gateway defaults to port 48126 and stores settings and credential digests in the plugin data directory under `remote-access/`. Disabling the plugin disconnects clients. Re-enabling attempts to restore a previously active channel. Stop access explicitly to prevent restoration. Stopping preserves DNS, server resources and device records. Keep the core and local inspection ports private.

## NetEase UU setup

The `带猫出门` (“Take the cat out”) guide in the sidebar walks through three steps:

1. **PC**: detect UU Remote for Windows, launch it when installed, or open the official download page when missing.
2. **Phone**: scan the Android or iPhone QR code, log in with the same account, and connect to this PC; the guide detects the UU session automatically.
3. **WeChat reminders**: connect **WeChat Personal Connector** from the guide (the button opens the connector's detail page directly; returning auto-checks install/enable state without losing progress). One WeChat account is enough: after QR confirmation, open the new bot chat that appears in WeChat (usually `微信ClawBot`) and send the one-time pairing code from that private chat. The guide offers a copy button for the full `绑定 123456` command, shows remaining time and remaining attempts after a wrong code, then shows the recipient and a test message with a short verification code. Automatic reminders start only after you confirm receipt. From then on, only that tested private chat is used; a changed login or missing recipient pauses reminders instead of choosing another chat.

Phone streaming and WeChat reminders work independently: step 2 can be skipped, and reminders do not require a connected phone session. The guide opens once when notifications are not configured yet. After closing it, the `带猫出门` sidebar entry reopens it at any time. Selecting 微信个人连接器 in 手机通知通道 while reminders are not yet configured also opens the WeChat reminder step automatically. Existing notification configurations are left untouched, and skipping notifications does not affect the portrait workspace.

## Capabilities

- **Automatic portrait rotation**: rotates when the UU virtual display appears, with a manual “Rotate UU” control in the sidebar. Configure `auto`, `phone-aspect`, or `off`.
- **Native conversation reuse**: keeps streaming messages, tool cards, approval cards, `@cat` mentions, and live status without copying the conversation.
- **Embedded upright Rime keyboard**: full-pinyin/short-pinyin input, Chinese/English/number switching, cat selection, and one-tap send.
- **Finger scrolling**: maps UU Remote’s drag-style touch input for smooth scrolling over the chat and composer.
- **First-run setup guide**: three guided steps for the Windows client, phone QR installation and connection, and notification binding.
- **WeChat notifications without ServerChan**: **WeChat Personal Connector** (iLink) delivers reminders to the private WeChat chat you tested and confirmed. The connector must stay logged in and running. No ServerChan account, SendKey, or daily 5-message limit is involved. ntfy and WxPusher remain available; ServerChan channels are kept only for old configurations.
- **Outbound mobile notifications**: sends for confirmations, mentions, or completed long-running work, with deduplication. The default “when away” timing does not send while any screen is on and unlocked, and does not replay a suppressed event later; a locked or fully off display allows delivery. Manual tests ignore screen timing. Automatic text on every channel contains only the reminder category and a request to return to Clowder, not task names, summaries, or approval credentials. WeChat reminders do not create or wake a Clowder conversation.
- **Theme-aware UI**: control bar, scrim, composer, and keyboard consume the active PDL theme tokens.

## Configuration

- **`port`**: loopback port, default `48125`, bound to `127.0.0.1` only.
- **`autoRotateMode`**: `phone-aspect` (default: only phone-aspect virtual displays), `auto` (compatibility: every UU virtual display, may misfire), or `off`.
- **`holdToApproveMs`**: hold duration for approval safety, default `600`; `0` enables a two-step confirmation bar.
- **`quickPhrases`**: comma-separated one-tap progression chips.
- **WeChat notifications (`wechat-personal`)**: the guide handles login, pairing, and test confirmation without asking for keys or internal IDs. The connector must be installed, enabled, running, and support the reminder operation (`0.1.0-alpha.10` or newer). Only a connector-confirmed opaque recipient reference and authorization generation are stored. A connector recognizes one current recipient: confirming or rebinding revokes the old target and advances the authorization generation, invalidating old targets and old-generation requests. Conversation titles are never used to infer a recipient.
- **Recipient fields (`wechatTargetRef` / `wechatTargetGeneration` / `wechatTargetLabel`)**: stored by the guide, not shown to users. Re-test after migrating machines or changing the WeChat login.
- **Legacy `wechatThread`**: disabled and hidden. An old thread ID or title was never confirmed as a private WeChat recipient, so upgraded configurations pause with “confirm recipient” and never select the newest conversation or keep sending to an unconfirmed thread.
- **Other channels**: `ntfy`, `wxpusher`, `wecom`, and the legacy `serverchan` / `serverchan3` channels remain available via manual `pushTarget` / `pushSecret` configuration.
- **Timing (`pushTiming`)**: `leaving` (default) or `always`. If screen probing is unavailable, automatic reminders send as “always” and the guide says so.
- **Event switches**: `pushOnConfirmations`, `pushOnMentions`, and `pushOnDone` (all on by default). Keep at least one. Ordinary chat is not a long task. The legacy `pushEvents` combination is mapped once and then hidden.

## Phone Setup

1. Install and enable **UU Remote Portrait Workspace** in Clowder AI settings → Plugins.
2. Use `带猫出门` in the sidebar to finish the PC client, phone QR connection, and WeChat notification setup.
3. Connect NetEase UU Remote on your phone and tap **Rotate Screen**.
4. The desktop rotates automatically; use **Rotate UU** in the sidebar to switch manually.
5. Enable **Touch Mode** in UU Remote and **Privacy Screen** when away from your desk.
6. Tap the composer for the embedded Rime keyboard, or use approval controls and quick chips directly.

## Security Boundary

- The UU inspection page remains loopback-only (default 48125). The separate opt-in browser gateway binds the chosen LAN interface or loopback for HTTPS tunnels.
- Every local write validates `Host`, `Origin`, and a per-boot CSRF token.
- Automatic reminders on every channel contain only a category hint and a request to return to Clowder, without task names, summaries, source blocks, or secrets. Test messages add a 4-digit code.
- UU calls only the connector's public owner-local reminder operation. It never reads the connector's botToken, raw WeChat identifiers, or private mappings, and cannot choose an arbitrary recipient. The connector rechecks authorization and the exact recipient for every test and automatic send. No plugin-message broadcast is used.

## 0.2.0 checks and troubleshooting

* If the phone cannot connect, verify the selected network interface, Wi-Fi client isolation, firewall rules and HTTPS proxy Host header. A running tunnel process alone does not prove external reachability.
* Copying a link does not copy the pairing code. Closing the pairing dialog cancels its code. If a browser and Home Screen app have separate storage, pair each separately. A changed origin requires pairing again. Revoke lost devices even if their original entry is stopped.
* Run `pnpm test` in this directory. With Playwright and Chromium installed, run `node test/access-browser.mjs` (optional module path via `PLAYWRIGHT_PATH`). Run `node test/access-soak.mjs 12` for a real-time multi-device expiry and restart cycle using temporary data and a private loopback listener. No provider deployment is needed.
* Adapted from [mindfn/Hostlet-plugins remote-access](https://github.com/mindfn/Hostlet-plugins/tree/923fee1d811ac03d95f162ebd5ba3d8c850d3744/remote-access). See [MIT license](runtime/access/LICENSE), [QR license](runtime/access/vendor/uqr.LICENSE) and [porting notes](runtime/access/NOTICE.md). No migration of Hostlet owner credentials, terminal proxy or DNS removal operation.

## 0.1.31

- Pair a private WeChat chat with a one-time code, test with a connector-issued verification code, and enable only after explicit receipt confirmation. Event delivery is idempotent and rechecks authorization at send time.
- Pause on changed login, missing recipient, or invalid authorization. Never infer recipients from `WeChat …` thread titles or fall back to the newest conversation, and never write reminders into ordinary conversations.
- Add a focused recipient/settings screen with a direct plugin-settings link, automatic QR/pairing continuation, test/check, change recipient, close, and save readback. A submitted save that has not been read back is not shown as success.
- Add `pushTiming` and three independent event switches; default WeChat text contains only a category hint. Old WeChat settings require re-confirmation.

> Compatibility: targeted WeChat reminders require WeChat Personal Connector `0.1.0-alpha.10` and the Host's existing owner-local plugin operation route. These local package versions have not been published to the catalog; until the connector is installed or updated, the guide reports “update WeChat connector” instead of using the old broadcast path.

## 0.1.30

- Switched the recommended WeChat path to **WeChat Personal Connector**: UU authors a `UU 远程提醒` plugin message into the connector's bound Clowder thread, and the connector relays it to WeChat without ServerChan or its daily 5-message limit.
- Reworked the setup guide's third step to detect the connector and its `WeChat …` notification thread, send a test reminder, and enable notifications after confirmation.
- Added the `wechat-personal` channel and optional `wechatThread` setting. Legacy channels remain compatible; ServerChan is no longer recommended by the guide.

> 0.1.30 compatibility note: the old implementation depended on a local WeChat Personal Connector `0.1.0-alpha.9` with a message-subscription `reason` compatibility bridge. Version 0.1.31 uses the connector's targeted reminder operation instead.

## 0.1.29 (historical)

- Added the `带猫出门` first-run guide for UU client detection, phone QR onboarding, connection detection, and ServerChan Turbo WeChat binding.
- Added the `serverchan` channel for WeChat notifications without installing ntfy; the free ServerChan Turbo tier allows 5 messages per day.
- Existing notification configurations and channels are preserved.

## 0.1.10

- Updated plugin details, setup steps, and documentation.
- Removed the deprecated standalone 430×932 companion-window entry.
