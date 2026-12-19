# WeChat Personal Connector

[Chinese](README.md) · English

`@clowder-ai/connector-weixin` packages iLink long polling, message normalization, QR login, media transfer,
typing, and reply delivery for a Clowder AI Host.

## Configuration

The Host projects the Bot Token and optional media behavior explicitly from the manifest. The Bot Token is
written only by the `weixin_qr_login` operation target. It remains hidden and required for runtime
readiness; QR setup is available while the plugin is disabled. Saving a token preserves the Host enable intent. Relative Host media URLs have no package-side base URL override
anymore: outbound media with a relative URL fails closed with a clear error instead of being silently sent.

## Security and authority

The Host owns installation, caller context, credentials, connector bindings, wake policy, delivery, and durable
checkpoint state. Ordinary message text, including `@`, cannot mint a binding or wake an Agent.

## Lifecycle and recovery

### Targeted reminders for UU Remote

Version `0.1.0-alpha.10` exposes a `weixin_reminder` capability through the Host's existing owner-local plugin operation route. It is managed by the UU Remote guide; its actions are declared as `row` and are not standalone settings buttons.

- **Pair, test, then confirm.** A logged-in connector can issue a 6-digit pairing code that expires in 5 minutes and allows at most 5 attempts. Only a direct message containing `绑定 <code>` selects that chat. The connector consumes that short-lived command before the inbound business queue, so it creates no conversation and wakes no cat. Group messages are never eligible.
- **Opaque references only.** Raw WeChat identifiers, context tokens and the login token stay in the connector. UU receives a random target reference, a masked short ID and the current authorization generation. Every test and send rechecks the exact target. There is no title-based inference, newest-chat fallback or broadcast.
- **Verification codes and expiring tests.** A new test supersedes older tests; test records live for 10 minutes. Results distinguish accepted, explicitly failed and unknown. Automatic sending is enabled only after the user explicitly confirms receipt. Failed or superseded tests cannot be confirmed; an unknown attempt requires the user to check the actual message before confirming. Confirming a new recipient revokes the old one and advances the authorization generation, so the connector accepts only one current reminder recipient. Automatic sends accept only that current recipient and require a unique request ID; retries of the same ID do not send twice.
- **Receipt validation.** Only an explicit numeric `ret` / `errcode = 0`, a protocol `message_id` success receipt, or the exact empty object `{}` returned by the live gateway for a delivered reminder is accepted. `null`, arrays, non-empty unrecognized objects, non-numeric status codes and timeouts stay `unknown`. An `unknown` attempt settles terminally and can still be confirmed after the user checks the message; retrying the same request ID never resends.
- **Fail closed.** A new login token or a new confirmed recipient rotates the authorization generation and revokes old confirmations. Requests from an old generation, old targets, expired targets and a missing login all reject delivery. Pairing and confirmation state remain in this plugin's storage namespace. Disconnecting WeChat clears reminder authorization.

UU calls these owner-local actions through the existing Host route. They add no network listener or external access token. Ordinary users should use the UU Remote guide; writing a target reference directly cannot skip test confirmation.

The iLink polling cursor and context tokens use the existing Host-owned state surface. They must not be stored
in package-local files or ambient Redis. Rollback drains polling before the preserved Core adapter starts.

Inbound CDN locators share that manifest-declared private state surface but never enter the Host envelope,
logs, or transcript. Public messages carry only a `pmr_*` reference plus `sourceEventId`; the declared media
source serves bounded chunks and settlement deletes the locator.

The Host-loadable builtin runtime is implemented in this package and uses only the existing Host-owned
binding, configuration/secret, state, and messaging surfaces.

## Connection controls

Use `weixin_qr_login` (`qr-generate` / `qr-status` / `disconnect`) for QR setup and `weixin.test`
to check the connection. QR login obtains a Bot Token; the Host saves it and controls activation.

## Commands and configuration

The builtin entrypoint intercepts `/where`, `/new`, `/threads`, `/use`, `/thread`, `/commands`, `/cats`,
`/status`, `/history`, `/unbind`, `/allow-group`, `/deny-group`, `/focus`, and `/ask` before ordinary ingress.
Commands reply through the provider and keep their audit quiet. Only an explicit body in `/thread` or
`/ask` requests Agent invocation; successful delivery is acknowledged only after the Host accepts it.
`/use` traverses the owner-visible live thread inventory beyond the first 50 rows, deduplicates IDs and
rejects a non-progressing or exhausted traversal instead of selecting from an incomplete list.

This adapter supports direct conversations only. Configure the original account/login fields and receive messages;
there is no group-permission page, permission initialization or legacy-import step. Group management commands
do not grant a direct-message sender administrator authority. Existing stored data is not deleted.

The Host owns installation, caller context, credentials and lifecycle; saving configuration preserves enable intent. The language link opens a separate document and does not imply automatic language selection.

## Configuration and connection state

Setup and credential checks work while disabled. The Host saves successful credentials and preserves enable intent; only an enabled runtime opens the messaging connection. Saved credentials are not proof of a live connection. Use the current connection test to check runtime health.
The Bot Token is obtained through QR setup, not pasted into a separate permission form. Advanced voice settings remain hidden; no runtime environment override is read. Outbound media requires Host-authorized references, not arbitrary paths or URLs.
