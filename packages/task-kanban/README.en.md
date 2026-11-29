# Task Kanban

[Chinese](README.md)

Task Kanban brings together tasks you can access across conversations. Browse To do, In progress, Blocked, and Ended, or search and filter by project, owner, and task type.

1. On a Clowder AI Host that supports the task board and task detail, install and enable Task Kanban from the plugin marketplace.
2. Open **+ → Task board** in the workbench, or choose **Tasks → All tasks** in a conversation.
3. Select a card to view its background, approach, progress, blockers, and next step on the same page. Missing fields show **Not recorded yet**. Tasks currently have no dedicated approach field.
4. Choose **Open source** in the details to return to the original conversation. When the task has a source message, the link opens that message.
5. The board loads the latest list when it opens. Choose **Refresh** to reload the list and the currently expanded details.

The board is read-only. Update tasks in their original conversations. Cards show cancellation or abandonment when recorded. The recent Ended group in board view uses each task's last update time.

## Switch from the local preview

Both versions are named Task Kanban in the plugin manager. Check the install source, plugin ID, and version. The local archive is `local.task-kanban@0.2.0`, and the first marketplace package is `official.task-kanban@0.2.0-alpha.1`.

1. Note whether the preview is enabled. Install the marketplace package and keep both installations.
2. If the preview was enabled, disable it before enabling the marketplace version. If the preview was disabled, leave the marketplace version disabled until you want to use it.
3. Open the board from the workbench and from Tasks in a conversation. Each should show one entry and open the same task details and source messages.

To roll back, disable the marketplace version, then restore the preview's original enabled state. The same Clowder AI Host account holds the tasks and messages, so switching requires no export or copy.
