# Cat Café mobile protocol v1

The phone and watch apps talk only to the mobile gateway on the owner's Mac.
The gateway talks to the local Cat Café API (127.0.0.1:3002) on their behalf.
This file is the contract between the two sides; the JSON files in `fixtures/`
are exact examples that both the gateway tests and the Swift tests decode.
All fixture data is made up (ids start with `thread_demo_` / `msg_demo_`):
this repository is public, so never put real thread ids, messages or names here.

Design sources (cat-cafe repo, private): the F124 phone brief and architecture note
under `docs/evidence/2026-11-29-f124-phone-north-star/`, and the front-desk record
`docs/discussions/2026-11-20-front-desk-personal-agent/README.md`.

## What the app shows

The app opens straight into the conversation with the **front desk** (the household's
concierge conversation, called 猫猫球 by default, staffed by whichever cat the owner put
on duty in Settings). The front desk tells the owner what needs them and how things are
going, in short messages and cards that link back to the original conversations. The
owner can always tap a link to open that conversation, or open the full list from a
corner button. Nothing else is on the home screen.

## Transport

- HTTPS on a LAN port with a self-signed certificate. The app pins the certificate
  by its SHA-256 fingerprint, which it gets from the pairing QR code. Regenerating the
  certificate means pairing again.
- Every request except `POST /v1/pair` carries `Authorization: Bearer <deviceKey>`.
- JSON bodies, UTF-8. Times are Unix epoch milliseconds.
- Errors: non-2xx with `{"code": "<machine_code>", "message": "<human text>"}`.
  `401 device_unknown` means the key was revoked; the app goes back to pairing.
  `503 warming_up` means the gateway is still reading history after start; retry.
  Other codes the app may see: `code_invalid`, `too_many_attempts`, `upstream_unavailable`,
  `upstream_error`, `queue_full`, `client_id_conflict`, `conversation_not_found`,
  `conversation_deleting`, `stop_unavailable`, `group_not_found`, `avatar_not_found`,
  `bad_cursor`, `bad_request`, `body_too_large`. Unknown codes are shown with `message`.

## Pairing

QR payload (a URL string):

```
catcafe://pair?v=1&h=<mac-name>.local&ip=<lan-ip>&p=<port>&fp=<sha256-hex>&c=<one-time-code>
```

The code expires after 5 minutes and works once.

`POST /v1/pair` `{"code": "...", "deviceName": "iPhone", "platform": "ios" | "watchos"}`
→ `200` `{"deviceId": "...", "deviceKey": "...", "ownerName": "..."}` (fixture `pair.response.json`)

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /v1/home` | Where the app opens: the front desk, plus the data for the corner list (fixture `home.json`) |
| `GET /v1/conversations/:id` | Open one conversation: header, latest messages, children summary (fixture `conversation.json`) |
| `GET /v1/conversations/:id/messages?before=<messageId>&limit=<n>` | Older messages, newest last → `{"messages": [...], "hasMore": bool}` |
| `POST /v1/conversations/:id/messages` | Send `{"clientId": "<UUID>", "text": "..."}` → `202 {"clientId", "messageId"}`; resending the same `clientId` does not duplicate |
| `POST /v1/conversations/:id/stop` | `{"executionId", "invocationId"}` (both required) → `200 {}` or `409 {"code": "execution_replaced" \| "execution_not_active"}` |
| `GET /v1/conversations/:id/children` | Everything opened from this conversation, running first → `{"conversationId", "total", "running", "conversations": [...]}` |
| `GET /v1/groups/:id` | One of the owner's groups and its conversations, owner-last-message first (fixture `group.json`) |
| `GET /v1/conversations?scope=all&cursor=` | The full list, 50 per page → `{"conversations": [...], "nextCursor": "..." \| null}` (groups are not in this list) |
| `POST /v1/focus` | `{"conversationId": "..." \| null}`: which conversation is open, so `delta` events are sent for it |
| `GET /v1/avatars/:catId` | The cat's avatar image |
| `GET /v1/events` | Server-Sent Events, see below. Reconnect with `Last-Event-ID` |

## Objects

`Conversation`:

```json
{
  "id": "thread_demo_main",
  "title": "「总」家里的大事",
  "pinned": false,
  "cat": { "id": "opus55", "name": "宪宪", "model": "Opus 5.5", "avatarUrl": "/v1/avatars/opus55" },
  "status": { "kind": "replied", "text": "刚回", "at": 1795959060000 },
  "running": 6,
  "needsYou": 0,
  "unread": 0,
  "lastHumanAt": 1795959000000
}
```

- `cat` is the cat that leads this conversation (most messages in the last 10 days). It is
  `null` when a conversation has no cat at all.
- `status.kind` is one of `idle`, `thinking`, `working`, `replying`, `replied`, `error`.
  `status.text` is the one human line the gateway composed (the app never composes it).
  When `kind` is `thinking`, `working` or `replying`, `status.executionId` and
  `status.invocationId` are present so the app can stop exactly that run.
- `running` counts conversations opened from this one that are running now (threads, not cats).

`Message`:

```json
{
  "id": "msg_demo_0203",
  "clientId": null,
  "conversationId": "thread_demo_front_desk",
  "author": { "kind": "cat", "catId": "codex61-sol", "name": "小太阳", "model": "GPT-6.1 Sol" },
  "text": "目标是单卡 18 ms 以内，现在 18.8 ms，还差一点。",
  "at": 1795959900000,
  "quote": null,
  "blocks": []
}
```

- `author.kind` is `user` (the owner), `cat` (with `catId`, `name`, optional `model`, always
  the cat that wrote this message, not the conversation's lead cat), or `other` (a notice
  the gateway chose to keep). The gateway drops watcher, hold-ball and schedule notices.
  A cat author's avatar is always `GET /v1/avatars/<catId>` (authors carry no `avatarUrl`).
- `text` is Markdown. Links of the form `/thread/<conversationId>?message=<messageId>`,
  `/thread/<conversationId>` and `/group/<groupId>` are in-app links: the app opens that
  conversation (scrolled to and highlighting that message) or that group. Other links open
  in the browser.
- `quote` is `{"text": "...", "sourceMessageId": "..."}` when the owner annotated a sentence.
- `blocks` carries cards the cat attached. Version 1 passes one kind through:
  `{"kind": "card", "title", "body" (Markdown), "tone"?, "fields"?: [{"label", "value"}],
  "links"?: [{"label", "conversationId"?, "messageId"?, "groupId"?}], "actions"?: [{"label"}]}`.
  `actions` are shown but not pressable from the phone in version 1 (the app says where to
  act). Any other block kind arrives as `{"kind": "unsupported", "title"}` and is shown as a
  one-line placeholder.

## Home

`GET /v1/home`:

- `frontDesk`: `{"conversationId", "displayName", "dutyCat"}`. The app opens this conversation.
  `dutyCat` is the cat on duty (it can change; the app shows the face of whoever wrote
  each message, so a change of duty is visible).
- `composeTarget`: where the bottom composer sends by default (normally the front desk).
- For the corner list (secondary, not the home screen):
  - `needsYou`: @you, waiting for your decision (`decision`, with `choices` only when the
    cat gave structured options), errors (`error`). Each item points at a conversation and a message.
  - `talking`: up to 5 slots, newest owner message first. A slot is
    `{"kind": "conversation", ...Conversation}` or one of the owner's groups:
    `{"kind": "group", "id", "name", "conversationCount", "latest": Conversation, "running", "needsYou", "unread", "lastHumanAt", "pinned"}`.
    A conversation that belongs to a group is represented by its group's slot; a group is
    pinned if any member is pinned; without a name it takes its first member's title.
    A slot leaves when the owner has not spoken in it for 7 days and nothing under it is
    running; pinned ones never leave. The selection is one shared function in the gateway.
  - `working`: running conversations opened from a `talking` conversation (all the way
    down) or belonging to a `talking` group (`parentId` is then `group:<id>`).

## Events (`GET /v1/events`)

Standard SSE. Every event has an increasing `id:` (it starts at the gateway start time in
microseconds, so ids keep increasing across gateway restarts and an old `Last-Event-ID`
gets `reset`). Reconnecting with `Last-Event-ID` resumes after it. A `: ping` comment line
is sent every 15 seconds.

| `event:` | `data:` | When |
|---|---|---|
| `status` | `{"conversationId", "status"}` | The lead cat of a conversation changed what it is doing; at most once a second per conversation |
| `delta` | `{"conversationId", "streamId", "catId", "text", "mode": "append" \| "replace"}` | Words of a reply as they arrive; only for the focused conversation |
| `message` | `{"conversationId", "message", "replacesStreamId"}` | A message became final: always for the focused conversation and the front desk, the owner's own sends always echo |
| `home` | the same body as `GET /v1/home` | Anything in `GET /v1/home` changed |
| `reset` | `{}` | The gateway lost track (for example the API restarted); refetch home and the open conversation |
