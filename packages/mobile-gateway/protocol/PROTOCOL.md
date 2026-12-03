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

The home screen lists the household's **lead conversations**: the conversation that leads
each big matter, each with the cat following it. A conversation is a lead conversation when it
carries the **home label**: the owner's thread label named 「首页」 (`HOME_LABEL_NAME`,
`packages/mobile-gateway/src/model/home-label.ts`). It is an ordinary Cat Café thread label, so
the same mark is visible and switchable in three places: the web's thread menu, the cats (a cat
the owner hands a matter to sets it with `cat_cafe_set_thread_metadata`), and this app (long-press
a conversation: 「从首页拿掉」 on home, 「放进首页」 or 「从首页拿掉」 in the full list). Titles are only
names; the gateway never reads tags in titles, so a conversation the owner took off home stays
off whatever its title says.

The gateway finds the label by name the first time and then remembers its id, so renaming the
label later keeps the same conversations on home. When the owner has no such label yet, home is
empty and the first 「放进首页」 creates it.

Opening a lead conversation shows it in the **lead presentation** (decided by the owner on
2026-11-30; the desktop shows lead conversations the same way):

- Each cat reply reads like text messages: its final part is shown as a run of bubbles, one per
  paragraph (`bubbles`), from the same cat in a row grouped together.
- What the cat did on the way (its earlier parts and its tool calls) is folded into one small
  **process card** above the bubbles. The card is **brief** by default and can switch to
  **detail**; the choice is remembered per conversation on the host (`processView`), so the
  phone and the desktop show the same one.
- Choices a cat offers (card `actions`) are pressable. Pressing one never acts by itself: it
  writes a sentence into the conversation's **draft** on the host (the same draft the desktop
  composer shows); the owner edits it if he wants and sends it.
- Cards are rendered, and links go back to the original messages.

A "看原对话" switch shows the same conversation in the plain presentation: earlier parts then
the final text, as one block, no process card. Every other conversation opens in the plain
presentation, reached from links or from "它开出去的". A corner button opens the full list.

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
  `bad_cursor`, `bad_request`, `body_too_large`, `message_not_found`, `draft_changed`. Unknown codes are shown with `message`.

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
| `GET /v1/home` | Where the app opens: the lead conversations, plus the data for the corner list (fixture `home.json`) |
| `GET /v1/conversations/:id` | Open one conversation: header, latest messages, children summary (fixture `conversation.json`) |
| `GET /v1/conversations/:id/messages?before=<messageId>&limit=<n>` | Older messages, newest last → `{"messages": [...], "hasMore": bool}` |
| `POST /v1/conversations/:id/messages` | Send `{"clientId": "<UUID>", "text": "..."}` → `202 {"clientId", "messageId", "draftRevision"}`; resending the same `clientId` does not duplicate. `clientId` is a UUID compared case-insensitively; the gateway normalizes it to lowercase in every response and event. An optional `"draftRevision": <n>` (the host draft revision the composer showed) makes the gateway take the sent text out of that draft once the message is accepted, keeping its attachments and reply target and leaving a draft changed since alone. The 202's `draftRevision` is the host draft revision after this, or `null` when the send carried none or the gateway could not read the draft; the app takes it as its draft revision. |
| `POST /v1/conversations/:id/stop` | `{"executionId", "invocationId"}` (both required) → `200 {}` or `409 {"code": "execution_replaced" \| "execution_not_active"}` |
| `PUT /v1/conversations/:id/home` | `{"onHome": true \| false}`: put the conversation on home or take it off → `200 {"conversationId", "onHome"}`; a `home` event follows. The API replaces a thread's labels as a whole set, so the gateway reads the conversation's current labels, adds or removes only the home label and writes the rest back unchanged |
| `GET /v1/conversations/:id/messages/:messageId/process` | The detail of one reply's process card, fetched when the card is shown in detail → `{"messageId", "steps": [{"tool", "summary", "status": "ok" \| "error" \| "running", "at"}], "more": <n>}`; at most 80 steps, `more` counts the rest |
| `PUT /v1/conversations/:id/process-view` | `{"view": "brief" \| "detail"}` → `200 {"conversationId", "processView"}`. Stored on the host thread (`bubbleCli`: brief = `collapsed`, detail = `expanded`) |
| `PUT /v1/conversations/:id/draft` | `{"text", "expectedRevision"}` → `200 {"text", "revision"}`, or `409 {"code": "draft_changed", "draft": {"text", "revision"}}` when the host draft changed since (another device typed). The host draft also holds attachments and a reply target; the gateway keeps them and only replaces the text. An empty `text` clears the text |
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
  "lastHumanAt": 1795959000000,
  "presentation": "lead"
}
```

- `presentation` is `"lead"` exactly when the conversation carries the home label, `"plain"`
  otherwise; the app picks the presentation from it, and the long-press menu offers
  「从首页拿掉」 for `"lead"` and 「放进首页」 for `"plain"`.
- `cat` is the cat that leads this conversation (most messages in the last 10 days). It is
  `null` when a conversation has no cat at all.
- `status.kind` is one of `idle`, `thinking`, `working`, `replying`, `replied`, `error`.
  `status.text` is the one human line the gateway composed (the app never composes it).
  When `kind` is `thinking`, `working` or `replying`, `status.executionId` and
  `status.invocationId` are present so the app can stop exactly that run.
- `running` counts conversations opened from this one that are running now (threads, not cats).

`ConversationDetail` (`GET /v1/conversations/:id`) also carries:

- `processView`: `"brief"` or `"detail"`, the remembered choice. A lead conversation that never
  chose one is `"brief"` (the host's `global`/unset value does not follow the global setting here).
- `draft`: `{"text", "revision"}`, the host's draft for this conversation (`revision` 0 and empty
  text when there is none). The app shows it in the composer and keeps it in sync: typing is
  saved to the host (debounced), and sending a message clears it. The app keeps no long-lived
  draft of its own; it only holds an edit locally until the host has saved it (for example while
  offline), then drops the local copy.

`Message`:

```json
{
  "id": "msg_demo_0203",
  "clientId": null,
  "conversationId": "thread_demo_main",
  "author": { "kind": "cat", "catId": "opus55", "name": "宪宪", "model": "Opus 5.5" },
  "text": "目标是单卡 18 ms 以内，现在 18.8 ms，还差一点。",
  "at": 1795959900000,
  "quote": null,
  "blocks": [],
  "earlier": [],
  "bubbles": ["目标是单卡 18 ms 以内，现在 18.8 ms，还差一点。"],
  "process": null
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
- `earlier` (cat replies only, may be empty) lists the reply's earlier parts as
  `[{"text": "..."}]`, split exactly as the web's "收进执行记录" setting splits a reply
  (segments the cat marked stay as they are; old replies and replies that did not finish
  successfully keep their full text in `text` with an empty `earlier`). `text` is the final
  part. The lead presentation folds `earlier`; the plain presentation shows `earlier` then `text`.
- `bubbles` (cat replies only) is `text` split into paragraphs for the lead presentation: split at
  blank lines, but a fenced code block, a list, a table or a quote stays one bubble with the text
  around it kept apart. Joining `bubbles` with blank lines gives `text` back. Empty for other
  authors.
- `process` (cat replies only) is `null` when the reply had no earlier parts and no tool calls.
  Otherwise `{"toolCalls": <n>, "durationMs": <n> | null, "brief": ["..."]}`:
  `brief` has one line per earlier part, which is what the cat itself wrote between tool calls,
  shortened to its first line; when the reply has tool calls but no earlier parts, `brief` is
  one mechanical line counting the tools by kind (for example 「运行命令 ×5 · 读文件 ×3」).
  The detail is fetched separately (`.../process`) so opening a conversation stays fast.
- `blocks` carries cards the cat attached. Version 1 passes one kind through:
  `{"kind": "card", "title", "body" (Markdown), "tone"?, "fields"?: [{"label", "value"}],
  "links"?: [{"label", "conversationId"?, "messageId"?, "groupId"?}], "actions"?: [{"label"}]}`.
  In the lead presentation `actions` are pressable and write 「<card title>：选「<label>」」
  into the draft (see above); in the plain presentation they are shown but not pressable. Any other block kind arrives as `{"kind": "unsupported", "title"}` and is shown as a
  one-line placeholder.

## Home

`GET /v1/home`:

- `lines`: the active lead conversations, owner-last-message first (pinned first among
  equals), each a `Conversation` with `"presentation": "lead"`. Active means the owner spoke
  in it within the last 7 days or something under it is running now.
- `olderLines`: the other lead conversations, same shape and order. The app folds them into
  one row 「更早的 N 条 ›」 at the bottom of home. Both lists come from the same shared
  function in the gateway; the app does not re-sort or re-filter.
- `composeTarget`: where the bottom composer on home sends: the lead conversation the owner
  spoke in last, or `null` when there is none.
- For the corner list (secondary): `needsYou`, `talking` and `working` as before (the
  shared quiet-view function).
  - `needsYou`: @you, waiting for your decision (`decision`, with `choices` only when the
    cat gave structured options), errors (`error`). Each item points at a conversation and a message.
  - `talking`: up to 5 slots, newest owner message first, `{"kind": "conversation", ...}` or a
    group `{"kind": "group", "id", "name", "conversationCount", "latest", "running", "needsYou", "unread", "lastHumanAt", "pinned"}`.
  - `working`: running conversations opened from a `talking` conversation or belonging to a
    `talking` group (`parentId` is then `group:<id>`).

## Events (`GET /v1/events`)

Standard SSE. Every event has an increasing `id:` (it starts at the gateway start time in
microseconds, so ids keep increasing across gateway restarts and an old `Last-Event-ID`
gets `reset`). Reconnecting with `Last-Event-ID` resumes after it. A `: ping` comment line
is sent every 15 seconds.

| `event:` | `data:` | When |
|---|---|---|
| `status` | `{"conversationId", "status"}` | The lead cat of a conversation changed what it is doing; at most once a second per conversation |
| `delta` | `{"conversationId", "streamId", "catId", "text", "mode": "append" \| "replace"}` | Words of a reply as they arrive; only for the focused conversation |
| `message` | `{"conversationId", "message", "replacesStreamId"}` | A message became final: for the focused conversation and the lead conversations; the owner's own sends always echo |
| `home` | the same body as `GET /v1/home` | Anything in `GET /v1/home` changed |
| `reset` | `{}` | The gateway lost track (for example the API restarted); refetch home and the open conversation |
