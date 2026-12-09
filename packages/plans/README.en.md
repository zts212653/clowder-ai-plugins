# @clowder-ai/plans

[中文](README.md)

Official Clowder AI planning plugin (`official.plans`) providing standalone Mission Hub capabilities:

- **End-to-end plan tracking**: one stable plan ID linking source thread/message, goal, lifecycle states (`later / doing / done / dropped`), hold/auto-resume (`suspended / resumeAt`), prerequisites with cycle detection, explicit blockers (`waiting`), and role-guarded acceptance checks (`self / member / owner`).
- **Declarative PDL console**: `console/pdl.yaml` mounts the full-page board (`nav.cafe` → `shell`), per-thread side panel (`panel.tools`), and message quick-note action (`chat.message.actions`).
- **Agent MCP tools**: `plan_note`, `plan_list`, `plan_set`, and `plan_start` via both `sharedFactory` and `stdio`.
- **Scheduled reconciliation**: minute-level tick for `resumeAt` recovery, prerequisite-unlocked auto-start, and lightweight stall reminders.
- **Legacy Backlog import bridge**: idempotent JSON import for legacy Mission Hub / Backlog items (including historical `projectId` entries), preserving original item IDs and audit context.
