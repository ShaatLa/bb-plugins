# Threads and assignment

Read this file when you attach, detach or recover a worker session, send a task to an existing thread, or read thread health.

## Thread health (read-only)

`show --json` and `list --json` include `threadHealth: {failed: [threadId...], staleIdle: {threadId, idleMinutes} | null}`. `failed` lists attached threads whose turn failed or was interrupted; `staleIdle` is set when an attached thread has been idle (no working thread) longer than the project's `staleIdleMinutes` setting (default 45) without a task update, comment or evidence; it is never set for done or canceled tasks, for tasks in the project's review status, or while the task has an unanswered owner question (a task the owner tests has one). Use it to find stalled workers; it sends nothing to them.

## Send a task to an existing thread

Use `bb work-board dispatch ABC-12 --thread thr_existing` to send task context without creating a thread. Use exactly one of `--thread` or `--preset`. Busy threads receive the task in their queue; idle threads start a turn. Existing model, permission mode, and environment settings are preserved. Optional `--instructions "..."` adds task-specific instructions.

## Default screen

Settings → Work Board → General exposes the shared `defaultScreen`: `last-project-board` (default), `last-project-list`, `all`, or `active`. Change it through General, or with `bb plugin config work-board set startScreen <value>` (the `getBoardPreferences` / `setBoardPreferences` RPCs still work). The last selected project is remembered in this device's browser storage. The default applies when opening Tasks at its root; explicit project and task links keep their targets.

## Kanban in the side panel

On the Tasks page the project (and task) header's `Board | List` toggle switches the main area between the full-width board (the default) and the list. The native `Kanban` tab beside Browser and Terminal is independent and opens from the panel's tab strip. The tab follows the current project, including when viewing one of its tasks; all-tasks screens use the last selected or first available project. Board edits and task changes refresh both views through realtime.

## Default existing thread

The task detail's existing-thread control appears above the preset. In its picker, `Use this thread by default` remembers the selected thread for that tracker project on this device after a successful send. The main button then sends directly to that thread; its arrow opens the thread picker immediately, with `Clear default thread` inside that picker. Defaults are UI preferences and do not alter CLI dispatch: the CLI still requires exactly one explicit `--thread` or `--preset`.

When a task already has an attached thread, the primary existing-thread button becomes `Go to thread` and opens the first thread from the task’s live-first thread list without dispatching again. The arrow still opens the thread picker.

## Worker assignment recovery (0.7.2)

Every new/replacement worker must `bb work-board attach KEY`; the task can have several workers. `bb work-board threads KEY` reconciles actual BB thread state. Archived/deleted/missing workers are detached with an Activity history event. The remaining available worker receives notifications; if none remains, walk the latest worker's BB `parentThreadId` chain (not the task/epic parent) to the nearest available ancestor, up to the root. If that fallback is later archived, continue upward. The task becomes unassigned when no available ancestor remains. Cycles, missing ancestors and private side chats stop traversal. Transient lookup failures preserve associations. Manual detach preserves history and does not inherit a parent. Do not assume an old agent comment means its thread still owns the task. Detached workers are not restored by unarchive; attach explicitly again. History is stored in exported system comments; archive stays v6.


## Automatic session attachment

A session created directly in BB is attached to every unfinished agent card whose key appears anywhere in its title, within the matching linked BB project. Use complete keys (`Designer: ABC-12, ABC-15`) or compact same-prefix lists (`ABC-12+15`). Duplicate references do not create duplicate links; existing manual links are preserved. Missing/malformed keys are not guessed.



## Assignment and abandonment

Assign an existing session without dispatching with `bb work-board attach KEY --thread thr_ID`; remove responsibility with `detach`, inspect with `threads`. In the task UI, the thread chooser's **Only assign (no message)** choice performs the same operation without sending messages or changing workflow status. Multiple collaborators are supported and existing links remain intact. A live idle session is **Assigned**, an executing one is **Working**. Go to thread opens it; new-session dispatch is hidden while assigned. The project default dispatch thread is a preference, not an assignment. Creators/requesters and comment authors are not silently assigned.

Abandoned requires recorded work AND a confirmed lost assignment (archived/deleted/missing or explicitly detached), no remaining session, complete provider diagnostics, and an unfinished agent task. Comments alone never establish that a task was taken. Unknown provider state is not abandonment. Existing legacy cards without an assignment can be assigned explicitly; task comments are preserved.


## Sharing task context

The **Copy task link** button next to the card key copies a Markdown task link for pasting into any agent chat. Copying never dispatches, assigns, or changes task status.
Export v14 (0.28.0) adds optional per-project workflow policy, outcome evidence and deploy PR citations; imports retain v1–v13 compatibility. Older releases cannot read v14 exports.

Use `list --stale-status` to filter diagnostic warnings before pagination; `list --json` and `show --json` expose `staleStatusFlags`. Diagnostics use recorded state, not a fresh remote check. Record non-PR results explicitly with `comment KEY --kind outcome --body "Result"`. Existing done cards with ordinary non-system comments are grandfathered until a status change. Configure rules using `project update PREFIX --workflow-policy-file policy.json`; omitted fields reset to defaults, null disables the corresponding rule.

## Session roles

After a confirmed start, read `bb work-board show KEY --brief` to see your card role. Add `--role-guidance` to repeat assignment help and any project guidance. In `bb work-board threads KEY`, only verified live roleless attachments count as needing a role. Unavailable and unknown sessions are labeled separately.

A session attached to a card can hold one role on it (project roles: `bb work-board config get sessionRoles --project PREFIX`; seeded `lead`, `planner`, `critic`, `designer`, `executor`, `reader`, `qa`, `scout`). `bb work-board show KEY --json` carries `role` (a key or `null`) on each attached session, and `bb work-board threads KEY --role lead --json` returns the sessions holding exactly that role (the lead of a card). The role is an attachment fact: it does not say the session is running, and a removed key stays on the attachments that hold it until it is corrected.

A card has one current lead (role `lead`, `historicalLead` false); every other role can be held by several sessions on the same card at once (several critics or scouts, for example), and each session holds one role. Assigning another lead replaces it in the same write, and the replaced one stays as a former lead (`historicalLead: true`) and is told if its session is live. A lead whose session is archived, deleted or missing (or that was released from a closed card) is not lost: `threads` and `retiredLeads` in the JSON keep it as a former lead with the reason; it is not an attachment, a live worker or a destination. Read the card's lead with `threads KEY --role lead --json` and take the entry with `historicalLead` false, then check that its session is available. Spawn Gate sets the role it launched a session with when it attaches it (`attach KEY --thread THREAD --role ROLE` carries no authority from a CLI caller on its own). The project manager changes roles, attaches with a role and edits the list with a one-use authorization from the native tool `work_board_authorize_session_role_change` (`kind: catalog | attach | correct`; `threads set-role KEY --thread THREAD (--role ROLE | --clear) --authorization ID`, `config set sessionRoles JSON --project PREFIX --expected-revision N --authorization ID`); the owner uses the settings page and the card's role picker. Do not infer a role from a title, and do not treat the free-form `executorHolderRoles` labels as session roles.

An attached session can fill its own empty role with `work_board_set_card_session_role {key, role}`. It can take `lead` only when there is no current lead. The current lead can assign or change any attached session, or clear its role, with `{key, role, threadId}` (use `role: null` to clear). This includes handing over the lead role. The host identifies the caller; `threadId` selects only the target.

A lead can take the lead role on a card it split off itself, without a manager grant, with three native tools (a session that does not see them uses the owner's role picker on the card). `work_board_create_card_from_source {sourceKey, title, description?, requestId}` creates a card in the source card's tracker and, in the same write, records that this session created it as the source's current lead; `requestId` is a retry key, and the same id with the same text returns the same card. `work_board_claim_created_card_lead {key}` takes the empty lead slot of a card the caller created, while the caller still leads the open source card in the same term and the new card has never had a lead. `work_board_attach_created_card_child {key, threadId, role}` lets the current lead of such a card attach its own direct child with an active role other than `lead`; it looks up the child by id through the host's `threads.get` and refuses if the child is unavailable, does not have the caller as its parent, or is outside the tracker's linked bb project. The host names the caller; `threadId` names the child only. A card made any other way, a lead term that ended (a lead that returns starts a new term and cannot use the old record), an occupied or already used lead slot, a closed or archived source at claim time, a card moved to another tracker or touched by an import, and a full project active-card limit are all refused and write nothing. Every role set this way is logged on the card with the source card and the relationship id. The records are local and are not exported.
