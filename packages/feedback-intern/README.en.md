# CodeHub feedback

[中文](README.md)

Choose **CodeHub feedback** in the sidebar to draft a bug report or suggestion and submit it manually in a new tab. This plugin (`official.feedback-intern`) can run alongside the original feedback plugin.

## Submit a suggestion

1. Select the issue type, enter a title and description, and save the draft.
2. Preview the report and review the redactions. Edit the draft if needed. Keep credentials, internal identifiers and business data out of the report.
3. Open the CodeHub issue form. The plugin requests only the configured URL, with no report content appended. If the browser blocks the tab, copy the form link and open it manually.
4. Copy the title, body or full report as needed. Paste it into the form, review it and submit it yourself. Opening the form leaves your clipboard unchanged and never creates an issue automatically.

Optional analysis redacts text locally first. Your selected member may contact a cloud model, so review the material before sending it. The plugin collects no screenshots. You can still save drafts and use the form when no member is available.

## Settings

| Field | Default |
| --- | --- |
| `project` | `innersource/clowder-ai_G/clowder-ai` |
| `issueCreateUrl` | `https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new` |

Use HTTPS with a matching project path ending in `/issues/new`. Credentials, query parameters and fragments are disallowed. The text filter retains HTTPS link paths only for the configured origin. Always review the redacted text.

## Development

Run `pnpm --filter @clowder-ai/feedback-intern test` from the workspace root. The build reuses analysis, evidence collection and report parsing from `packages/feedback`. The host must support user-initiated `bridge.openUrl` requests.
