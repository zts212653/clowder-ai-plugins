# @clowder-ai/plans

[中文](README.md)

Official Clowder AI planning plugin (`official.plans`) providing standalone Mission Hub capabilities:

- **End-to-end plan tracking**: one stable plan ID linking source thread/message, goal, four lifecycle states (`later / doing / done / dropped`), three-role ownership (`createdBy / assignee / handler`), prerequisites with cycle detection, versioned waiting handoffs (`waiting.seq`), and role-guarded acceptance checks (`self / member / owner`).
- **Declarative PDL console**: `console/pdl.yaml` mounts the 3-tab status-grouped full-page board (`nav.cafe` → `shell`), per-thread side panel (`panel.tools`), and message quick-note action (`chat.message.actions`).
- **Agent MCP tools**: `plan_note`, `plan_list`, `plan_set`, and `plan_start` via both `sharedFactory` and `stdio`.
- **Scheduled reconciliation & escalation**: minute-level tick for prerequisite/schedule auto-start and a persisted 4-tier escalation patrol (`handler → assignee → createdBy → owner`).
- **Legacy Backlog import bridge**: idempotent JSON import for legacy Mission Hub / Backlog items (including historical `projectId` entries), preserving original item IDs and audit context.
