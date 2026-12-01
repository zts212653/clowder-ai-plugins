# Usage lens (official.usage-lens)

Read-only usage and cost for local agent invocations. Data comes from the approved Host
port `context.usage.listInvocations` (Contract `0.4.0-candidate.0`, SDK
`0.3.0-beta.2-candidate.15`); the plugin never scans logs itself and never estimates a
cost the Host did not report.

[Chinese guide](README.md)

## Three entries

| Entry | Anchor | View |
| --- | --- | --- |
| Left navigation | `nav.cafe` | Conversations (`usageLens.page`) |
| Panel tools | `panel.tools` | Panel usage (`usageLens.beside`, opened beside) |
| Members page action | `members.actions` | Agents (`usageLens.agents`) |

## Data and storage

- Materialized index: `context.dataPath/usage-index.sqlite` (WAL). The primary and
  idempotency key is `(invocationId, catId)`, so replaying a page updates the same row.
- Checkpointed backfill: cursor and filter live in `context.storage`
  (key `usage-lens:checkpoint:v1`). Each page is committed to SQLite before its cursor
  is written, so an interruption re-reads at most one page.
- The Host contract may return an empty page with a cursor; the pass keeps following it.
- Incremental passes re-read a one hour overlap before the newest `recordedAt` to catch
  late accounting.
- `accountRef` stores only the Host-produced anonymous reference. No account, email or
  login identity is stored.

## Cost semantics

- **Exact cost**: `costEstimated === false`.
- **Estimated cost**: `costEstimated === true`; an absent flag also counts as estimated,
  because an undeclared number is never presented as exact.
- Token totals use only Host-reported values; a missing value stays unknown, not zero.

## API

`GET api?view=status|rows|threads|agents|summary|beside|csv&range=all|7d|30d` plus
`sinceMs`, `untilMs`, `threadId`, `catId`, `model`, `limit` and `offset`.

`POST api` with `{ "action": "sync", "maxPages": 5 }` or `{ "action": "resync" }`.
Every read runs a bounded sync (at most two pages); the panel Sync button catches up.

CSV: UTF-8 BOM, CRLF, up to 20,000 rows; larger exports set
`x-usage-lens-truncated: true`. The panel Export action builds the current plugin API URL
from `host.origin` and opens it through the public `openUrl` action.

## Unavailable Host

When an older Host has no `host.usage`, every view returns
`{ "available": false, "state": "unavailable", "reason": "host-usage-unavailable" }` and
the panel shows an explicit notice. There is no log-scanning or fabricated fallback.
