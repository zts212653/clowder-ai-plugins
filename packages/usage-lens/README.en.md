# Usage lens (official.usage-lens)

Read-only usage and cost for local agent invocations. Data comes from the approved Host
port `host.usage.listInvocations` (Contract `0.4.0-candidate.0`; defined by Host PR #2199
and SDK commit `bc2d700`). This is a dependency-free builtin module that consumes the
Host-injected `host.usage` directly, so it does not depend on the SDK release cadence; the
plugin never scans logs itself and never estimates a cost the Host did not report.

[Chinese guide](README.md)

## Three entries

| Entry | Anchor | View |
| --- | --- | --- |
| Left navigation | `nav.cafe` | Conversations (`usageLens.page`) |
| Panel tools | `panel.tools` | Panel usage (`usageLens.beside`, opened beside) |
| Members page action | `members.actions` | Agents (`usageLens.agents`) |

## Data and storage

- Materialized index: `context.dataPath/usage-index.sqlite` (WAL). The primary and
  idempotency key is `(ownerId, invocationId, catId)`, so replaying a page updates the
  same row and different owners on one instance cannot read each other.
- Visibility: every read revalidates the materialized conversations through the Host
  thread directory (`threads.list({ threadIds })`) and opens a **request-private**
  scope (concurrent requests get different scope ids, so they cannot overwrite each
  other). SQL reads only inside that scope; a failed revalidation returns no rows.
- Checkpointed backfill: cursor and filter live per owner in `context.storage`
  (key `usage-lens:checkpoint:v2:<ownerHash>`) and are bound to the materialized database
  `indexId`. Each page is committed to SQLite before its cursor is written, so an
  interruption re-reads at most one page.
- The Host contract may return an empty page with a cursor; the pass keeps following it.
- Rebuild: when the index file is replaced or deleted (`indexId` mismatch, or an
  incremental position over an empty index), the plugin performs a full pass instead of
  resuming an incremental position that never covered the history. `status` shares the
  same completeness rule as the lists, so an empty database is never certified by an old
  checkpoint.
- Incremental passes re-read a one hour overlap before the newest `recordedAt` to catch
  late accounting.
- The raw checkpoint and owner-wide row count stay internal; responses only carry totals
  constrained by the same visibility scope.
- `accountRef` stores only the Host-produced anonymous reference. No account, email or
  login identity is stored.

## Cost semantics

- **Exact cost**: `costEstimated === false`.
- **Estimated cost**: `costEstimated === true`.
- **Unknown basis**: `costUsd` exists but `costEstimated` is absent (historical carriers
  could save a real cost without the flag). It gets its own total and is shown as `$x?`,
  so it is neither presented as exact nor merged into the estimated total.
- Token totals use only Host-reported values; a missing value stays unknown, not zero.

## Publication status

The package is currently marked `private`: main's publication-readiness gate requires
every new public package to carry a registry-verified first publication and Trusted
Publisher record before merge, while this Phase 2 does not publish to npm. The package
is still installable as a Host builtin from the repository directory; the first
publication (bootstrap plus trust receipt) is a separate later release step that removes
`private` and adds the record to `catalog/publication-readiness.json`.

## API

`GET api?view=status|rows|threads|agents|summary|beside|csv&range=all|7d|30d` plus
`sinceMs`, `untilMs`, `threadId`, `catId`, `model`, `limit` and `offset`.
Every view shares one filter and one visibility scope, so CSV never widens the list.

`POST api` with `{ "action": "sync", "maxPages": 5 }` or `{ "action": "resync" }`.
Every read runs a bounded sync (at most two pages); the panel Sync button catches up.

`GET api/<file>?view=csv…` is the download subpath (`<file>` looks like
`usage-lens-<timestamp>.csv`); it returns the same CSV as `GET api?view=csv`.

While a backfill is incomplete the views return `state: "partial"` and `partial: true`.
The panel Export action builds the current plugin download URL from `host.origin`
(keeping the thread filter) and opens it through `openUrl`; the browser names the file
from the URL path. CSV uses a UTF-8 BOM and CRLF; one export is bounded by the Host's
1 MiB response limit (about 4,000 rows), and the filename carries `-partial` when the cap
or an incomplete backfill means the file covers only part of the range. The download
handler trusts the bytes it finally builds: if the preflight name is stale (usage grew
before the click), it returns 302 to the matching `-partial` or plain name on the same
handler and permission boundary, so the browser names the file from its final content.
The upgrade (plain -> `-partial`) still runs after a redirect, while the downgrade
(`-partial` -> plain) runs only once, so the name can at most go partial -> plain ->
partial and never hides a truncated export.
The Host does not allow plugins to set `content-disposition`, so the download name comes
from the URL and `content-type: application/octet-stream`; the plugin sets no custom
response headers.

## Unavailable Host

When an older Host has no `host.usage`, every view returns
`{ "available": false, "state": "unavailable", "reason": "host-usage-unavailable" }` and
the panel shows an explicit notice. There is no log-scanning or fabricated fallback.

When the thread directory is temporarily unavailable, views return
`state: "visibility-unavailable"` with no rows and CSV returns 503; an empty answer is
preferred over showing rows whose access may already be revoked.

The Beside view is bound to the current conversation; without a `threadId` it returns an
empty state (`hasThread: false`) with no global totals instead of aggregating every
conversation.
