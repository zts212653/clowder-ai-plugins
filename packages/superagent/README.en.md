# Superagent

[Chinese guide](README.md)

In Clowder AI, save the work the plugin may handle, choose an Assistant Agent, one or more Execution Agents and the watched conversations in Settings, then confirm start.

Choose watched conversations in Settings. On upgrade, review the old assistant, worker and conversation IDs in the previous-scope section, then choose Import and confirm to copy them to the native selectors. Only values in those selectors take effect. Clearing and saving them persists across reopening and restarting. An enabled assistant resumes with the imported scope, so pause first if you want to inspect it. Select any pinned conversations you still want the assistant to follow.

The sidebar assistant entry opens the command center. It shows pending decisions and confirmation receipts. Notifications retain links to their source conversations.

The assistant conversation shows a one-time connection status without invoking a model. Opening it does not rescan history or redispatch work. Cross-conversation event IDs, tool instructions and coordinator narration go to a separate plugin-managed coordination conversation rather than the user's assistant inbox. Users do not maintain or select that conversation as a watched source. Events already handled by their original owner stay quiet. A failed judgment produces one source-linked notification with a concrete retry instruction, retaining the event without another automatic model turn. In-flight main-conversation judgments from before the upgrade can finish in place; history is retained.

The board reads existing conversations, Work, PRs and issues from the Host without waking a model for a summary. Topics are grouped by decisions needed, blockers, external dependencies and active work. Open source links, assign a conversation to another topic or restore automatic assignment. Closed topics and items with unavailable evidence retain their own status. Plans and prototypes have individual version histories and review decisions that control linked stages.

The supervision view lets you manage, observe or mute conversations and set action permissions, the limit on concurrent work, the cooldown and the daily coordinator wake limit. A delegation that requires confirmation keeps its original message and work plan. Repeated confirmation returns the existing receipt.

Routine member updates, review handoffs and system notices no longer wake the coordinator one by one; read-only task snapshots follow their states. Structured member failures still reach judgment, and feedback on existing plugin work stays on its original path. Only the current user's message can authorize a new work source; member speech cannot admit new work. Unapplied non-user starts retained from an older version are also refused with an audit record. Outcomes without task records need source review when the user asks; a finished model response is not sufficient evidence of completion.

Ordinary worker narration in plugin work conversations does not wake the coordinator, including when one member fills both roles. Native result reports and real failure reports keep their original delivery paths. A completed model turn alone does not prove that work finished or failed; ordinary receipts preserve its existing Task state without guessing that a deliverable is missing.

Result, question and failure notifications identify the issue, link the titled source conversation, include the existing work outcome as background, and state the specific next action. A result awaiting acceptance is distinct from a confirmed completion. Long results use a labelled first-paragraph excerpt with a link to the full source report. When work was requested in the main inbox, its full long report is retained in the work conversation instead.

Watched conversations retain their original thread and owner. Existing plugin Work and cross-conversation feedback retain their original references. New requests must match the configured responsibility and action permissions before a delegation creates an execution conversation and a canonical Task. Results, errors and questions retain their source or work-thread references. Directly delegated assistant work returns its result there, with long details retained in its work conversation.

Pause stops new intake and delegation while existing work can still report results. Subscriptions remain while paused. Disabling stops the plugin and removes subscriptions without deleting conversations, work or history. A normal restart rebuilds the selected subscriptions and resumes pending operations. The plugin cannot keep running while the local Host is closed.

Install an exact locally built archive on a next Host with package consoles and native member and conversation selectors. Installation materializes the locked dependencies. Public catalog admission is tracked in [#214](https://github.com/zts212653/clowder-ai-plugins/issues/214).

Upgrading the same `official.superagent` preserves the assistant name, responsibility, previously saved selections, conversations and durable work records. The coordination conversation is reused across restarts and excluded from the source picker. The plugin uses Host access to selected conversations and members, with no separate external account login. The selected members' providers may process these messages and consume quota. Publishing, deleting data and other significant actions still require their existing authorization.

Report issues and feature requests in the [plugin repository](https://github.com/zts212653/clowder-ai-plugins/issues). This is a local-archive trial without official catalog admission, without a claim that real models reliably detect every anomaly or automatically complete recovery across members.

For development, run `npm run typecheck`, `npm test` and `npm run build`. Runtime dependencies use exact published SDK, Contract and Zod versions with `npm-shrinkwrap.json`. Use the pinned artifact toolchain and canonical packer described in the repository contribution guide. Unit tests script model decisions; real-model semantics, complete Host journeys and cross-platform acceptance are recorded separately. Candidate publication, catalog activation and actual installation are separate verification boundaries.
