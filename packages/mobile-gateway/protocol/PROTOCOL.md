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

Home lists the owner's **stars**: the conversations he goes back to, in the order the host ranks
them, each under a short name and one line on where it stands. The host computes this once for the
desktop and the phone (`GET /api/home/constellation`, cat-cafe F124 data contract v1): a score from
the days he spoke there (a fast and a slow decay), a regular rhythm that is due, how many
conversations under it moved lately, and whether a cat is waiting for him. The host also decides which
conversations are on home (every pinned one plus the twelve best unpinned ones) and their order there
(what wants the owner first: words from others he has not read, or a cat waiting; then what a cat is
running; then what he has seen; within each, by when someone else last spoke there, so a conversation he
has read and answered sinks). The gateway passes that through and adds what it knows live (who is
running, what the lead cat is doing); a host older than that order is listed by activity instead (a cat
running first, then the most recently active). The app does not re-sort or re-filter, except that it
keeps the order still while the owner's finger is on the list and slides to the new one after he lets
go. The sky places stars by score. When the phone shows the owner a conversation's end (the app in front),
his read position on the host moves to the latest (in the host's order) of the messages it showed him, so
every device knows he has seen them; nothing delivered after what it showed is read.

- The first `HOME_ROWS` (12) stars are the home list; the rest fold under one "更多" row. A
  conversation carrying the owner's label 「首页」 (`HOME_LABEL_NAME`) is **pinned to home**: it
  never folds, whatever its score. Pinning is the long-press card's "⋯ → 固定到首页"; the web's
  thread menu and the cats (`cat_cafe_set_thread_metadata`) switch the same label.
- Above the list, one merged card says how many cats are waiting for the owner, with what each
  @-mention asks of him (`ask`, else its first line) or each approval's title. Every waiting item can be put off for three days
  (**Not now**, 「先不看」); the host keeps that and the desktop hides it too.
- An item left waiting for seven days wakes no cat; the host moves it to `stale`, and the card
  ends with one row, 「N 件放了一周以上 ›」, that opens the list of them. Each can be dismissed
  (「忽略」, with a reason or without; the host closes it like the inbox's ignore and wakes no
  cat) or asked about (「问问」: its conversation opens with the cat's handle on the composer's first
  line and an excerpt of its words quoted under it, saved as the host draft; the cat wakes only when
  the owner sends). The handle is only text: whom the reply goes to is read from the text by the
  host, as for any message (see "Whom a message goes to"). 「全部忽略」 dismisses the whole list.
- An @-mention that asks nothing of him (the host's status cat read it: a report, a sample, "无需操作")
  is not on the card, the peek cards or a star's ring: it is `quiet`, and the card ends with one more
  row, 「猫说不用你做的 · N ›」, that opens their list with each one's words and the reason. When the
  status cat got one wrong he moves it in one tap: 「不用我做」 on a waiting @-mention's peek card,
  「要我做」 on a quiet one; the host keeps his word over any later reading and wakes no cat. A quiet
  one can also be dismissed (「忽略」).
- Long-pressing a row peeks: the cat's @-mention in its own words when it is waiting for him,
  else the status line. A waiting card also says how long ago the @ was, how much the conversation
  moved since (`after`) and its line now, so the owner can tell a stale request from a live one. Its
  three actions: swipe left = Not now (three days), 「忽略」 (Ignore: closed for good, a reason
  optional, wakes no cat), swipe right or tap = open. A card with nothing waiting closes or opens.
- Pulling down at the top of the list opens the **sky**: the same stars drawn as a constellation
  (size and distance from the centre by rank, an amber ring when a cat is waiting, small moons for
  the conversations opened from it). Pushing up closes it.

Both labels are read by their current name on every labels read, the same rule as the host: every
label whose name is 「首页」 counts (the owner can have two with the same name), and a conversation is
pinned when it carries any of them. Pinning a conversation that carries none adds the first one (the
first pin creates 「首页」 when there is none); unpinning removes all of them and leaves its other
labels. Renaming a label to something else takes its meaning away. 「指挥」 works the same way and is
never created by the gateway.

A conversation carrying the owner's label 「指挥」 (`LEAD_LABEL_NAME`) is a **lead conversation**.
Exact names, as the owner's labels are named: the home label is `首页`; the lead label is `「指挥」`,
its corner brackets part of the name (`指挥` without them is another label).
Opening it shows the **lead presentation** (decided by the owner on 2026-11-30; the desktop shows
lead conversations the same way). The gateway never creates this label and never reads tags in
titles:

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
presentation, reached from links or from "子对话". A corner button opens the full list.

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
  `bad_cursor`, `bad_request`, `body_too_large`, `message_not_found`, `draft_changed`, `phone_only`, `bad_images`, `bad_files`, `bad_quote`,
  `bad_media_path`, `media_not_found`, `not_an_image`, `media_too_large`. Unknown codes are shown with `message`.

## Pairing

QR payload (a URL string):

```
catcafe://pair?v=1&h=<mac-name>.local&ip=<lan-ip>&p=<port>&fp=<sha256-hex>&c=<one-time-code>
catcafe://pair?v=1&pub=<public-hostname>&p=<port>&fp=<sha256-hex>&c=<one-time-code>
```

The code expires after 5 minutes and works once.

The second form is used when the settings name a public address (a Cloudflare tunnel hostname routed to the
gateway). The gateway then listens on `127.0.0.1` only, and the app talks to `https://<public-hostname>` (port 443)
and nothing else, checking the certificate with the system trust store, since the tunnel presents Cloudflare's
publicly issued one; `p` and `fp` stay in the link but are not used for it. In the first form the app tries the IP,
then the `.local` name, and accepts only the certificate whose SHA-256 is `fp`. A link carries `pub` or at least one
of `h` and `ip`; `pub` is a lowercase DNS name.

`POST /v1/pair` `{"code": "...", "deviceName": "iPhone", "platform": "ios" | "watchos"}`
→ `200` `{"deviceId": "...", "deviceKey": "...", "ownerName": "..."}` (fixture `pair.response.json`)

A watch cannot scan the code. The paired phone asks for a key of the watch's own:
`POST /v1/devices/watch` `{"deviceName": "Apple Watch"}` with the phone's key → `200 {"deviceId", "deviceKey"}`;
`403 phone_only` with any other device's key. The phone hands the watch what it paired with (Mac name, LAN IP,
port, certificate fingerprint, public hostname) and this key over WatchConnectivity, once; from then on the watch talks to the
gateway itself, without the phone. One watch per phone: asking again replaces the key handed out before, which
stops working at once. Revoking the phone on the settings page revokes the watch it paired too (a lost phone
takes the key it handed out with it); revoking the watch leaves the phone.

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /v1/home` | Where the app opens: the stars, the waiting items, the tagged 「总」 conversation (`generalConversationId`, `generalConversation`), plus the data for the corner list (fixture `home.json`) |
| `GET /v1/cats` | Routable cats for the `@` mention picker, in the desktop's catalog order (`catOrder` first, then host catalog order) → `{"cats": [...]}` |
| `POST /v1/conversations` | Create a new empty conversation (`{"clientId"?: "<UUID>", "title"?: "...", "preferredCats"?: ["<cat id>"]}`; `clientId` maps to host `idempotencyKey`; when `preferredCats` is omitted or empty, host default routing decides — matching desktop) → `201 {"conversation": ...}` |
| `POST /v1/conversations/routing-preview` | `{"text": "...", "preferredCats"?: ["<cat id>"]}` (same response shape as `POST /v1/conversations/:id/routing-preview`): read-only routing preview for a prospective new conversation (`POST /api/routing/preview` with `scope: "new-thread"`). When `preferredCats` is omitted or empty, host default routing decides — matching desktop |
| `PUT /v1/conversations/:id/general` | Tag this conversation with `「总」` (creating the label if missing) and remove `「总」` from every other conversation → `200 {"conversationId", "run", "version"}`; a `home` event follows. Every previous `「总」` tag is removed first; if any clear or add fails, partial mutations are rolled back and the endpoint returns `502`/`503` (never `200` with dual tags) |
| `GET /v1/conversations/:id` | Open one conversation: header, latest messages, children summary (fixture `conversation.json`). Reads nothing: what the owner has seen is what the phone reports (`…/read`) |
| `POST /v1/conversations/:id/read` | `{"seen": ["<message id>", …]}` (1 to 50 ids, each ≤ 100 characters) → `202 {}`: the phone had these delivered messages open while the owner was viewing this conversation in the foreground (this conversation on top with no sheet or dialog over it, the app active — even if he is scrolled up through older history). A visit lasts while all of these hold; in it the app reports the visible delivered messages, the latest delivered message, and any message arriving while viewing, each at least once per visit and again in the next visit. The gateway sends each id to the host as it is (`PATCH /api/threads/:id/read {upToMessageId}`): the host checks it, places it in its own visibility order and never moves back, so his position ends at the latest of them. As on the desktop the position is a watermark that clears unread only (it never dismisses an unanswered `@`): what comes before it in the host's order counts as read, nothing after the latest reported message does. The host's `caughtUp: true` confirms only that his read position has reached that `upToMessageId` (not the whole conversation); the gateway deducts only locally counted unread arrivals at or before that confirmed message (clearing pre-existing unread only when no newer cat message is known), so newer unread messages arriving after it are preserved. The gateway neither orders messages nor picks a newer one before asking the host. One request per conversation at a time; an id asked for while on its way is sent once more after; an id the host has taken is not sent again. A host that is busy or unreachable is asked again with the same id after 2, 5 and 10 s, then when the phone says it again; one it could not take yet (shown while still queued, not delivered) is asked again after 5, 15, 45, 120 and 300 s, as nothing the phone sees changes on delivery: one such chain per message, which the phone saying it again (asked at once) does not restart or double, and which ends when the host takes it or refuses it. Then home is read again, so `unread` and the order follow. A conversation in the background or covered by a sheet or dialog is never read. 400 for a missing or bad `seen` |
| `GET /v1/conversations/:id/messages?before=<messageId>&limit=<n>` | Older messages, newest last → `{"messages": [...], "hasMore": bool}` |
| `POST /v1/conversations/:id/messages` | Send `{"clientId": "<UUID>", "text": "..."}` → `202 {"clientId", "messageId", "status", "draftRevision"}`; resending the same `clientId` does not duplicate. `clientId` is a UUID compared case-insensitively; the gateway normalizes it to lowercase in every response and event. An optional `"draftRevision": <n>` (the host draft revision the composer showed) makes the gateway take the sent text out of that draft once the message is accepted, keeping its attachments and reply target and leaving a draft changed since alone. The 202's `draftRevision` is the host draft revision after this, or `null` when the send carried none or the gateway could not read the draft; the app takes it as its draft revision. The host decides whom it goes to from the text (see "Whom a message goes to"). An optional `"expectTo": ["<cat id>"]` (1 to 50 distinct ids, the host's limit) names the cats the composer showed: the gateway asks the host's routing for this text now and, when it is exactly those cats, sends the message pinned to them (the host's confirmed targets, so nothing that changes after this check moves it); when it is not, nothing is sent and the answer is `409 {"code": "recipients_changed", "message", "targets": [{"catId", "name"}]}`. Unavailable cats the host merely mentions (one @-ed earlier, while it routes a plain message elsewhere) do not stop a send; only a text the host would refuse does. When the host refuses to route a send (an @-ed cat it cannot reach now), the answer is `409 {"code": "target_unavailable", "message"}` and nothing is sent. **Retries.** `"retry": true` says the app sent this `clientId` before and does not know what came of it (the answer was lost, the gateway restarted, the app was closed mid-send): that send may have reached the host, may still be on its way into it, or may never have arrived. A retry finishes that send and is never checked anew, and is answered by what the host says now, even when this gateway answered the first attempt (only a send still on its way is shared with a request carrying the same `clientId`): the gateway asks the host's acceptance receipt (`GET /api/threads/:id/message-attempts/:clientId`), and a message the host received answers `202` with its id and the receipt's `status`, nothing sent again; when the host does not know it, the request goes again as it was (the same text, pinned to the same `expectTo`), and the host's idempotent admission keeps it one message whether the first is still on its way or never came; its `202` may replay a message canceled or removed in the meantime, so the gateway reads the receipt again and answers by that. When the host refuses that request and still has no receipt, the outcome stays open: `409 {"code": "send_unsettled", "message"}`, never `target_unavailable`; when the receipt cannot be read, `502`. So `recipients_changed` and `target_unavailable` mean "not sent" for certain, and only a first send gets them. `status` is `accepted` (on its way to the cats: received now, or queued earlier), `delivered`, `canceled` (the queue withdrew it before any cat got it; the host's history does not show it) or `removed` (deleted or withdrawn since). Only `accepted` and `delivered` are echoed, at the time the host received them; the app puts the words of a `canceled` one back into the composer, and drops a `removed` one. On `recipients_changed` or `target_unavailable` the app puts the words back into the composer and says so, and reroutes nothing on the owner's behalf; sent again, they are a new message (a new `clientId`). On anything else the message stays in the conversation as "not confirmed as sent" (「没确认送到 · 重试」), and 重试 sends it again with the same `clientId` and `retry`. **Pictures.** An optional `"images": [{"type": "image/jpeg" \| "image/png", "data": "<base64>"}]` sends pictures with the message: 1 to 4 of them, each the bytes of a JPEG or PNG file of that type, 1 byte to 10 MB (the host's limit per file), in standard base64 with its padding. With `images`, `text` may be empty or left out. `"images": null` is the same as leaving it out; anything else that is not as above (an empty list, more than 4, another type, bytes that are not a file of the type named, too large, not base64) is `400 {"code": "bad_images", "message"}` and nothing is sent. The host takes no message without words, so pictures without words go to the host with the words 「[图片]」 (the routing check uses them too): the desktop and the cats see them, while the phone gets such an owner message with `text` `""` and its pictures only. The gateway hands a send with pictures to the host as the desktop composer does: `multipart/form-data` `POST /api/messages` with the text fields `content`, `threadId`, `idempotencyKey` (the `clientId`) and one `confirmedTargetCats` field per cat when `expectTo` is given, then each picture as a file part named `images` (`photo-1.jpg`, `photo-2.png`, …). Everything above holds for it unchanged: `expectTo`, `draftRevision`, the answers, and retries (a retry carries the same `images` as the attempt it finishes; when it goes again, those pictures go again). This request may be up to 60 MB; every other request is limited to 512 KB (`413 body_too_large`). A send with pictures is not echoed (an echo could not carry them): the gateway reads the host's message (same `id` and `clientId`, the pictures as an `images` block) and publishes it once when the host has it in the conversation, which may be later when it waits in a cat's queue; the app keeps its pending bubble, shown as sent, until then. When the gateway read the host's message before it had the host's answer, it was published then and nothing more comes. **Files.** An optional `"files": [{"name": "...", "type"?: "...", "data": "<base64>"}]` attaches generic files alongside optional `images` (combined `images + files` at most 5, each file 1 byte to 10 MB; invalid items answer `400 bad_files`). When only files are sent with empty `text`, the gateway forwards 「[文件]」 to the host and maps it back to `text: ""` with a `files` block for the phone. **Quote.** An optional `"quote": {"messageId": "...", "text": "...", "senderCatId"?: "..."}` (non-empty `text`, up to 20 000 characters; invalid answers `400 bad_quote`) is translated into a host `v: 1, kind: "quote"` `contextAttachments` item with UTF-16 `selectionStart`/`selectionEnd` when `text` uniquely matches the source message's raw body. With `quote`, `text` may be empty. **Reply & Explicit Target Cats.** An optional `"replyTo": "<message id>"` (1 to 100 non-blank characters, no control characters; invalid answers `400 bad_request`) binds the sent message to that source message on the host (`replyTo`, used by To-do inline replies). An optional `"mentions": ["<cat id>"]` (1 to 50 distinct cat ids, mutually exclusive with `expectTo`; invalid answers `400 bad_request`) forwards explicit target cats (`mentions`) to `POST /api/messages` without running the ordinary-thread `expectTo` recipient check (used when a plain To-do inline reply addresses the asking cat even if another cat was last mentioned in the thread); the host still validates availability and answers `409 target_unavailable` when an explicit target cannot be reached, and retries (`retry: true`) carry the same `replyTo` and `mentions`. |
| `POST /v1/conversations/:id/routing-preview` | `{"text": "..."}` (at most 50 000 characters) → `200 {"targets": [{"catId", "name"}], "reason", "unavailable": [{"catId", "name"}], "requiresConfirmation"}`: whom the host would send this text to now, read-only (the host's `POST /api/routing/preview`, the desktop composer's own). `reason` is the host's: `current_message_mentions`, `previous_user_mentions`, `recent_replier`, `preferred_cat`, `default_cat`, `preferred_parallel`, `concierge_preferred`, `available_participant`, or `thread_policy` (then `baseKind` may say which); the app treats an unknown one as a plain "发给". `unavailable` lists @-ed cats it cannot run; `requiresConfirmation` means the host would refuse the send as it stands. |
| `POST /v1/conversations/:id/stop` | `{"executionId", "invocationId"}` (both required) → `200 {}` or `409 {"code": "execution_replaced" \| "execution_not_active"}` |
| `PUT /v1/conversations/:id/home` | `{"onHome": true \| false}`: pin the conversation to home or unpin it (add or remove the 「首页」 label) → `200 {"conversationId", "onHome", "run", "version"}`; every home built after this write in that run has a higher `version`; a `home` event follows once the host ranked it again. The gateway asks the host to do it by the label's name in one step (`PATCH /api/threads/:id` with `labelByName`, the host's per-owner label lock): pinning adds the first 「首页」 only when none is there (creating it when the owner has none), unpinning takes off every 「首页」; other labels, including ones added meanwhile from another device, stay. Needs a host with that write (cat-cafe #7880) |
| `POST /v1/stale/dismiss` | `{"ids": ["<stale, waiting or quiet id>", ...], "reason": "..."}` (1 to 200 ids from `home.stale`, `home.waiting` or `home.quiet`, each at most 600 characters, repeats count once; `reason` optional, at most 500 characters, left out when empty): 「忽略」 (Ignore) → `200 {"dismissed", "run", "version"}` (every home built after this write orders above them); then a `home` event follows without them. `dismissed` lists what left the list: the host closes the conversation's open @ through the inbox's ignore and closes older @-mentions in the same conversation with it, so it can hold more ids than were sent; ids not on the list are ignored. The gateway forwards them to the host (`POST /api/home/stale/dismiss {ids, reason?}`) in one call; no cat is woken and nothing is posted anywhere. An approval card dismissed here only leaves the list; the card itself still waits. The app sends longer lists (「全部忽略」) in requests of at most 200, one after another, as for Not now |
| `POST /v1/ask/verdict` | `{"id": "<waiting, stale or quiet id>", "needsOwner": true \| false}` (an @-mention's id, at most 600 characters): his correction of the status cat's reading, 「不用我做」 (`false`) or 「要我做」 (`true`) → `200 {"id", "needsOwner", "run", "version"}`; then a `home` event follows with it moved: to `quiet` when not needed, to `waiting` when needed (to `stale` once it has waited seven days), its `judgement.by` now `owner`. The gateway forwards it to the host (`POST /api/home/ask/verdict {id, needsOwner}` → `{id, needsOwner, at}`, `at` the host's write time: of his corrections of one @, the one written later has the larger `at`, also within one millisecond); the host keeps it over any later reading and wakes no cat. Other devices or the desktop can correct the same @ at the same time, and requests can reach the host and answers come back in any order: the gateway moves the @ in its copy only when no write of his at or after that `at` is already there, so the homes that follow show the host's last write. A host older than `at` still wrote it, but nothing orders its answer against what the copy shows: the gateway moves the @ as answered. One device's corrections of an @ go one at a time, so they land in order; on such a host, another device's or the desktop's correction of the same @ in between can leave the copy on the earlier one until a read of the host succeeds. The seven days to `stale` are counted to the current time, not to `at`. 404 `ask_not_listed` for an approval or an id the host does not list; 400 for a missing id or a `needsOwner` that is not a boolean |
| `POST /v1/waiting/snooze` | `{"ids": ["<waiting id>", ...]}` (1 to 200 ids from `home.waiting`, the host's per-call limit; each at most 600 characters; repeats count once): Not now for three days → `200 {"snoozedUntil", "run", "version"}` (every home built after this write in that run has a higher `version`); then a `home` event follows without them. The gateway forwards them to the host (`POST /api/home/waiting/snooze`) in one call. The app puts off longer lists (「全部先不看」) in requests of at most 200, one after another: when one fails, the ones before it stay put off and the rest come back |
| `GET /v1/conversations/:id/messages/:messageId/process` | The detail of one reply's process card, fetched when the card is shown in detail → `{"messageId", "steps": [{"tool", "summary", "status": "ok" \| "error" \| "running", "at"}], "more": <n>}`; at most 80 steps, `more` counts the rest |
| `PUT /v1/conversations/:id/process-view` | `{"view": "brief" \| "detail"}` → `200 {"conversationId", "processView"}`. Stored on the host thread (`bubbleCli`: brief = `collapsed`, detail = `expanded`) |
| `PUT /v1/conversations/:id/draft` | `{"text", "expectedRevision"}` → `200 {"text", "revision"}`, or `409 {"code": "draft_changed", "draft": {"text", "revision"}}` when the host draft changed since (another device typed). The host draft also holds attachments and a reply target; the gateway keeps them and only replaces the text. An empty `text` clears the text |
| `GET /v1/conversations/:id/children` | Everything opened from this conversation, running first → `{"conversationId", "total", "running", "conversations": [...]}` |
| `GET /v1/groups/:id` | One of the owner's groups and its conversations, owner-last-message first (fixture `group.json`) |
| `GET /v1/conversations?scope=all&cursor=&q=` | The full list, 50 per page → `{"conversations": [...], "nextCursor": "..." \| null}` (groups are not in this list). Optional `q` filters across all conversations (title, home short name, and leading cat name, case-insensitive) before paging |
| `POST /v1/focus` | `{"conversationId": "..." \| null}`: which conversation is open in the foreground, so `delta` events are sent for it, background arrivals count unread, and a paired iPhone's foreground focus suppresses duplicate watch reply haptics (`phoneFocused`). The iPhone sends `null` when entering the background and restores its open conversation on returning to the foreground. Closing a device's last open `/v1/events` stream also releases its focus on the gateway (overlapping reconnect streams keep it until every stream for that device closes), and clients resend focus when a new event stream opens |
| `GET /v1/avatars/:catId` | The cat's avatar image, at most 256 px on its longer side (PNG) |
| `GET /v1/media?u=<host path>` | A picture of a message (an `images` block's `src`, used as given), with any paired key, phone's or watch's. `u` is a host path the gateway serves, exactly one of: `/uploads/<name>` with `<name>` of the characters `A-Z a-z 0-9 . _ -` and not `.` or `..`; `/api/workspace/file/raw?<query>` with a non-empty query (no control characters, no `#`); `/api/content-publications/work%3A<64 lowercase hex>/media/<n>` (`n` a positive integer). Anything else is `400 bad_media_path`. The gateway fetches it from the host with the owner session. The host's `200` with an `image/*` type → `200` with that `content-type`, `content-length`, `cache-control` and the bytes. `cache-control` says whether and how long the app may keep the picture, never looser than the host's: the host's `no-store` (work media: a work can be withdrawn) → `private, no-store`; an upload, which never changes → `private, max-age=86400`, the app may keep it that long and no longer; anything else (a workspace file, which can be written over) → `private, no-cache`. A picture not kept is asked for again when shown later; host `404`, `403` (a work withdrawn) or `410` → `404 media_not_found`, and the app stops showing it; a `200` that is not an image (a video work, say) → `415 not_an_image`, its bytes not read; more than 25 MB → `502 media_too_large`; any other answer → `502 upstream_error`; no answer → `503 upstream_unavailable` |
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
  "presentation": "lead",
  "homePinned": true,
  "isGeneral": false
}
```

- `presentation` is `"lead"` exactly when the conversation carries the 「指挥」 label, `"plain"`
  otherwise; the app picks the presentation from it.
- `needsYou` counts the waiting items (`home.waiting`) in this conversation.
- `homePinned` is true when the conversation carries the 「首页」 label (pinned to home). Every list
  carries it, so the full list's long-press menu can offer 「置顶」 or 「取消置顶」.
- `isGeneral` is true when the conversation carries the 「总」 label (defaults to `false` when omitted).
- `cat` is the cat that leads this conversation (most messages in the last 10 days, of those the gateway
  has read: from its start, each conversation's latest 30, then every new one). It is `null` when a
  conversation has no cat at all.
- `status.kind` is one of `idle`, `thinking`, `working`, `replying`, `replied`, `error`.
  `status.text` is the one human line the gateway composed (in Chinese). When that line is one of the
  gateway's own phrases, `status.key` names it (`idle`, `thinking`, `working`, `replying`, `replied`,
  `error`, or `tool.memory`, `tool.readFile`, `tool.searchCode`, `tool.editCode`, `tool.runCommand`,
  `tool.web`, `tool.delegate`, `tool.message`, `tool.plan`, `tool.waitExternal`, `tool.image`, or
  `handoff` with the cat it is handed to in `status.arg`) and the app shows that phrase in its own
  language; without `key` the line is the cat's own words and is shown as it is. A key the app does
  not know falls back to `text`.
  When `kind` is `thinking`, `working` or `replying`, `status.executionId`,
  `status.invocationId`, and `status.cat` (optional `CatRef`) are present so the app can stop
  exactly that run and display the exact cat actually running rather than a static fallback.
- `running` counts conversations opened from this one that are running now (threads, not cats).

`ConversationDetail` (`GET /v1/conversations/:id`) also carries:

- `processView`: `"brief"` or `"detail"`, the remembered choice. A lead conversation that never
  chose one is `"brief"` (the host's `global`/unset value does not follow the global setting here).
- `draft`: `{"text", "revision"}`, the host's draft for this conversation (`revision` 0 and empty
  text when there is none). The app shows it in the composer and keeps it in sync: typing is
  saved to the host (debounced), and sending a message clears it. The app keeps no long-lived
  draft of its own; it only holds an edit locally until the host has saved it (for example while
  offline), then drops the local copy.
- `phoneFocused`: boolean, true when a paired iPhone currently has this conversation open in the
  foreground; the watch skips its reply notification tap when true (defaults to `false` when omitted).
- `inThreadCatIds`: array of cat IDs that have spoken in or participate in this conversation (most recent speaker first), used by the `@` mention picker to put in-thread cats at the top (defaults to `[]` when omitted).
- `defaultRecipients` (optional array of `CatRef`): whom the host's routing preview (`POST /api/routing/preview` with empty text) would send the next plain message to; omitted when unavailable.
- Card blocks representing F128 thread proposals carry an optional `resolution` (`{"status": "approved" | "rejected" | "withdrawn" | "expired" | "superseded" | "unknown", "threadId"?, "threadTitle"?, "reason"?, "decidedAt"?}`) hydrated from `GET /api/proposals/:proposalId` and live `proposal_updated` events; only a confirmed `pending` proposal retains `actions`. Unverifiable or in-flight (`approving`) states emit `unknown` without actions until the next successful read.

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
  For a generated line only, optional `briefTools` supplies up to four ordered `{tool, count, toolCopyKey?}`
  entries. Built-in labels use desktop copy keys. The detail steps may carry the same `toolCopyKey`.
  Clients keep authored lines and unrecognized tool names verbatim. On a prior gateway they display `brief` as supplied.
  The detail is fetched separately (`.../process`) so opening a conversation stays fast.
- `blocks` carries what is attached to the message: cards and pictures. A card is
  `{"kind": "card", "title", "body" (Markdown), "tone"?, "fields"?: [{"label", "value"}],
  "links"?: [{"label", "conversationId"?, "messageId"?, "groupId"?}], "actions"?: [{"label"}]}`.
  In the lead presentation `actions` are pressable and write 「<card title>：选「<label>」」
  into the draft (see above); in the plain presentation they are shown but not pressable.
  Pictures arrive as `{"kind": "images", "title"?, "items": [{"src", "alt"?, "caption"?}]}` (at least one item):
  `src` is a gateway path (`/v1/media?u=<host path, percent-encoded>`), loaded with the device key; `title`,
  `alt` and `caption` are left out when empty. Three sources:
  - pictures attached to the message itself (the host's `contentBlocks` `{"type": "image", "url"}`, as the
    owner's uploads are stored): one `images` block without a title, first in `blocks`;
  - a cat's gallery (`media_gallery`): its title and the items whose `url` the gateway serves (see
    `GET /v1/media`); the others are left out, and a gallery with none left stays an `unsupported` placeholder;
  - a work card (a `card` whose `meta.kind` is `work_reference`) of a picture or video work: `title` and each
    item's `alt` are the card's title, and `src` is that work version's file
    (`/api/content-publications/<contentRef>/media/<ownerRevision>`), so a picture work shows as its picture and
    a video work's `src` answers `415 not_an_image` (the app shows its own placeholder). An HTML work
    (`meta.mediaType` `text/html`) has no picture on the host and stays a `card` (its title and body), as does a
    work card the host would not take (a `contentRef` other than `work:<64 hex>`, a revision that is not a
    positive integer). The work itself does not open from the phone yet.
  A message with no words but pictures or files is kept. Uploaded generic files arrive as
  `{"kind": "files", "items": [{"name", "mimeType"?, "size"?}]}`. Any other block kind arrives as
  `{"kind": "unsupported", "title"}` and is shown as a one-line placeholder; an app older than
  `images` shows pictures that way too.

`MentionCat` (`GET /v1/cats` → `{"cats": [...]}`):

```json
{
  "id": "opus55",
  "name": "宪宪",
  "nickname": "宪宪",
  "displayName": "布偶猫 Opus 5.5",
  "handle": "@opus55",
  "handles": ["@opus55"],
  "model": "Opus 5.5",
  "breedId": "ragdoll",
  "breedName": "布偶猫",
  "role": "总设计、导演",
  "avatarUrl": "/v1/avatars/opus55",
  "isLead": true
}
```

## Home

`GET /v1/home`:

- `generalConversationId` and `generalConversation`: the conversation carrying the 「总」 label (when
  multiple carry it, the one with the latest `lastActiveAt`, tie-breaking by id), or `null` when none
  is tagged yet (the app prompts the owner to pick one on the 「总」 tab).

- `stars`: the conversations on home (at most 24), in the order the list shows them: the home rows
  (not `folded`) first, in the host's order (`homeOrder`), then the folded ones by activity (those with
  a cat running first, then by `lastActiveAt`, newest first); from a host without that order, the rows
  by activity too. A star's `unread` is the host's (others wrote after his read position: the app draws
  its name bold), or the gateway's own count from a host without it. The gateway reads home again soon after
  anyone speaks in a starred conversation (the owner too, from another device) and after a read position moves, so
  `unread` and the order follow without waiting for the minute poll. A conversation pinned since the host
  last ranked home is a home row already (after the ranked ones) until the host ranks it. Each is a `Conversation` plus:
  - `name`: the short name the host's status cat wrote from the owner's first words in it, or the
    title until it wrote one. Home rows and the sky use `name`; the conversation screen uses `title`.
  - `rank` (1 is first, the host's order by score; the sky places and sizes stars by it), `folded`
    (not on home: the list puts it under "更多", the sky draws it on the outer ring). The host decides it
    (`onHome`: every pinned conversation plus the twelve best unpinned ones), one rule for the desktop and
    the phone; from a host older than that field, it is rank past 12 and not `homePinned`.
  - `note`: `{"text", "asOf"}`, the status cat's one line on where it stands (dates written out, no
    internal codes), or `null` until it wrote one; the app then shows `status`.
  - `waiting`: `{"count", "oldestAt"}` or `null`, the waiting items in it.
  - `lastActiveAt`; `lastHumanAt` is the host's "owner last spoke here".
  - `why`: why it is here, for small chips: `{"kind": "visits", "days14", "days60"}`,
    `{"kind": "rhythm", "everyDays", "due"}`, `{"kind": "galaxy", "activeKids14d"}`,
    `{"kind": "waiting"}`, `{"kind": "pinned"}`. The app skips kinds it does not know.
  - `kids`: up to 14 conversations opened from it, the sky's moons:
    `{"id", "title", "lastActiveAt", "running", "waiting"}`.
  - `cat` is the cat that spoke there last (the host's `leadCatId`), `running` and `status` are
    the gateway's live view as for every `Conversation`.
- `run` and `version` (numbers): `run` counts the gateway's starts, one up each time it starts (kept in
  the plugin's data folder with its certificate; a new folder means a new certificate, so phones pair
  again); `version` counts from 1 within a run, one step for every home it builds and every write it
  answers. Neither comes from a clock. Homes and writes are ordered by `run`, then `version`: a home
  that orders below the one the app already has was built earlier and is not used, whichever way it
  arrived (a read answering late, an event, an answer from a gateway that has since started again).
- `starsAsOf`: when the host computed the stars, or `null` when the gateway has not got them yet
  (the host is older than this or did not answer): the app says so instead of showing an empty home.
- `waiting`: the merged waiting card and the peek cards, in the host's order:
  `{"id", "kind": "mention" | "approval", "conversationId", "conversationName", "cat", "line", "text", "messageId", "at"}`.
  `line` is the first line under the @ (at most 40 characters, plain text; an approval's title), `text`
  the message after the @ for the peek card, cut by the host at 600 Unicode code points without a mark
  (so a `text` of 600 code points may have been cut). `cat.handle` is the @ that reaches that cat on the
  host right now: its own mention when no other cat shares it and it is not a group mention (`@all`,
  `@全体…`, `@thread`, `@本帖`), else `@<cat id>` when that is free; `null` when the cat cannot be
  reached (not on the host's roster, or marked unavailable). It names the cat in the draft. The gateway
  computes it from `GET /api/cats` with the host's own rule. `conversationName` is the star's
  `name` when the conversation is a star, else its title. Not now: `POST /v1/waiting/snooze`.
- `stale`: the items left waiting for seven days or more, in the host's order (oldest first), each
  shaped like a `waiting` item plus `"staleSince"` (when it reached seven days). `waiting` holds only
  items under seven days, so no item is in both. 「忽略」: `POST /v1/stale/dismiss`.
- Each `waiting` and `stale` item may carry `after`: `{"messages", "lastAt"}`: how many messages others
  (cats, connectors, the system) posted in the conversation after this @ that the owner can see, not
  counting his own, and when the last of them came (`lastAt` null when there is none); left out by a host
  that does not give it. The peek card shows it, so the owner can tell a stale request from a live one.
- Each `waiting`, `stale` and `quiet` @-mention may carry the host's reading of it (left out until the
  status cat has read it, on approvals, and by a host older than this):
  - `ask`: what he is asked to do, one line (at most 30 characters), written by the status cat; shown
    before `line`. Left out when nothing is asked, and after his correction unless both he and the status
    cat say he is needed (the host's rule).
  - `judgement`: `{"needsOwner", "reason", "by": "status-cat" | "owner", "at"}`: whether the @ asks
    anything of him, the status cat's reason (kept on his correction; may be empty), and whether he
    corrected it (`owner`), which no later reading overrides.
- `quiet`: the @-mentions that ask nothing of him (`judgement.needsOwner` false), oldest first, shaped
  like `waiting` items; in neither `waiting` nor `stale`, and not counted on any star. Moved by
  `POST /v1/ask/verdict`; 「忽略」: `POST /v1/stale/dismiss`.
- `allCount`: how many conversations the full list has.
- `composeTarget`: `{"conversationId", "name"}`, where the bottom composer on home sends: the star the
  owner spoke in last (`name` is its star name; the app writes the button label in its own
  language), or `null` when there is none.
- For the corner list (secondary): `talking` and `working` as before (the shared quiet-view
  function).
  - `talking`: up to 5 slots, newest owner message first, `{"kind": "conversation", ...}` or a
    group `{"kind": "group", "id", "name", "conversationCount", "latest", "running", "needsYou", "unread", "lastHumanAt", "pinned"}`.
    When the owner last spoke is the latest the gateway knows: his newest message it has read (from its
    start, each conversation's latest 30, then every new one) and the host's `ownerLastAt` on any star it
    was given, kept when the star leaves the list, and once per start the host's owner times for every
    conversation he spoke in within ten days (`GET /api/home/owner-times`, not ranked), so a busy one whose
    latest 30 hold no word of his still gets its time. From a host without that route, the home data with
    200 stars (the most it gives) stands in: a window cut by score; a host that scores more is logged once,
    and beyond those the time comes from the messages read.
  - `working`: running conversations opened from a `talking` conversation or belonging to a
    `talking` group (`parentId` is then `group:<id>`). Of a talking group, the gateway always watches the
    member the owner spoke in last; of its other members and of what was opened from a slot, the ones
    alive (active within the last 10 days, or running now). One finished long ago that starts running
    again shows within the next executions read (30 s). Past the most rooms it watches (300), the running
    ones and then the most recently active are kept.

### What the app shows while the owner's actions cross reads

The app keeps the gateway's newest home (by `run`, then `version`) and the owner's actions that have
not settled, and always shows the one computed from the other. An action is **confirmed** by a home
that orders above its answer's `run` and `version`: that home was built after the write, so it shows
it (or what changed after it). Nothing else counts. A new pairing starts the app's order afresh.

- **Not now** and **忽略** on their way: the items are hidden. When it went through, they stay hidden until a home
  confirms it; if a later home lists them again (three days on), they show. When it failed, nothing is
  put back by hand: the items show again as the newest home lists them, and not at all if it no
  longer does.
- **Pin / unpin**: the app sends one at a time per conversation, in the order the owner asked, so the
  last one asked is the last one written. Each is kept until it fails (then dropped) or a home
  confirms it; the conversation shows the newest one kept.
- **不用我做 / 要我做**: the same, per @: sent one at a time in the order asked, each kept until it fails or a
  home confirms it. The newest kept moves the @ at once, as the gateway does on its copy (to quiet; back
  to waiting, or to stale a week on). When one fails, the @ is where the newest home has it, and the app
  says so.
- **Statuses** from events update the newest home; the shown home is computed again.
- **The cache** keeps the newest home with the actions that went through applied (not ones still on
  their way, whose result is unknown if the app is closed meanwhile), rewritten whenever one settles.
  A cold start with no network shows it.

### Whom a message goes to

The text is the only thing that decides it, on the phone as on the desktop: the host reads the @s in
it when the message arrives (and, with none, the conversation's own rule: whom the owner @-ed last,
who replied last, the default cat). The phone keeps no recipient of its own, so a draft means the
same on every device, after a send was refused and its words came back, and after any edit.

- The composer says where its text would go, from the host's routing preview: asked when the
  conversation appears and about 300 ms after the text stops changing, shown on one line above the
  field (「发给 奶盖」, 「发给 奶盖、小太阳」, or 「发给 小太阳 · 最近回过你」 when no @ decides it). An @-ed
  cat the host cannot run is said in warning colour. Nothing shows for an empty draft or offline.
- What the owner sees is what is sent. When the text changes, the line for the old text goes at once
  (「正在确认发给谁…」) and the send waits until the line speaks for the current text. A send carries
  the cats the line shows (`expectTo`); if the host's routing has changed since (an alias renamed,
  another device spoke in the conversation), nothing is sent, the words come back, and the line shows
  whom they would reach now. When the host cannot give a preview, the line says so and the send goes
  as the host routes it. A retry of a send whose outcome is unknown goes to the cats it named the
  first time and is not checked anew: it finishes that send.
- 「问问」 writes the asking cat's handle on the draft's first line; the preview then names that cat.
  When the cat cannot be reached (`handle` null) the stale list says so on its row before he asks; the
  draft has no handle, and the preview shows whom the reply would go to instead.
- A send whose @ the host cannot route (`409 target_unavailable`) comes back into the composer; the
  preview then shows whom the same text would reach, and the owner chooses.

## Events (`GET /v1/events`)

Standard SSE. Every event has an increasing `id:` (it starts at the gateway start time in
microseconds, so ids keep increasing across gateway restarts and an old `Last-Event-ID`
gets `reset`). Reconnecting with `Last-Event-ID` resumes after it. A `: ping` comment line
is sent every 15 seconds.

| `event:` | `data:` | When |
|---|---|---|
| `status` | `{"conversationId", "status"}` | What a conversation shows changed: its lead cat is doing something else, or another cat became its lead (the lead is the cat that said the most, so a message can change it with no activity). At most once a second per conversation; one held back by that goes out as the conversation is when it goes, so on one stream a later `status` is never older than an earlier `status` or `home` |
| `delta` | `{"conversationId", "streamId", "catId", "text", "mode": "append" \| "replace"}` | Words of a reply as they arrive; only for the focused conversation |
| `message` | `{"conversationId", "message", "replacesStreamId", "phoneFocused"}` | A message became final: for the focused conversation and the home rows (stars not folded); `phoneFocused` is true when a paired iPhone has this conversation open in the foreground (the watch uses it to avoid duplicate reply haptics). The owner's own sends always echo, except one with pictures, which comes once with them when the host has it (see the send's **Pictures**) |
| `home` | the same body as `GET /v1/home` | Anything in `GET /v1/home` changed |
| `attention` | `{"snapshotVersion"?, "generatedAt"}` | Forwarded from host `owner_attention_changed`; clients refetch `GET /v1/todo` when `snapshotVersion` advances |
| `thread_attention_changed` | `{}` | Forwarded from the host after preferences change. The phone rereads `GET /v1/config/thread-attention`, including when only the portrait version changes. |
| `reset` | `{}` | The gateway lost track (for example the API restarted); refetch home and the open conversation |

---

## Works, Annotations, Tasks, and Rename (v6 PR2)

### Message `work` Block

Published work cards (`meta.kind === "work_reference"`, covering HTML, image, and video works) map to:

```json
{
  "kind": "work",
  "contentRef": "work:<64-hex>",
  "ownerRevision": 5,
  "title": "手机 App 怎么排",
  "mediaKind": "html",
  "mime": "text/html",
  "coverSrc": "/v1/media?u=..."
}
```

### `GET /v1/works?filter=recent|placed|html|image|video&cursor=&q=`

Lists published works across the owner's conversations (`filter=placed` reads home-placed works; `html` maps to host `type=widget`). Returns `{ "works": WorkSummary[], "nextCursor"?: string, "complete": boolean }`. Video covers are resolved via host `/api/works/cover` and proxied through `/v1/media?u=/api/works/cover/image?...`. When a search query scans a bounded page window with no hits yet, `complete` is `false` and `nextCursor` is returned so the client can keep searching.

### `GET /v1/works/:contentRef?revision=&threadId=&kind=`

Returns `{ "work": WorkDetail }` with version list `revisions`, source `threadId`/`threadTitle`, `coverSrc`, and `contentUrl`. HTML works read fixed revisions from host `POST /api/works/command` (`action: "read"`), while image and video works read `/api/content-publications/:contentRef`.

### `GET /v1/works/:contentRef/content?revision=&threadId=&kind=`

Serves HTML works via host `POST /api/works/command` (`action: "read-body"`, `text/html; charset=utf-8`), and streams image/video bytes from `/api/content-publications/:contentRef/media/:revision` with `Range` / `206 Partial Content` support and `Cache-Control: private, no-store` (for on-demand video playback over a tunnel).

### `GET /v1/works/:contentRef/annotations?revision=&threadId=&kind=` / `POST /v1/works/:contentRef/annotations`

- `GET` is strictly read-only (never creates a review ledger on open) and returns `{ "reviewId", "revision", "authorCatId", "annotations": WorkAnnotation[] }`.
- `POST` saves a selection annotation (`{ "revision", "threadId"?, "kind"?, "quote", "prefix"?, "suffix"?, "body", "operationId"? }`), preparing the review ledger on first write. Retrying the identical submission with the same `operationId` recovers the persisted annotation (`200`, `replayed: true`); reusing an `operationId` with modified content fails closed (`409 operation_reused`); genuine concurrent `revision_conflict` retries once.

### `PATCH /v1/conversations/:id`

Body `{ "title": string }` (1–200 non-blank characters). Renames the conversation on the host and returns `{ "conversation": Conversation }`.

### `GET /v1/conversations/:id/tasks` / `GET /v1/tasks/:taskId` / `PATCH /v1/tasks/:taskId` / `POST /v1/tasks/:taskId/accept` / `POST /v1/tasks/:taskId/stop`

- `GET /v1/conversations/:id/tasks`: lists work tasks for the conversation, enriched with entrusted-work owner reads (`status`: `todo | doing | awaiting_review | done | cancelled`).
- `GET /v1/tasks/:taskId`: returns `{ "task": TaskDetail }` with plan, chronological steps (parsed from host `TaskChangeEntry.changes` + entrusted progress), task-attributed `works`, separate `threadWorks` (unattributed works on the execution thread), delegated `targetThreadId`, `canAccept`, `canStop`, `stopAction` (`cancel_entrusted | cancel_wait`), and `entrustedRevision`.
- `PATCH /v1/tasks/:taskId`: renames a task (`{ "title" }`).
- `POST /v1/tasks/:taskId/accept`: marks the task accepted («收下»). Entrusted tasks require `{ "expectedRevision", "decisionId"? }` bound to the version the human viewed and forward them to `human-terminal` (`satisfied`), returning `409 revision_conflict | task_running | already_closed` when stale or running. Plain tasks patch `status: "done"`.
- `POST /v1/tasks/:taskId/stop`: cancels entrusted work via `human-terminal` (`cancelled`, bound to `{ "reason"?, "expectedRevision", "decisionId"? }`, returning `stopOutcome` with real `executionStopState`), or cancels an active wait on an ordinary task via `POST /api/tasks/:id/cancel-wait` (never marking an ordinary task `done`; returns `409 task_not_stoppable` when no wait is active).

---

## To-do, Approval Hub, Runtime Shell Copy, and Producer Passthrough (Batch 1)

All routes below are explicitly allowlisted (never a generic reverse proxy), require a paired, non-revoked device key, forward with the owner's loopback Hub session cookie (plus CSRF token and loopback `Origin` on writes), and preserve upstream JSON bodies and status codes (including `304`, `409`, and `503 APPROVAL_HISTORY_PREPARING`) without dropping fields.

- `GET /v1/ui/shell-copy`: forwards `If-None-Match` → `GET /api/ui/shell-copy`; returns `ETag` and `Cache-Control` (`304` when unchanged; `404` on older hosts so native clients use their bundled fallback table).
- `GET /v1/todo` (`?fresh=1` optional) → `GET /api/owner-attention` (full `OwnerAttentionSnapshotV1`).
- `GET /v1/todo/items/:id` (allowlisted attempt params: `intent`, `decisionId`, `selectedDraftIds`, `decisionDigest`, `operationId`) → `GET /api/owner-attention/items/:id`.
- `POST /v1/todo/actions` → `POST /api/owner-attention/actions` (`mark_seen`, `mark_done`, `not_now`, `ignore`, `undo_ignore`, `set_verdict`, `ignore_decision`, `restore_decision`, `discard_draft`).
- `GET /v1/approval-hub/pending` → `GET /api/approval-hub/pending` (preserves `manifest` carrying per-producer `cardContractVersion`).
- `GET /v1/approval-hub/settled/page` (`limit`, `cursor`, `producer`, `resolution`) → `GET /api/approval-hub/settled/page`.
- `GET /v1/todo/history/mentions` (`personalView`, `mentionPeriod`, `offset`, `limit`) → read-only `GET /api/concierge/work/decisions?view=unified&includeUserMentions=true&...`.
- `POST /v1/todo/history/mentions/restore` → `POST /api/concierge/work/mentions/restore` (put a handled `@` back on To-do).
- `GET /v1/config/thread-attention` → `GET /api/config/thread-attention` (attention groups for F128 group picker).
- `GET /v1/cats/metadata` → `GET /api/cats` (full cat metadata for F128 effort & provider options).
- `GET /v1/conversations/:id/draft` → `GET /api/threads/:id/composer-draft` (full draft text for the To-do Drafts group).
- **F128 Thread Proposals**: `GET /v1/proposals/:id`, `POST /v1/proposals/:id/approve`, `POST /v1/proposals/:id/reject`, `POST /v1/proposals/:id/request-revision`, `POST /v1/proposals/request-revision`.
- **F139 Schedule Mutation Proposals**: `GET /v1/schedule-proposals/:id`, `POST /v1/schedule-proposals/:id/approve`, `POST /v1/schedule-proposals/:id/reject`.
- **F225 Session handoff** — `GET /v1/session-handoff/:id`, `POST /v1/session-handoff/:id/approve` and `POST /v1/session-handoff/:id/reject`. The read returns a nested `proposal`. Rejection optionally includes `feedback`.
- **F231 Profile updates** — `GET /v1/profile-updates/:id`, `POST /v1/profile-updates/:id/approve` and `POST /v1/profile-updates/:id/reject`. The read returns the proposal status directly.
- Both original cards require manifest version 2, the matching published `decision.originalApprovalCard` and a verified pending producer record before a write. Read the attention item again to confirm the result.
- **F221 Taste Proposals**: `GET /v1/taste-proposals/:id`, `GET /v1/taste-proposals/:id/decision-preview`, `POST /v1/taste-proposals/:id/approve`, `POST /v1/taste-proposals/:id/reject`.

## Home settings and Happening now

All paths below use the same paired-device Bearer authentication as `/v1/home`.
The gateway uses the local owner session upstream, adds the host CSRF token and
loopback Origin for writes, and returns the host status and body.

- `PATCH /v1/conversations/:id/home` sends either `{"homeName":"…"}` (or `null`
  to reset) or `{"homeExcluded":true}` to `PATCH /api/threads/:id`. Undo sends
  `{"homeExcluded":false}`. The conversation title and pin are independent host
  settings. The original `PUT /v1/conversations/:id/home` remains the pin action.
- `PUT /v1/conversations/:id/home-face` sends `primaryCatId` (nullable) and an
  optional `primaryAvatarRef` to `PUT /api/config/thread-attention`, with the
  conversation ID from the path. `GET /v1/config/thread-attention` reads the
  original preferences. After a write receipt, the gateway fences older Home
  reads and fetches the new ranking. A star's optional `homeFields` carries
  the host's name and lead-cat sources, appeared cats, last other-speaker time,
  and own-execution count when available.
- `GET /v1/home/portraits/:catId` accepts only the optional `after` page offset
  and uses the host's `canon-avatar?view=sidebar` list. A portrait image is at
  `GET /v1/home/portraits/:catId/image?ref=…`, which uses the host cat avatar
  route with the exact versioned portrait reference.
- `GET /v1/home/happening-now` forwards `GET /api/home/happening-now` unchanged.
  Contract `v: 1` carries the timestamp, original execution, schedule and
  deployment sources with their coverage, and the groups produced by the shared
  Workspace Home model. A host without the endpoint returns 404. A source with
  failed or partial coverage is distinct from a verified empty source.
- `GET /v1/home/holds/:taskId` reads the original hold status with its output
  tail. `DELETE /v1/home/holds/:taskId` forwards the desktop's hold/job cancel
  action and returns its receipt. A hold that already ended can return 404.
- `POST /v1/conversations/:id/executions/:executionId/cancel` requires both
  `catId` and `expectedInvocationId` and forwards them to the host's exact
  live-execution cancellation route. The host's 202, conflict, and stop
  persistence receipts remain visible to the app.
- `GET /v1/conversations/:id/trajectory/:invocationId` resolves the canonical
  session. `GET /v1/home/sessions/:sessionId/invocations/:invocationId` returns
  that invocation's original transcript response. Both use the same
  authorization and session/turn correspondence as the desktop history.
