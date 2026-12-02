# Work Board

English | [Русский](README.ru.md)

## Storage management (0.22.2)

Settings → Work Board → General → **Storage** shows database/WAL usage, free database pages, logical blob contents versus allocated filesystem blocks, old unreferenced files, and missing attachment files. Statistics load when the settings page opens; Clean up and Optimize storage run only when pressed. Storage is shared across projects.

Daily cleanup removes orphan activity claims/queue markers and PR snapshots with no surviving link, plus unreferenced managed blob files older than 24 hours and empty blob directories. It rechecks references before deletion and protects active uploads/imports, including long-running imports. Symlinks are never followed. Tasks, archived cards, comments/evidence, questions, dependencies, PR links/exclusions, observed-work history and accessible attachments are retained. Missing files are reported without deleting their metadata.

**Optimize storage** also shares identical immutable blobs using filesystem hard links, preserving every attachment ID/path/URL and exact contents, then rebuilds SQLite and truncates its WAL when readers permit. The operation can take time on large boards. Unsupported hard links leave originals intact and report skips. Fresh databases use incremental vacuum; older databases enable it after the first explicit optimization. Later daily cleanups return up to 256 free pages per sweep. Retained WAL allocation is limited to 4 MiB when SQLite can reset it after checkpoints; active readers or a transaction may temporarily require more. Live data still consumes space as the board grows; this is not a retention policy that deletes accessible history.

CLI: `bb work-board storage status --json`, `storage clean --json`, `storage optimize --json`. Actions return before/after usage, removed file/cache-row counts, shared duplicate count and warnings. Statistics count allocated blocks by unique inode; filesystem compression/clones can make these differ from device-wide free space. Current export format is v26. Maintenance only touches this plugin's database and managed blob directories, not external project exports, repository files, old installation releases, BB logs or backups.


## Task plan (0.56.0)

A task has one plan: a Markdown document with numbered versions, kept apart from comments. Agents put the implementation plan there instead of posting "Plan 1/6 … 6/6" comments, revise it in place, and the current text is always one command away.

```sh
bb work-board plan show ABC-12 [--section "Steps 1–4"] [--version N] [--json]
bb work-board plan set ABC-12 --file plan.md --base-version 0 --summary "Initial plan"
bb work-board plan edit ABC-12 --section "Steps 1–4" --file part.md --base-version 1 --summary "Narrow the steps"
bb work-board plan edit ABC-12 --find-file old.md --replace-file new.md --base-version 2 --summary "Fix a number"
bb work-board plan edit ABC-12 --edits-file edits.json --base-version 2 --summary "One revision round"   # 1-32 edits, one version
bb work-board plan restore ABC-12 --version 1 --base-version 3 --summary "Back to v1"
bb work-board plan log ABC-12          # versions: who, when, what, +/- lines
bb work-board plan diff ABC-12 [--from N] [--to M]
bb work-board plan submit ABC-12 --reviewer thr_example   # ready for review (owner only when the user asked to approve)
```

- Every write passes `--base-version N`, the version you read. If the plan has changed, the command refuses, names the current version and asks you to re-read with `plan show`, so nobody's edit is overwritten. The first version uses `--base-version 0`. `--summary` (up to 300 characters) says what changed.
- A section is a heading line plus its body up to the next heading of the same or a higher level (headings inside fenced code are ignored). Address it by the heading text, or by `Parent > Child` when the text repeats; a missing or ambiguous heading is refused with the list of headings. `plan edit --section` replaces the whole section including its heading, and an empty replacement deletes it. `--find-file` text must occur exactly once. A write that changes nothing is refused. `plan edit --edits-file edits.json` saves several edits as one version with one summary: the file is a UTF-8 JSON array of 1–32 objects (at most 512 KiB), each `{"op":"section","section":"Heading","body":"Markdown"}` or `{"op":"fragment","find":"Exact text","replace":"Markdown"}` with no other fields, and it is not combined with `--section`, `--find-file`, `--replace-file`, `--file` or `--body`. The edits apply in order to the evolving plan, so a later one may target text an earlier one wrote; if any edit is invalid, ambiguous or holds a secret, or the stale base or the freeze check refuses, nothing is saved, and the error names the edit (`Edit 2 of 3`). The version is stored as `replace` with the whole diff, the comment says `batch edit (N edits)`, and `--kind`, the freeze, state, review and scope-notice rules apply once. The same exists as RPC `saveTaskPlan` with `op: "batch"` and `edits`.
- A plan is at most 256 KB of UTF-8 and goes through the secret guard. Every version keeps its full text. The plan of an archived task is read-only.
- States: a new plan is `draft`; `plan submit` makes it `in_review`. Approve and request-changes decisions come from the reviewer (see **Plan review**); any new version returns the plan to `draft`.
- Every version, submit and state change writes a system comment on the task, for example `Plan v4 by <author>: <summary> · section "Steps 1–4" · +12 −4 lines`.
- `bb work-board show KEY` has a `Plan` line (`v4 · in_review · bb work-board plan show KEY`, or `-`); `show --with-plan` prints the plan after the description, and `show --json` has `plan` (`version`, `state`, `updatedAt`, `updatedBy`, plus `body` with `--with-plan`) or null.
- RPC: `getTaskPlan`, `listTaskPlanVersions`, `saveTaskPlan`, `diffTaskPlan`, `submitTaskPlan`, `setTaskPlanState` (`in_review | approved | changes_requested` only); the review RPC of 0.58.0 are listed under **Plan review**.
- Export **v18** stores the current plan and all its versions in the task record. Imports of v1–v17 work as before and leave local plans untouched; importing v18 over a different local plan needs `--overwrite`, which replaces the plan and its history.

## Task plan in the UI (0.57.0, polished in 0.57.1)

People read, compare and edit the plan without leaving the board.

- **Plan card.** The task detail has a **Plan** section between the description and **Current state**. Without a plan it says "No plan yet" and that agents create one with `bb work-board plan set`; **Write plan** opens the editor. With a plan it is a bordered card: the title with the state (draft, in review, changes requested, approved) next to it, the version and a **Copy link** icon on the right, the summary of the last version (two lines at most) and "Updated by … · time". The whole card opens the plan. The plan text is not repeated in the detail. The card refreshes live.
- **Plan tab.** **Open plan** opens a **Plan · ABC-12** tab in the side panel (in a thread and on the Work Board page; one tab per task). Without a side panel it opens the same view in the main area at `task/ABC-12/plan`.
  - The header has the task (click to open it) with the state next to it; on the right a compact version selector and icon buttons **Edit**, **History**, **Compare with previous** and a menu with **Copy Markdown**, **Copy link** and **Open task**. A muted line under the header says who saved the version on screen and when.
  - The plan is shown read-only with the same renderer as task descriptions, at a readable width. The table of contents lists the headings (not `#` lines inside code blocks), follows the reader while scrolling and jumps to a heading on click; it is a sticky rail to the right of the text in a wide panel and a collapsible list above the text in a narrow one.
  - **History** lists every version with author, time, operation, summary and +/− lines. Opening an older one shows it with a "Viewing v2 of v5 · Back to current" banner.
  - **Compare** shows a source diff of two versions (any pair, or a version and its previous): added and removed lines with changed words highlighted inside a revised line, and long unchanged runs folded.
  - A new version arrives live. While you read the current version it replaces the text; while you view an older version or edit, a "v6 is available · Show" notice appears instead and nothing moves under you.
- **Editing by a person.** **Edit** opens the exact Markdown source in a plain text area (no rich-text round trip, so diffs stay meaningful). A summary of the change is required (up to 300 characters). **Save** writes a new version with author "You" from the version you started on. If someone saved meanwhile, the editor says "The plan changed to vN while you were editing" and offers **Show the new version** (your text stays as a draft notice with **Copy my text** and **Continue editing**) or **Overwrite with mine**. Other refusals (no change, invalid, secret detected, archived task) are shown inline. An unsaved draft is kept per task while the app stays open. Archived tasks are read-only.
- **Links.** **Copy link** puts `[ABC-12 plan](/plugins/work-board/work-board/task/ABC-12/plan)` on the clipboard; in bb chat it opens the plan tab. **Copy Markdown** copies the source of the version on screen.

## Plan validator at submit

A project can opt in to checking the form of a plan before it goes to a reviewer. It is off unless the owner registers a validator for the tracker in the host-local file `~/.bb/work-board-plan-validators.json` (there is no CLI or RPC setter):

```json
{ "<tracker id>": { "project": "proj_example", "script": "checks/plan.py", "sha256": "<hex SHA-256 of the script bytes>" } }
```

`project` must be the bb project the tracker is linked to, and `script` a relative standalone Python script (standard library only) in that project's Project Instructions process clone. The script is trusted host code with the plugin account's access.

`submitTaskPlan` (CLI `plan submit`) and the owner's entry into review (`setTaskPlanState` to `in_review`) run it after the existing refusals and before any state change or reviewer delivery. Work Board resolves the clone with `source.get` (`sync: false`; it must be enabled, clean and fresh), pins the commit, reads the script straight from that commit's Git objects (`git ls-tree` must show one regular file at the path, then `git cat-file`; there is no checkout, so the shared clone's working tree, index and hooks are never touched, and a symlink or directory at the path is refused), checks the SHA-256 and runs the checked bytes with `python3 -I -S` in a clean temporary directory with a minimal environment, 60 s and 1 MB limits. Stdin is `{"version":1,"taskKey":"…","planVersion":N,"body":"…"}`; exit code 0 and one strict JSON object are required: `{"version":1,"ok":true}` or `{"version":1,"ok":false,"reasonCode":"snake_case","diagnostics":["…"]}` (1–20 diagnostics of 1–500 characters). A refusal and any execution failure come back as `plan_invalid` with bounded diagnostics, write nothing and wake no reviewer. If the plan, the project link, the registration or the pinned commit changes while the validator runs, the submit is refused as `plan_conflict` and must be repeated. A repeated state that changes nothing skips validation; a resend or a reassignment through submit does not. The registry is read on every submit. A missing file, or a valid JSON object with no entry for the tracker, means off. A file that cannot be read or is not a UTF-8 JSON object refuses every tracker's submit until it is fixed: without a readable map Work Board cannot tell which tracker opted in. A malformed entry (unknown field, unsafe script path, bad digest) refuses only its own tracker; other trackers' entries are never inspected.

## Plan review: notes, feedback, approval (0.58.0)

The owner reviews the current plan version in the Plan tab; the agent answers each note.

- **Notes.** Select text in the plan: a small toolbar offers **Comment** (an inline popover with a text area, **Add note** / **Cancel**) and **Remove** (creates a "remove this" note at once; an optional reason is asked in the list). The header button **Add general note** writes a note about the whole plan. A note stores the selected text with about 32 characters of context on each side and the nearest heading path (`Parent > Child`); it is not tied to a position, so it follows the passage through later versions. Notes are numbered per task (N1, N2 …) and have a state: **Draft** (only the owner sees it; it can be edited and deleted), **Sent**, **Addressed** (the agent replied with `--addressed`, shown as "addressed in vN" with the reply) and **Resolved**. On an addressed note the owner can **Resolve** or **Reopen**; reopening makes it a draft again so it goes out with the next batch.
- **Where they are.** Passages with an open note are highlighted in the text (CSS Custom Highlight API; the editor DOM is not changed, and engines without the API show no highlight but keep the list); clicking a note scrolls to its passage and flashes it. A note whose quote is no longer in the version on screen gets an **Unanchored** chip and keeps its original quote; nothing is highlighted in a wrong place. In a wide panel the right column has two tabs, **Contents** and **Notes (n)**; in a narrow one a collapsible **Notes (n)** section sits above the text, like Contents. Older versions and compare mode show notes read-only and offer no selection toolbar.
- **Send feedback (N).** Sends every draft note to the agent in one message and moves the plan to **Changes requested** (the task log says `Plan v1: changes requested by You · 3 notes`). The message goes to the thread of the newest agent-written plan version, else to the thread a question answer would go to; it lists the notes in plan order (placed ones by position, then unanchored ones, then general ones), each with its section, quote and text, and tells the agent how to edit the plan and reply. If the agent cannot be reached the notes stay sent and the page says "Saved, but the agent could not be notified".
- **Approve.** Opens a confirmation with an optional note and sets the plan to **Approved**; the agent gets "plan vN approved by the owner … start the work as planned". It is disabled while the plan is approved or draft notes are unsent (the tooltip says which). Any new plan version returns an approved plan to draft.
- **Plan card.** Next to "Updated by …" the card counts "2 open notes" (sent, not yet answered), "1 draft" and "1 addressed".
- **CLI for agents.** `bb work-board plan notes KEY [--all] [--json]` prints the sent, unanswered notes in the format of the message (`--all`: every note with state and reply); `plan reply KEY N1 --body TEXT [--addressed]` answers a note; `plan show` and `show` add `· 2 open notes`; `plan submit` lists notes that are still unanswered but does not refuse.
- **Data.** Notes are kept across plan versions (each remembers the version it was made on) and are exported in format **v19**; imports of v1–v18 work and leave local notes untouched, and importing v19 over different local notes needs `--overwrite`. RPC: `listPlanNotes`, `createPlanNote`, `updatePlanNote`, `deletePlanNote`, `setPlanNoteState`, `replyPlanNote`, `sendPlanFeedback`, `approvePlan`.

### Reviewer threads, planning modes and the status gate (0.59.0)

A plan needs an approval before work starts. The author names the approver when submitting: `plan submit KEY --reviewer owner|thr_x` (owner only when the user asked to approve the plan; otherwise a reviewer thread on a stronger model). The flag is required on the first submit; later it defaults to the reviewer of the latest attempt, and another `--reviewer` takes the review over (one system line, then a wake). Work Board wakes the reviewer thread itself (`KEY · plan vN submitted for your review`, with the commands and, on a resubmission, the diff range and the number of blocking notes); a failed wake is retried by repeating `plan submit`, and an archived reviewer gets the `bb thread unarchive` hint, a deleted one the reassign hint. A thread that wrote the plan cannot review it.

- **A review is bound to one version.** Saving a new version, even during a review, returns the plan to `draft`; `plan submit` accepts only `draft`, so a plan with changes requested needs a new version first.
- **Reviewer commands (CLI, from the reviewer thread only).** `plan note KEY --version N --body TEXT [--quote TEXT [--section HEADING]] [--kind comment|remove|general]` (the quote must occur exactly once in the section or the plan; the anchor is the UI's own), `plan feedback`, `plan dismiss N1 …`, `plan resolve N1 …`, `plan reopen N1 …` and `plan approve [--note TEXT]`, each with `--version N`, the version the reviewer read. The call is refused unless the caller is the assigned reviewer, the plan is `in_review` and `N` is the submitted version. `plan approve` is refused while any reviewer-thread note is a draft or unresolved (convergence). `plan reviews KEY [--json]` lists the review attempts. The owner can approve or request changes on any plan in the UI; drafts are scoped per author, so a reviewer's drafts never block the owner.
- **Results go to the waiting author:** the thread that submitted the current attempt gets the actionable message; the author of the decided version gets an informational copy (an archived thread is replaced by its parent). The CLI and the owner UI report each recipient and name any thread that was not reached.
- **Planning is a per-project setting,** `off` (default) | `optional` | `required`, changed only by the owner in the Planning section of the project settings. Off hides the Plan UI, refuses plan commands and lifts every gate (the data is kept). Optional is plans, review and an advisory (`Plan vN is draft (not approved): …`, shown by `show`, in seed prompts and when attaching a thread). Required also refuses moving a non-epic card into the work zone, or creating it there, until its plan is approved. The work zone is the statuses the owner marked "only with an approved plan" in the status editor (chips in the Planning section, never canceled; the first switch to required prefills In progress and every later status, and nothing refills the flags afterwards; agents and `--statuses-file` never change a flag, and imports keep an existing project's flags). `project show` and `config get planning` list the marked statuses; delegation and git sync skip the move instead of failing, and executors get one notice when an approved plan of a card in progress changes. Projects that already had a plan start as `optional`.
- **Data.** Export format **v20** carries the reviewer, note authors, the review history, the planning setting (with when it last changed and what it was before) and the status flags; imports of v1–v19 read a missing reviewer as the owner, never change an existing project's planning, and infer `optional` for a fresh project with plans.
- Authors and actors that are threads show as clickable thread chips throughout the UI.

### Review pause on an open decision, and the Planning status (0.62.0)

- **A review pauses while the owner has an open decision.** An open decision is an unanswered question of kind `decision` (a missing kind reads as one; `check` questions never pause). The pause is derived from the live questions, never stored: `plan show`, `plan reviews`, `show` (`plan.review.paused` in `--json`) and the Plan tab say "Waiting for the owner's decision". While it lasts, `plan submit` (and returning a plan to review in the app) is refused, and a reviewer's `plan approve` and `plan feedback` are refused; notes, dismissals and the owner's own decisions are not blocked.
- **One wake per transition.** When the open-decision count goes 0 → 1 or more, the current reviewer thread is told the review is paused; when it goes back to 0 it is told to read the decisions and judge whether the plan still holds, and the author gets an informational copy. A resume is sent only while the same review attempt is still current. An owner review has no thread to wake. A failed wake is a separate line in the `question` command output; the question is saved either way.
- **Planning status.** Turning planning on settles a `Planning` status between Todo and In progress (an existing one with the id `planning`, or the name Planning, is used instead; nothing is inserted when either is taken by a status that cannot serve, the list is full or In progress is missing). It is `workflowPolicy.planningStatus`, valid only while it is listed, not closed, not another workflow role and not marked "only with an approved plan". The first plan version moves a Backlog or Todo card there in the same write (`plan set` prints `EXA-1 moved to Planning`); delegation treats it like Todo, and it counts as active work for `no_active_thread`. The manager-attention pilot set is unchanged. Turning planning off leaves the status in place.

### Plan debt (0.70.0)

- **What it is.** A card has plan debt when its project requires planning, it is not an epic, not archived and not closed (Done, the configured done status, canceled), it is in the work zone, and its plan is missing or not approved (a card already in progress when planning became required, a plan that left approval, a status marked later). Nothing blocks the card; it just has to catch up. Episodes are recorded at the committed change (start, end), and the install backfills existing debt with the install time as its start.
- **Where it shows.** A `plan-debt` advisory (`Plan debt since …: plan v2 is draft. Submit it for review: bb work-board plan submit KEY --reviewer …`) in `show`, `list --json` and the card, and `planDebt` in `show --json` (`since`, `planVersion`, `planState`, and the reminders still owed with their state). `bb work-board list --plan-debt` lists the cards with debt (the same `planDebt` filter on the `listTasks` RPC).
- **Reminders.** Work Board reminds the card's active executor when an owner decision is answered on the card, when a PR link is confirmed (the `pr link` result also carries a `note`) and after 24 h in debt. An unsent reminder (`pending` or `failed`) stays only while its destination is still the card's executor. Each reminder is a durable outbox row with its own receipt. A definite failure is retried on the next 10-minute scan. Work Board checks for delivery of `sending` and `unknown` rows before taking further action. The rows stop when the debt ends, and a new episode can remind again.

## Work queue per executor thread

An executor thread has one ordered queue of cards per project. The first card is current; the others read "Queued #N". Nothing orders it by itself: the executor (its own queue), the project's manager (any queue of that project) and the owner (the app) do.

- CLI: `bb work-board queue list [--thread thr_…] [--project P] [--json]`, `queue add KEY --thread thr_… [--position N]`, `queue move KEY --position N`, `queue remove KEY`.
- A queued card stays in its pre-work status (Backlog, Todo or the planning status) and is not flagged by stale-status. Only the current card may be in work, so moving a waiting card into work is refused with its place; an automatic move (PR automation, review gate) takes it out of the queue instead.
- When the current card is closed or reaches the review status, the next card is promoted in the same write. Nobody is messaged by the promotion, and nothing is started, moved or dispatched: the executor is not told its next card. The project's manager is reminded instead and starts the card by hand (below). A next-card notice an older version left `pending` or `failed` is retired once at startup (its attempts are set to the cap, so it is never sent); nothing is deleted and no new notice row is written.
- **The reminder.** The queue's first card can start when it has not started, every predecessor is Done and it has no active scheduled start. After the previous card left, or when a startable card is queued first into an empty queue, the project's live manager gets one message per card per stay: "EXA-2 · <title> is next in <session>'s queue and can start: EXA-1 reached review and its predecessors are Done. Start it with: `bb work-board start EXA-2`, or from the card." (the previous-card part is omitted for a card queued into an empty queue). There is no capacity condition: the session already exists and bb holds its turn when the host is full. It uses the start queue's reminder rows, manager-only delivery, cancel-before-send and waiting lines. The stay is the card's `add` change in that queue: a reorder keeps it (a card that was reminded, lost the first place and came back is not reminded again), remove and re-add starts a new one, and a reminder canceled before delivery does not count. It is looked at again on every queue change, every status change in the project, a scheduled start's cancel, launch or resolution, and in the per-minute sweep.
- **Start it.** `bb work-board start EXA-2`, RPC `startNow {launch: {kind: "thread"}}` or the Start now icon in the card's Queue section sends the card to that session through the existing-thread dispatch (the seed prompt, `queue-if-active`) and moves it to In Progress, unless its plan is not approved. It refuses a card that is not first (`EXA-2 is queued #2 for thr_…; bring it to the front first`), has an unfinished predecessor, is closed or archived, is already in work or has an active scheduled start, and an executor that is archived, deleted or stopping. `--agent` and builder arguments are refused: the session exists. The start is recorded in the table `queue_starts` before the send: one live start per card and stay, and at most one in flight (`sending` or `unknown`) per card in any stay, so removing and re-adding the card cannot open a second send. The row becomes `sent` and the card moves in one transaction, only after a confirmed delivery. A definite failure (the thread is gone, or the send is rejected before delivery) is `failed` and a new start may try again. An uncertain outcome (a send whose delivery is unknown, or a restart while `sending`) is `unknown`: it is never sent again by itself, the per-minute sweep looks for its marker in the session (one match makes it `sent`), a card comment says so after an hour, and `bb work-board start EXA-2 --resolve sent|not-sent` answers it (`not-sent` allows a new start). A late confirmation moves the card to In Progress only while it is still open, in the same project, in a pre-work status and not queued elsewhere; otherwise only the row is recorded and a card comment says "the earlier start to <session> was confirmed late; check that session".
- **Scheduled starts of queued cards.** Setting or changing a scheduled start on a card that is in an executor queue or the start queue is for the project's manager and the owner only (a schedule set before queuing stays). While it waits the card says "scheduled for <time>: it starts in a new session then", no reminder is sent and a manual start is refused until it is canceled. At its time it launches as today, the card leaves its queue with cause `scheduled`, the executor is not messaged and the next card, if startable, gets its reminder. A manual start and a scheduled start exclude each other: scheduling is refused while a start to a session is `sending`, `unknown` or `sent` in the card's current stay, and a due scheduled start is not claimed while one is `sending` or `unknown`.
- **Waiting lines.** Executor-queue entries carry `waiting: { reason, detail }` like start-queue entries, without capacity: `blocked`, `scheduled`, `behind_head` and the reminder states (`ready`, `reminding`, `reminded`, `reminder_failed`, `reminder_unconfirmed`, `reminder_on_card`, `no_manager`, `no_live_manager`). The current card has none.
- **Repeating reminders while idle.** Off by default: the manager is reminded once per card and stay, as above. A project that sets `queueReminderRepeat` to `true` (`bb work-board config set queueReminderRepeat true --project P`, or Settings, Manager) is reminded by one digest instead of per-stay reminders. The digest lists every ready card and is queued to the live manager, never steered in: the first card of each executor queue that can start, and the start queue's first card that nothing holds when the host has confirmed room (an unreadable capacity leaves it out). While no session is working in the project, it repeats every `queueReminderIntervalMinutes` (30 to 1440, default 120), counted from the last confirmed reminder; adding or removing ready cards changes the next digest, never the pause. A card held on purpose stays out: blocked, scheduled, paused, or with an open question for the owner. A held card at the front of an executor queue holds that queue. "Working" means an attached worker session that is executing, read from the card activity of the project's open cards (In Progress alone is not work; queued, idle, waiting-for-owner and review-only sessions are not work). A read that cannot be completed is unknown: it neither sends a reminder nor ends the idle period. Work starting, or no ready card, ends the period, and the next idle period reminds again on its next sweep. A digest not yet read by the manager is withdrawn when it stops being true. Each reminder is logged with its cause (`initial_idle_ready` or `interval_elapsed`), the ready keys and its outcome, and is kept in the project's local state; turning the repeat on retires per-stay reminders not yet written. `bb work-board queue idle-hours --project P [--days N] [--json]` shows, per UTC day, the hours a ready queue head waited with no work going on (the project once, and each queue's head) and the reminders sent; only whole minutes between two consecutive confirmed observations count, and a gap, a restart or an unreadable read charges nothing. A digest still queued behind a running turn holds the next one back until its row is seen gone (an unreadable queue keeps the hold and logs a bounded warning), is written for one idle period only, and counts as having reminded its stays only when the manager's turn took it, so turning the repeat off before it is read leaves the default reminder to follow. This is local working state: it is not exported and an import does not change it.
- **Reminders while a not-started card is worked on.** Off by default. `bb work-board config set workingNotStartedMode measure|remind --project P` (`off` leaves the project out) turns it on for one project: `measure` records the metrics below only, `remind` also queues the reminder. A card in a not-started status (Backlog and Todo by default; planning, work statuses and closed cards never) that an attached session has worked on for 10 minutes in a row (same card, recipient and turn; any unreadable read, interruption or sampling gap restarts the count, a move during it sends nothing) makes Work Board queue one message to that session, never steered and never copied to the manager. It names and links the card and its status and leaves the status to the session. Two cases, decided from stored data only (attachment origin and preset, queue head, recorded launch, the structured first work brief, the thread and plan-review links), never from a session title: an executor verified as working this very card (its turn is focused on the card, or it has no focus and the card is its only assigned one; the manager is never an executor) is asked to set the status that fits; a Parent thread link that makes the card show Working without such proof is asked to set the status if it works on the card, or to detach the link. A parent link never counts as work on the card, a reviewer, helper or competing worker session suppresses the parent case, and a verified executor takes priority. A card is reminded at most once per 60 minutes from the confirmed enqueue, never while an earlier reminder is unread or unconfirmed, and a parent link once per attachment and status stay; a queued reminder is withdrawn when the card moved or was archived, the recipient or link changed, or the setting left `remind`, but not because a turn ended. Each reminder is logged and kept locally with its cause `working_not_started`, the card, status, recipient and outcome. `bb work-board working-not-started report --project P [--days N] [--json]` shows per UTC day the distinct cards and observed card-hours (executor work and inherited parent links apart), reminders queued, delivered (its recipient's turn admitted it) and withdrawn (removed or found gone unread: not delivered, no credit, the cooldown still runs from the enqueue), how many delivered ones were followed by a move out of not-started (or a detach) within 60 minutes of delivery (an association, not a cause), and the sampling coverage. Each sweep reads up to 100 cards: open stays first (up to 70, oldest first, so each is read well inside the 150 s gap) and at least 30 slots for the cards sampled longest ago, so idle cards and new candidates keep rotating; with more than 70 stays open at once, those not reached restart their grace. Only time between consecutive qualifying observations counts; gaps, restarts and unreadable reads add nothing. This is local working state: it is not exported and an import does not change it.
- Every queue change and mode change is logged (who, which card, old and new position).
- `show --json` and the card metadata carry an optional `queue: { kind, threadId, position, waiting? }` (`kind` is `executor` or `start`; `threadId` is null for the start queue). The queue is not part of an archive export.
- `queueMode` (`off` or `on`; default `on`) is the owner's, in the project settings. Every executor thread can have a queue; `off` refuses new queue entries in that project.

## Project start queue

Each project has one start queue of cards that wait to be started, in order. It has no executor and nothing in it launches by itself: it shows the order, reminds the manager once, and a card is started by hand with Start now or by a scheduled start. (An executor's queue behaves the same way: see above.)

- **Who and what.** The project's manager and the owner add, move and remove cards (`queue add KEY --start [--position N]`, `queue move`, `queue remove`, `queue list --start --project P [--json]`); any other agent is refused. An open card without a verified live executor can wait here, including when a successor needs to start on a card already in work. Each card can join one queue. A verified live executor attachment removes the card with cause `started`; closing, archiving, deleting or moving it to another project removes it as in an executor queue. Leaving sends no next-card notice.
- **The head.** The first card whose predecessors are all Done (a canceled or reopened predecessor still blocks) and that has no active scheduled start. The others keep their place and say why they wait: `blocked by EXA-1 (In Progress)`, `scheduled for …`, `waiting behind EXA-1`.
- **Capacity.** One function decides it for the project's bb project: its default source host, that host's effective limit from `bb concurrency-limit status`, and its active threads from `bb thread count --status active --host <host>`. `free` while active threads are below the limit, `full` otherwise (pending threads are not counted), `unknown` when a read fails or the host or limit is missing. The server's bb CLI runs without a shell with a 10-second timeout, and the answers are cached for 60 seconds: the project's host once per project, the host's room once per host, so projects on one machine share a read. Concurrent callers share one read, and a failed read is not kept: the next call reads again. Only a project whose start queue has a head is read.
- **The reminder.** A per-minute sweep (and every queue or status change) looks at the head. When capacity is `free`, the project's manager gets one message: the card is next, its predecessors are Done and the host has room (`5/8 running`), with the exact command and the project's default arguments it would run (`bb work-board start EXA-1 -- --card EXA-1 --role impl`; in a project without Spawn Gate's Script mode `bb work-board start EXA-1 --agent provider/model`), so they can be checked first. The queue stores no launch arguments: they come only at start (`-- <args>`, else the default `scheduledStartArgs`). `full` sends nothing and is read again each minute. `unknown` waits and sends only after 15 minutes in a row, worded as an unreadable capacity so a broken read cannot stall the queue silently. One reminder per card per stay in the queue: a reorder keeps the stay, leaving and being added back starts a new one. A reminder that is no longer true right before the send (the card left, was blocked or scheduled, or is no longer the head) is canceled and never sent. The reminder goes to the manager thread itself and never to an ancestor of an archived one. With no manager set nothing is written and the card says "No manager to remind"; with a manager that is archived or gone it is written once as a card comment ("No live thread could be told"). The head's waiting line says what became of it: "reminder being sent", "reminder not delivered: <error>, retrying", "the manager was reminded <time>", "reminder sent, delivery unconfirmed" or "no live manager; written on the card".
- **Start now.** `bb work-board start KEY [--agent provider/model [--reasoning L] [--permission M]] [-- <builder args>]`, RPC `startNow {taskId, launch, actor}`, or the Start now icon in the card's Start section (the Start later form without the time). It refuses a closed or archived card, one with unfinished predecessors and one with an active scheduled start; validates the launch first (Spawn Gate's dry run, or the agent catalog), then inserts a start due now already `launching` and runs it through the scheduled-start launch path, so the outcomes are `launched`, `refused` or `unknown` and an `unknown` one is resolved with `schedule resolve`. A second Start now, or one racing a scheduled start, fails on the unique active start. It never retries by itself: a pace, provider-not-ready or parent-not-ready refusal, or an unreadable policy after the claim, ends it as `refused` "not now: …" with no comment and no notice, and only a new Start now tries again. It does not check capacity: bb holds the turn when the host is full.
- **Where it shows.** A chip "Start #N" on the board and list, and the card's Queue section: the place, why it waits (the head also carries the capacity and when it was read, refreshed every minute while open), and Move up, Move down and Remove. In JSON the entries carry `kind: "start"`, `threadId: null` and `waiting: { reason, detail, readAt? }`.
- It is runtime state of this machine: not part of an archive export, and the export version is unchanged. The migration appends the table `task_start_reminders` and the column `scheduled_starts.manual`; the executor-queue start adds the table `queue_starts`.

## Scheduled start of a card

A card can carry one scheduled start: a time and how its session launches. At that time Work Board starts the session itself, so nothing is sent to a session before it exists. Use it for night runs or when capacity is short.

- CLI: `bb work-board schedule KEY --at <time> (--gate [-- <builder args>] | --agent <provider>/<model> [--reasoning L] [--permission M] | --preset <name>) [--brief-file F]`, `schedule show|change|cancel|resolve KEY`, `schedule log [KEY] [--project P] [--json]`, and `create … --start-at <time> (--start-gate [-- <args>] | --start-agent <provider>/<model> | --start-preset <name>)`. `--at` is an ISO time with an offset or `+30m`, `+2h`, `+1d`, at least 2 minutes ahead. In the app, the task page and the side panel carry Queue and Start as their own sections between Sessions and Paused: Start shows the time and the agent (provider icon, model, reasoning; "Spawn Gate" in a Spawn Gate project) in two lines, with the Edit and Cancel icons in its header (the clock icon when empty), and the Start later form (here and in the New task dialog) has no hint texts: the time, then Spawn Gate arguments in a Spawn Gate project or otherwise the host's model menu, the permissions and a "+ Brief" field; the form fits a narrow side panel; the board and the list show a "Scheduled 02:00" chip.
- **How it launches.** In a project whose bb project has Spawn Gate in Script mode, through Spawn Gate's `start` with the stored builder arguments (the admission, the pace check and the provider rules still apply); the arguments run as a dry run when they are scheduled or changed, so a builder refusal comes back at once with its reason code. Otherwise through Work Board's own spawn, with an agent preset or with a provider, model, reasoning level and permission mode of the caller's choice in the project's default environment (`--agent`; the model is checked against the card project's live catalog when it is scheduled, changed or checked, not again at launch). The mode is read from Spawn Gate's project settings and read again at launch: a read failure never falls back to a preset, and a mode that changed after scheduling is refused. The per-project setting `scheduledStartArgs` (default `--card {key} --role impl`, `{key}` is the card key) holds the builder arguments a start form and a bare `--gate` use. Set it with `bb work-board config set scheduledStartArgs --project P -- --card {key} --role impl` (everything after `--` is the value, so it need not read as an option), or give the value as one JSON string.
- **Timer.** A per-minute Work Board sweep (and one pass at startup) claims the due starts, one at a time. The schedule lives in Work Board's database, so a restart keeps it. A cancel or a change loses against a claim that already committed and is refused with "the launch is already in progress".
- **Outcome.** A definite success is `launched` and the thread joins the card. A definite refusal (builder, pace, provider, parent, project, missing preset or environment) is `refused`. Anything else (a lost answer, a failed spawn call) is `unknown`: a session may exist, it is never launched again by itself, a preset start is found again by the marker in its first prompt after a restart, and a Spawn Gate start is resolved by hand with `schedule resolve`. A new schedule on the card waits for that answer. `refused` and `unknown` are written on the card, and the setter, else its nearest live parent, else the project's manager is told once (at-most-once delivery shared with the pause expiry notice).
- **History.** Every schedule, change, cancel, launch, refusal and resolution is a log row (`schedule log`, RPC `listScheduledStartLog`, 90 days) and a system comment on the card.
- `show --json` and the card metadata carry an optional `scheduledStart: { at, mode, state, setter, agent?, threadId?, error? }`. Schedules are this machine's runtime state like held answers: neither an archive export nor the Git snapshot carries them, and the export version is unchanged.

## Manager attention: stale-status notices

Work Board watches for cards whose status looks stale and shows them on the board. Only a linked PR closed without merging, which is a blocker, is sent to the manager thread (one batched message); the other states reach nobody but the card's own session through the automatic-pause reminder. The notices are **off** for every project until the owner turns it on in the **Manager** section of the project settings (**Stale-status notices**).

- **What is sent.** Only the last of these stale states reaches the manager: a pull request closed without merging. `no_active_thread`, `no_open_pr` and `pr_state_unavailable` are still observed and shown on the board and the card, but are never sent to the manager (a session that failed already reaches its parent through bb's own failure notification). At startup, items of those signals that an older version had put in an attempt that is `claimed` but not yet sending are withdrawn; an attempt already `sending` or `unknown` is left to the existing recovery. The **Stale-status notices** switch keeps its key, its RPC and its meaning (detection and the manager batch on or off); its hint reads "Only a PR closed without merging reaches the manager; the other stale states show on the board." A card is stale when it is In progress with no working session; In review with no open pull request and none merged in the last 2 hours; In testing with no open or merged pull request; In review or In testing when Work Board cannot read the pull request's state from GitHub; or in any of these statuses or Bugfix with a pull request closed without merging. Archived cards, cards waiting on an unfinished blocker and epics labelled `ongoing` are skipped. A problem must last 10 minutes before it is sent; the problems that come due together go out as one `Stale status` message (kind `stale-status`). While notices stay on, each problem is reported once, and again only if it clears and comes back.
- **To whom.** The manager thread chosen in the same section (`config get manager`), and nobody else: a message goes to that thread or nowhere. Picking a thread saves it at once; replacing or clearing a set manager first asks for confirmation, showing the old and the new name. The settings show a warning that names the cause when the manager cannot receive (none chosen, deleted, archived, stopping, a side chat, or could not be verified). While notices are on and the manager is unusable nothing is sent: the open problems wait, and a usable manager resumes delivery.
- **On and Off.** Turning notices on needs a linked BB project, no other Work Board project linked to it, and a usable manager; it takes effect at once and starts a fresh observation, so every card gets its 10 minutes again. Turning them off stops new messages at once; while a message is still being sent the section shows **Switching off** until it settles. Turning notices off and on starts over. By convention only the owner changes the switch (`updateAttentionMode` with `off` or `live`; `config get attentionMode` reads it); the CLI and `config set` refuse it, and the platform cannot tell the app from an agent calling the RPC, so a change is recorded (time and previous value) and logged rather than enforced. While notices are on or switching off, the project's BB project link is frozen (a restore from a snapshot included) and the project cannot be deleted.
- **Receipts.** Every send is an attempt with a batch marker and a proven outcome: `appended` (merged into the manager's queued message), `queued`, `inline` (accepted-input event seen), or `failed`/`unknown`. An `unknown` attempt is never resent by itself: the settings list it under **Notices with an unknown outcome** with **Accept the loss**, and with **Send again** while notices are on and the notice still has a card to send. A late receipt is still recorded, and an unknown attempt does not hold a switch-off.
- **Repository check reports.** While notices are on, the repository checks runner drops the script's `ACTION stale-status` lines from the findings it shows (the summary action count is lowered to match, and an exit 1 with nothing else left is a quiet run), so the board and the status do not say it twice.
- **Local only.** The switch, the ledger and the manager setting are never exported, and an import never changes them.

### Automatic card alerts

Work Board sends executor reminders and automatic plan alerts to one provable executor per card. Same-card descendants and reviewers keep their attachments. Assignment records, independent manual attachments and same-card ancestry establish who holds the card.

For projects that launch independent workers outside Work Board, set the role labels that identify their card holders with `bb work-board config set executorHolderRoles '["worker","specialist"]' --project EXA`. With the setting empty, a title-discovered worker needs assignment or ancestry evidence. With roles configured, Work Board uses the role on the first line of the card-scoped initial brief, then the role after the card key in the title if the brief has none. It sends only when one executor qualifies.

An executor reminder already in the queue is checked again before delivery. A reminder whose recipient cannot be verified waits on its own. In a dispatch that also carries other input, Work Board withdraws its unverifiable reminder so the other input can proceed.

### Notices for failed sessions

The dispatch gate checks for stale notices first. Before a start-turn attempt carrying only Work Board input on a failed session, it reads the session's queue. A listed retry counts even when it is due. Exhausted and superseded retries are excluded. A blocked notice stays queued without ending card pauses. It is checked again after the known retry time or with a fallback of one to fifteen minutes. Queue events and session recovery can prompt an earlier check.

An unreadable queue leaves a visible verification wait with checks every 60 seconds. The wait has no age limit and is re-evaluated after a restart. A successful read with no booked retry lets the notice proceed through normal admission. Editable notices can still merge, and a delivery that needs its own receipt keeps a separate row. At the first confirmed hold of a failure episode, Work Board sends one line to the eligible parent. Idle Compact mirrors the recovery predicate so a held notice preserves the failure mark.

## Repository checks (0.64.0)

Work Board can run a project's repository check script on an interval and deliver its findings to the manager thread. **It is off for every project.** Nothing runs until the owner enables it, and only one Work Board project may run the checks of a BB project.

- **Settings** (per tracker, `bb work-board config get|set checks.KEY --project PREFIX`, and the **Repository checks** section of the project settings): `checks.enabled` (default off; **owner-only**: `config set` refuses it, only the settings UI changes it, and every change is logged with its time and previous value). This is a convention, exactly like the planning mode: the platform cannot authenticate the owner, so the guard is the one write path, the UI's `updateChecksEnabled` on the app's tasks RPC (not discoverable by agents, like `updateProject`), plus the audit log; agents never change it, `checks.remote`, `checks.branch`, `checks.script` (repository-relative, no `..`), `checks.args` (a JSON array of at most 100 strings; every `{manager}` becomes the manager thread id), `checks.intervalMinutes` (1–1440, default 10), `checks.timeoutSeconds` (1–300, default 300) and `checks.snapshots`. Fields are set one at a time from the CLI and validated at once; in the settings the fields save as you edit: a field saves when it loses focus (including when focus moves to another field of the card) and 800 ms after typing stops. The script fields depend on each other, so every save sends all changed fields that parse (`checks.configPatch`): the server validates them together and writes all or nothing. A field that does not parse locally (arguments that are not a JSON array, an interval or timeout that is not a whole number in range) is not sent: it keeps its draft and shows its error, while the other changed fields are sent. A refused write keeps every draft and shows **Failed** with **Retry** (and **Discard changes** to drop the drafts); the next edit or Retry sends the latest drafts. Writes go one at a time: edits made during a write are sent in one follow-up, and a write clears only the drafts that still equal what it sent. Drafts live outside the page: leaving the settings sends them (and a follow-up still goes out with the page closed), and a draft that was invalid or refused is shown again, with its error and Retry, when you come back. Closing the window or reloading while a draft is unsaved asks the browser to confirm; the send on hiding the page is best effort. Unsaved edits do not lock the **Run repository checks** switch, and **Snapshots** is a switch that saves at once; while the runner is off, omitted fields are a draft, and enabling needs a complete, valid configuration (checked again before every run). Global native settings: `checksBbCli` (absolute path of `bb`) and `checksRuntimePath` (PATH entries for the script); `bb plugin config work-board`, or the collapsed **Runner paths (all projects)** block of the Repository checks card, whose fields save when they lose focus or on Enter (an invalid `bb` path is shown and not sent). Each write names the stored value it was edited from (`globalSettings.set` `expected`); a value changed elsewhere meanwhile is refused and shown with **Reload**, which rereads the stored values (`globalSettings.get`). A field is disabled while its own write or Reload is in flight. Writes from the settings page cannot overwrite each other or a change made in another window; a `bb plugin config set` made at the same instant may be overwritten.
- **Manager and repository.** The manager is the **Manager** section's manager setting, read as is (no fallbacks); with none set no new run starts. Checks fetch from the linked BB project's Git remote by default. To fetch the script from another repository, set `bb work-board config set checks.remote git@example.com:owner/process.git --project EXA`. Use an HTTPS URL without userinfo, an SSH URL with an optional username, or `user@host:path`. Omit passwords, queries and fragments. Clear the override with `bb work-board config set checks.remote null --project EXA`. The tracker keeps a private checkout under the plugin data directory: each tick fetches the branch with depth 1, checks out `FETCH_HEAD` detached with force, and cleans untracked and ignored files, with prompts and hooks off and 60 s per Git operation (a timed-out fetch is killed with its process group and only its own `shallow.lock` is removed). A failed refresh skips the run and backs off (doubling, at most one hour or the interval if longer).
- **Script.** Run in the checkout, `.py` through `python3`, anything else directly (executable). HOME and authentication are inherited; PATH is the server's, or `checksRuntimePath` when set, with the directory of the `bb` in use (`checksBbCli`, else the inherited `BB_CLI`) in front so bare `bb` and `BB_CLI` agree. The script gets `BB_PROJECT_ID`, `BB_THREAD_ID` (the manager), `BB_CLI`, and always `BB_CHECKS_COMMITTED_STATE` and `BB_CHECKS_CANDIDATE_SNAPSHOT`; with snapshots on it also gets `--committed-state` and `--candidate-snapshot`. Output (UTF-8, at most 1 MB) is made of `ACTION [kind]`, `ANSWER`, `WAIT`, `STATE` lines, an optional `checks: N threads, N cards checked, N actions` summary line and diagnostics; the variable names and summary prefix of older scripts still work; exit 0 quiet or baseline, 1 findings (shown in the status, not sent), 2 or more failure (sent once per episode). A timeout is exit 2.
- **What is sent.** Only a failed run reaches the manager: exit 2 or higher, a timeout or an unreadable root, once per failure episode. The episode ends with the next run that exits 0 or 1, and a new failure starts a new one; a repeat of the same failure inside an episode sends nothing, and a different manager starts its own. Findings (exit 1, including new or changed ones and archived-worktree lines) are written to the checks status only: the settings card and `bb work-board checks status` show them as **Findings**, and nothing is sent. The reminder path and the 24-hour data wait were removed: `checks.reminderHours` stays readable for compatibility and has no effect. At startup a report an older version staged for findings (exit below 2) and never sent is not sent: its text moves into the status as the findings; one with an attempt or notice that is `sending` or `unknown` is left to the existing recovery, and a failed run's report is kept. A failure report carries only the failure and its diagnostics: no finding line (`ACTION`, `ANSWER`, `WAIT`, `STATE`, the summary, archived worktrees) is ever in it, and they and their `reportedWorktrees` history stay in the status. It names the failing step and its error, so the same failure gives the same text.
- **ALERT lines.** The one kind of finding the manager still gets, limited to four kinds. A script line `ALERT <kind> <text>`: `<kind>` is `ready`, `blocker`, `failed` or `owner` (READY, a blocker, a failed session, waiting on the owner), and `<text>` is 1 to 500 characters naming the card or thread, for example `ALERT failed EXA-1 lead @thread:thr_example failed: <reason>`. An ALERT line with any other kind or no text is not sent and stays in the status findings marked "unknown alert kind". The key is `<kind> <trimmed text>`: a key present in a run and not in the previous run opens an episode in the durable alert outbox in the checks state (no migration), unless an unsent one with that key exists, in which case the reappearance joins it. An episode stays until it is sent, unknown or waived, even if its key disappears, so a short-lived failure still reaches the manager; after delivery, a key that disappears and returns opens a new episode. While the slot holds an earlier report (pending, unknown or being retried), the script still runs on schedule: its status, findings, alert outbox and failure-episode flag are updated, and nothing is staged, replaced or resent; the next tick after the slot frees stages what is owed. Failure episodes are kept apart from the current one: the open episode (`currentFailure`) is closed by a run that exits 0 or 1, and an unreported episode stays in `owedFailures`, with its own diagnostics, until a report holding it is accepted. One report carries every owed episode (a closed one is marked "(recovered)") with the pending alerts, and acceptance sets "reported to the manager" only on the open episode that report held, so a closed episode never suppresses a later failure. The single staged-report slot takes what is owed when it is free: the failure of the current episode, if not reported yet, and every pending alert, as sections of one "Repository checks alert" report (alerts alone have that title; with a failure they are an **Alerts** block). Accepted: the episodes are `sent` and the failure counts as reported. A definite failure keeps the report staged for the usual retries. Unknown: never resent by itself; its episodes are `unknown`, which counts as delivered for dedupe, and the settings offer **Retry** (send the exact bytes again) and **Waive** (`waiveChecksReport`: give the report up, its episodes become `waived`). A run records the outbox in the same state write as its result, so a restart loses and repeats nothing. Alerts show in the status under **Alerts** with their state (`checks status`, the settings card, `status.alerts`) and never in the findings.
- **Delivery.** A staged report is delivered before anything else on every tick, even with the runner disabled (the scheduler drains it) and under refresh backoff. Each attempt is recorded before the send and judged by its receipt (`inline`, `queued`, `appended`); only these accept the report, promote the snapshot candidate and clear it, in one transaction. A definite rejection (including a definite 4xx on an append whose row reads back unchanged) or an unusable manager keeps the report pending, sends a push alert and retries the then-current manager next tick. An uncertain send keeps the report with that attempt: the next passes search the recipient's history for its marker (bounded as in manager attention) and no second attempt starts; when the evidence stays unreadable or absent the attempt becomes `unknown`, a push is sent, and the owner's **Retry** in the settings sends the exact pending bytes again to the current manager (it may duplicate). A late receipt acknowledges only its own report, once; accepting clears the delivery error it resolves, while an independent script or refresh failure stays. The status of an unknown outcome reads `blocked: delivery unknown, Retry needed`. An accepted send followed by a crash before the commit can still duplicate a message; the report id in the marker identifies it. **Notice fallback (0.72.0).** When the manager definitely did not get the report (unset, unusable, or a definite rejection), the report goes to Agent Hub 0.3.243+ as a notice (RPC `notice`, key: source `work-board` plus the original tick), shown in the manager's chat or in Questions; Agent Hub pushes the owner, so Work Board sends no push of its own. The attempt is recorded before the call; while its outcome is uncertain the report is not sent to the manager, and a replay with the same key accepts the existing notice. Only a 400 `invalid_input` (or a body over 1 MiB, formatted and raw) refuses for good; a 404 `unknown_method` or no Agent Hub keeps today's behaviour (pending plus push) and a later Agent Hub picks the report up. Bounded unproven replays end as `unknown` with one push and **Retry**. `checks status` shows `to agent-hub (notice)`, the fallback reason and `N delivered (M as notice)`.
- **One owner per BB project.** A tracker owns the runner of its linked BB project while it is enabled or *draining* (a run in progress or an undelivered report, even when disabled). Another tracker linked to the same BB project can neither enable nor run manually, and relinking, resetting or deleting the tracker (force included) is refused while enabled or draining. Staged reports and committed snapshots record their BB project; after a relink they are not applied, and the status shows `State belongs to proj_example; reset it`.
- **Commands.** `bb work-board checks status --project PREFIX [--json]` (last and next run, exit, failure stage, pending report, receipt and destination, errors, counts), `checks run --project PREFIX [--dry-run]` (refresh and run once; it never stages, delivers, promotes or counts, never retries a pending report, and the script itself may still have side effects) and `checks stats --project PREFIX [--days 1-30]` (scheduled ticks, executed, deliveries, repeats, suppressed reports, refresh, script and delivery failures, and `deliveryUnknown` for reports blocked on Retry, all for the currently linked BB project only, first-seen items by kind; a failed refresh counts as a check, a tick that only backs off or retries a pending delivery is scheduled but not executed, and an accepted retry counts at its own tick).
- **Archived worktrees (0.68.0).** After the script on each scheduled run the runner also looks for git worktrees an archived thread left under the thread storage root (the project's sources and ready git environments, managed environments excluded), measures each unreported one (size, clean or dirty; nothing is ever modified) and adds an `ACTION archived-worktree thr_…: "/path" (N KiB, clean|dirty)` line per thread to the same report, so a new path alone also sends one. A path is delivered once: it is pending while its report is staged, reported when the delivery is accepted, and forgotten only after a complete scan sees it gone. A manual `checks run` and a disabled drain never scan; `checks status` shows the reported and pending path counts.
- **Local only.** Checks settings, state, snapshots and attempts are never exported, and an import never changes them.

## Task dependencies (0.22.0)

Use the task's **Dependencies** section to add or remove **Blocked by / Blocks** links and search predecessors by key or title. Board cards and list rows show **Blocked** with the unfinished predecessors; task details retain satisfied links and their status. A predecessor satisfies its links only in **Done**. Canceled does not satisfy them, and reopening Done restores the warning. These are warnings: dispatch and status changes remain available, and workflow status is never replaced automatically.

Agents can use `bb work-board dependency add ABC-2 --blocked-by ABC-1`, `dependency list ABC-2 --json`, and `dependency remove ABC-2 --blocked-by ABC-1`. `show --json` includes `dependencies` and `blocked`; `list --json` includes unresolved `blockedBy`. Dispatch prompts include the current blockers. Add/remove operations record history on both cards. Self-links and cycles are refused. Links currently stay within one project; moving a task family is allowed only if it carries all its dependency endpoints. Exports preserve outgoing dependency IDs (introduced in v12); imports v1–v11 preserve existing local dependencies.

Performance: activity consumers share bounded SDK reads and immutable dispatch attribution; Git sync batches attached sessions and shares post-merge pages within each run; archive capture batches SQL and limits JSON I/O while keeping blobs sequential; downloads revalidate privately with ETags and avoid an extra full-size buffer copy. Browser snapshot writes are coalesced and bounded, and PR overlap preparation is reused. Small English comments describe the resource invariants beside these paths.

Project creation is available directly in **Settings → Work Board → New project**, as well as in **Manage → Projects → New project** and the Work Board sidebar. Existing projects can be opened from the **Projects** tab; the creation form uses the same name, unique prefix, color, folder, and connection to a BB project. In Settings, the new project is automatically selected for configuration.

## Agent cost (0.39.0)

With the optional Tokenomos plugin installed, the task rail shows what agents spent on the task (API-equivalent price). A thread counts from "Thread attached" to "Thread detached", or until now while linked. Workers often stay linked to old tasks while moving on, so at any moment a thread's time belongs to the task it was attached to most recently. Commenters (a manager, a reviewer) and parent-fallback links do not count. Epics and tasks with subtasks sum their whole tree: the time windows go to Tokenomos (`costs.sum` with `spans`, descendants included) in one call, so shared threads count once. The Cost section (0.42.0) shows the total, a pie of the models that did the work, and a collapsible list of every counted thread with its model and cost (`breakdown: true`; older Tokenomos versions show only the total). The browser asks Tokenomos directly, so its `usage` invalidations refresh the section live with no polling. `~` marks an estimate or incomplete data; without Tokenomos the section is hidden.

## Public RPC for other plugins (0.36.0)

`threadTasks({threadId})` is discoverable (`bb plugin rpc list work-board`) and returns the tasks currently linked to a thread, newest link first: `key`, `title`, `status {id, name, icon?, color?, iconName, cssColor}`, `projectName`, `archived`, `linkName`, `linkedAt` and `url` (the in-app path that opens the task). Call it through `bb.sdk.plugins.callRpc({ pluginId: "work-board", method: "threadTasks", ... })`. `status.iconName` is a shared app icon (`work-board/status-<glyph>`, registered with `app.experimental_icons`, drawn in currentColor), so another plugin renders `<Icon name={status.iconName} />` inside `style={{ color: status.cssColor }}` and gets the same glyph and theme color as Work Board (0.37.0). The contract only grows with fields.

Every message Work Board sends into a thread (comment and answer notices, reports to a parent, plan feedback and delegation briefs) starts with bb's origin line `[bb message from plugin:work-board]`, so the receiving agent reads it as the plugin's message, not the owner's words. Text appended to a still-queued notice adds no second header (0.57.2).

`threadBoard({threadId})` returns the board of the Work Board project linked to the thread's bb project, so another plugin can show it beside a chat: `project {id, name, url}` (null when no project is linked) and `columns` in workflow order, each with `status` (same shape as above), `total` active top-level tasks and up to 30 `cards {key, title, type, priority, mine, url}`. `mine` marks tasks linked to the thread, and those cards are always included even past the cap (0.52.0).

The kanban board glyph is the shared app icon `work-board/kanban`, so a tab that shows the board can use `icon: "work-board/kanban"` (0.52.1).

To show the full Work Board board inside another plugin's UI, render an empty `<div data-work-board-host="board" data-thread-id="thr_…">` and let React leave it empty. Work Board's app overlay finds the node and renders the thread's board there: the board of the project linked to the thread's bb project, with the thread's own cards outlined, and filters, drag and drop, and task opening. It keeps Work Board's own RPC, realtime and navigation, so nothing is bundled into the host plugin. Once rendered, Work Board sets `data-work-board-ready="true"` on the node. Give the node a height (for example `h-full min-h-0`). The native thread side panel tab outlines the thread's own cards the same way (0.53.0). A plain left click on a web link inside the hosted board dispatches a bubbling, cancelable `work-board:open-url` event with `detail: { url }` from inside the node; when the host calls `preventDefault()`, Work Board leaves the link to it, so the host can open it in its own surface (0.55.1). To open one task in the hosted board, set `data-task-key="EXA-1"` and a counter you increase on every request, `data-task-request="<n>"`; add `data-task-view="plan"` to show that task's plan instead (with a back button to the task). Work Board shows the request when the node mounts with it and whenever key, counter or view change; removing the attributes is no request and changes nothing, and Work Board never writes them. A plain left click on a task or plan link inside the hosted board opens it in place, and so does the task's Plan card, because Work Board's Plan tab cannot open in another plugin's panel.

## Recurring cards

Recurring card creation has moved to BB Automations. Former templates appear as ordinary cards. Open one by its original key and archive it when finished. An unfinished card needs Done or Canceled first. Its schedule history refers to it, so it cannot be deleted.

Schedule history stays in the local database and older backups. Work Board no longer runs schedules or exports their history. Importing an older archive restores its cards and leaves local history intact.

To create a weekly card, use the BB project ID for the automation, the tracker prefix for the card and a model accepted by the provider.

```sh
bb automation create --project proj_example --name 'Weekly review card' \
  --cron '0 9 * * 1' --timezone UTC \
  --provider codex --model '<model-id>' \
  --prompt 'Create one card by running: bb work-board create --project EXA --title "Weekly review"'
```

## Project settings

Settings → Work Board has two groups, each made of cards with a heading and a one-line description. **General** applies to every project and is shown even without one: **Start and links** (start screen and where thread links open), **Navigation badges** (six switches) and **Storage**. Its fields are the native plugin settings, so `bb plugin config work-board` keeps working; the host's flat list of the same fields is hidden while this page is shown. **Project** has the project selector, **New project** and **Manage labels and presets**, then the selected project's cards in this order: **Statuses**, **Planning** (the mode and the statuses that need an approved plan), **Checks and review** (check readiness, the check receipt and Done after review), **Repository checks**, **Git and pull requests** (with the two PR message switches under their own heading, saved apart from the Git form), **Manager** (manager thread, stale-status delivery, automatic pause and the work queue), **Archiving** and **Activity and notifications** (idle threads and status notifications). A card that holds a form keeps its own **Saving…**, **Saved** or **Failed** line; the PR message switches show theirs under their heading. One control style throughout: switches and selects save at once, text fields save when they lose focus or on Enter, never while typing, and each card shows **Saving…**, **Saved** or **Failed** with **Retry**. An invalid value shows its error and is not sent; a failed one stays in its field. The fields of **Repository checks** save as you edit (see Repository checks), and a status name saves when you leave its field (see Project Statuses). Only the **Check receipt** fields keep an explicit **Save check receipt**: it is the owner's security gate, its fields are validated together against the registered validator, and a half-saved state could lock agents out. One line sits under each setting; its full explanation is behind the ⓘ button next to it, which opens on click or tap. The explanations are kept here as well: the owner-only conventions (the planning mode, the statuses that need an approved plan and the manager thread are changed by the owner; the platform cannot tell the app from an agent, so a change is recorded and logged), planning **Required** keeps a task out of the plan-gated statuses until its plan is approved and exempts epics, **Done after review** and the **Check receipt** never block your own moves and actions, **Archive threads of closed tasks** keeps sessions made outside Work Board and sessions linked to another open task, **Notify me of status changes** applies to this project only, uses the channels enabled in BB Push notifications and skips the changes you make yourself in the board, **PR lifecycle messages** tell the task's working session about CI results, merge-queue removal, the merge and the first successful post-merge run, an empty **Required checks** list uses the GitHub rules that are available, and **Open thread links in** falls back to bb chat when Agent Hub is not installed. Stale-status notices are turned on and off by a switch on their row, without opening it. The last selected project is still remembered on each device.

Existing projects inherit the former plugin-wide archive interval and idle threshold once during upgrade. New projects default to auto-archive Off and idle warnings after 45 minutes. The migration briefly registers legacy controls to read their values; reload the plugin after the first upgrade to remove those controls. Changing a project never changes another project's policy. Export v11 includes both project settings; v1–v10 imports remain accepted and missing settings preserve existing choices (or use Off/45 for a new imported project). General preferences are local and are not exported.

```sh
bb work-board project show EXA --json
bb work-board project update EXA --auto-archive 14 --stale-idle 60
bb work-board project update EXA --auto-archive off --stale-idle off
```


Source: [ShaatLa/bb-plugins](https://github.com/ShaatLa/bb-plugins/tree/main/plugins/work-board). Install this collection entry with `bb plugin install git:https://github.com/ShaatLa/bb-plugins.git@0.x --plugin work-board --tag-prefix work-board/` after disabling built-in Tasks and completing any data import described below. Existing local-path Work Board installations can be re-registered with `bb plugin install /path/to/collection --plugin work-board` while retaining the same plugin ID and data.

Project tracker for collaborative work between humans and AI agents inside BB. Based on the built-in BB Tasks from BB 0.46.1, it retains its projects, comments, attachments, presets, and thread links.

- Lists and Kanban boards in the main and right panels, epics and subtasks, search, filters, and custom statuses for each project.
- Delegate tasks to existing threads; collect owner decisions and validation through typed questions.
- Questions with single or multiple selection, suggested options, and answer saving directly within the task.
- GitHub PR linking, CI and push-workflow monitoring after merge, structured review and QA evidence, and description templates.
- Searchable archive of completed tasks, manual and bulk archiving, and optional automatic archiving.
- Deterministic project export and import including comments, attachments, questions, and links — for storing history in Git. Works via the UI and `bb work-board` CLI.

The task card's thread button (**Send to thread…**, or **Go to <thread>** when one is linked) opens one chooser. At the top choose **Send the task** or **Only assign (no message)**, then select a thread or paste its ID. A chevron (**Choose another thread**) appears only next to a linked thread or a remembered default, so no two controls open the same dialog. The project's manager thread is pinned first, marked **Manager**. **Manager: <thread>** (or **Set manager**) next to the project name in the board headers opens the same search to set the manager; replacing or removing a set manager asks for confirmation, as in the **Manager** settings card. A busy thread will queue the task context; an available thread will start working. The thread's model, permissions, and environment are preserved. No preset or project binding is required for this action.

The thread selection button sits above the preset, and both share the same width. In the selection dialog, **Use this thread by default** saves the chosen thread for the project on this device. The main button then displays its name and sends the task directly; an arrow immediately opens the thread list. **Clear default thread** reset is located in the same dialog. If dispatch fails, the saved selection is not changed. If a thread is already attached to a task, the main button changes to **Go to thread** and opens it without resubmitting the task.

Command: `bb work-board dispatch ABC-12 --thread thr_existing --instructions "Extra instructions"`.
To create a new thread, continue using `--preset`; both flags cannot be passed together.

In **Settings → Work Board → General → Start and links → Start screen** (native field `startScreen`), you can choose the startup screen: the last project's Kanban (default), the last project's task list, all tasks, or active tasks. The last selected project is remembered on this device. If the project is deleted, the first available project opens. Direct links continue to navigate to the screen specified in them.

Click the project name (or **All tasks**) in the header to switch to another project or to All tasks.

The **Board / List** toggle in the project (or task) header switches the main area between the full-width board and the task list, and is remembered per project (0.54.0). A project opens as a board until you pick the list (0.55.0). The right-side **Kanban** tab is independent: open it from the panel's tab strip to keep a board beside the list or a task. The board has its own project picker, follows the main area when it opens another project or task, and keeps its project on cross-project views (All tasks, Active, Archive, Manage). Board cards open in the tab: the task or plan replaces the board, **Back to board** returns to it, and the arrow beside the task key opens it in the main area; an open task stays open when the main area changes project and survives switching tabs of the right panel. It preserves card dragging, and updates in sync with the task list.

The **Work Board** tab in the thread's right panel defaults to the Work Board project linked to the thread's BB project. Board cards and new tasks open in the same tab; **Back to project board** returns you to the board. The task key and back button are located in the card header above the title. A copy button sits next to the key and copies only the key. The dedicated task bar at the top of the side panel is streamlined and doesn't take up extra space. Opening a specific task from a message persists across navigation. The header arrow opens the board or task in the main Work Board section. If the projects aren't linked, the panel displays **Manage projects** instead of automatically switching to the last viewed project.

Both the main screen and right panel board share the **Type**, **Status**, **Priority**, and **Label** filters, plus a **Clear** button. Filter selections are saved per project alongside the task list filters. Manual card ordering and dragging actions are preserved.

The **Search tasks** field in both the list and board accepts input immediately and displays results directly below. It searches across keys, titles, and descriptions, including epics, subtasks, and completed tasks. The search isn't constrained by the current view's filters: within a project, it's scoped to that project, while in All tasks and Active, it spans all projects. Exact keys also match previously assigned keys for moved tasks. Search results open directly in the current panel, and selection supports keyboard navigation. When in a project view, entering a task number resolves directly to its key. Upon opening the view, an index of active tasks is preloaded, including epics, subtasks, and descriptions. Input filters it locally without request latency or per-character RPC calls; incremental updates are loaded in the background. Text search returns the first 25 matches and indicates when the query should be refined. If a previously assigned key for a moved task or an exact key for an archived task isn't in the local index, the server resolves it.


## Migrating from Agent Board / Tasks Plus to Work Board (0.11.0)

This is a plugin ID change, not the installation of a second, independent board. The new ID and collection folder are `work-board`, and the command is **`bb work-board …`**. There are no legacy CLI aliases. First, update your command consumers: automations, agent roles, and strict export validation. The `project.json.format` marker is now `bb-work-board`; exports then used version **v13** (now v26). Imports also accept `bb-agent-board` and `bb-tasks-plus` (v1–v13).

Save your settings (`bb plugin config agent-board --json`) and back up the database using the SQLite backup API along with a copy of the `blobs` folder. Stop the old plugin before migration; the destination directory must not exist:

```sh
bb plugin disable agent-board
python3 scripts/import_tasks.py --source-plugin agent-board
bb plugin install git:https://github.com/ShaatLa/bb-plugins.git@0.x --plugin work-board --tag-prefix work-board/
bb work-board status --json
```

If Tasks Plus is installed, use `tasks-plus` instead of `agent-board` in the settings export, disable, and `--source-plugin` commands. The migration helper is located in the new `plugins/work-board/scripts` folder.

The helper copies the database to `~/.bb/plugins/work-board`, preserves the ID and all tables, migrates attachments, and updates only old attachment URLs to the new ID, including links in questions and the JSON history. The source remains untouched; migrating over existing data is prohibited. On first run, the previous `autoArchiveAfterDays`, `staleIdleMinutes`, and `defaultScreen` settings are migrated automatically. Archiving and idle thresholds are later adjusted in the settings of the selected project; the default page is the start screen field at the top of the settings page. PR settings and links are stored directly in the database: migrate their current values at the time of switching. Keep the old plugin disabled until you verify the migration and export, then unregister it; keep backups stored separately.

When rolling back after new entries, migrate the **latest** data back, rather than overwriting it with an old snapshot. Disable Work Board, back up both directories, and clear the destination folder, then run `--source-plugin work-board --destination-plugin agent-board` (or `tasks-plus`); install the previous frozen release and restore your settings. The `--data-dir` parameter supports an alternate BB directory.

The last project, view, filters, and preferred thread/preset are migrated to the device only once; current Agent Board preferences take priority over older Tasks Plus ones. Legacy values are retained for rollback purposes, but caches are not migrated. Historical messages and serialized mentions in BB are not rewritten. The `::task{key="ABC-1"}` directive is preserved. Old attachment links within imported archives are normalized; archives containing account data and tokens are not generated.

## Card Loading

The card displays local task data, saved threads, and comments without waiting for GitHub or agent metadata refinement. These data updates independently in the background: the card remains available, open editors stay intact, and the typed title is preserved. Git loading is indicated by a spinning arrow in the Pull requests block; synchronization does not block adding or editing PR links. The Activity section initially shows the latest 20 entries; **Show earlier activity** expands older entries in batches of 20 without discarding history. Standard comments are rendered by BB's native Markdown renderer instead of launching a separate editor for each comment, and legacy plugin special links continue to work.

The Evidence section is collapsed by default; its header shows the number of entries and, when there are warnings, their count. Expanded, it initially shows the latest 15 entries. **Show earlier evidence** expands history in batches of 15, preserving grouping by PR and head, as well as superseded markers. The limitation applies only to the UI; the full history remains in the data and exports.

The board displays the first page of tasks immediately, without waiting for metadata, questions, PRs, or Git. On subsequent opens, it uses the cached task set and updates it in the background. The board, standard list, and search share a single active task load, including subtasks; list filters and search operate locally. UI pages allow data modifications during reads and refine results via events, whereas the CLI strictly validates cursor revisions by default.

Columns are virtualized: the DOM only contains cards for the visible area with a buffer, while the rest is represented as scrollable space. Card heights are measured; expanded subtasks retain their state. Scrolling and dragging use the full column coordinates.

Attachment counters and active thread connections are read in batches of 500 IDs, with a maximum of four concurrent RPC calls. Questions and PR summaries are updated selectively. PR summaries read only the required JSON fields from SQLite, avoiding parsing of full CI reports. Git polling dispatches individual events for verified PRs instead of invalidating all project tasks. The export format, CLI behavior, and task data remain unchanged.

## Thread Health Indicators

Task cards on the board (main and side panels) and list rows display passive markers; the detail view shows a failed thread outlined in red with a failure timestamp. Nothing is sent to threads or agents, and no server-side timers or notifications are used.

- **Red marker** — an incomplete task (not `done`/`canceled`) has an attached thread in `failed` status (BB sends `thread.failed` for both crashed steps and interrupted runs: daemon restart, lost connection). Tooltip: "Thread <title> failed". The marker clears when the thread becomes active, detached, or archived.
- **Amber marker** "Thread idle 52 min, task not updated" — the task is not `done`/`canceled`, not in the project's review status (default `in_review`) and has no unanswered owner question, there is an idle thread, no working/starting thread, and `now − max(idleSince, lastTaskActivityAt) ≥ threshold`. `idleSince` is `task_threads.updated_at` (time of the last status change, no migration required; if multiple idle threads exist, the most recent is used); `lastTaskActivityAt` is the maximum of `tasks.updated_at` (field and status updates) and non-system comments, including evidence. The threshold is configured per project: `staleIdleMinutes` (off | 30 | 45 | 60 | 120, default 45). Calculation runs on read (`listTaskCardMeta`), and the UI refreshes the timer once per minute.
- `show --json` and `list --json` include `threadHealth: {failed: [threadId…], staleIdle: {threadId, idleMinutes} | null}`.

The data is not exported: it is derived state. The "needs attention" filter has not been added.

## Project Statuses

In **Settings → Plugins → Work Board → Statuses**, select a project and press **Edit** next to Statuses to open the editor (**Done** returns to the order preview). The **+ Add status** button adds a row for a new stage (e.g., **In testing**). The ID is generated automatically. A name saves when you leave its field or press Enter, Escape reverts it, and an empty name is not sent and shows an error. A new status is added with Enter or its ✓ button, never by leaving the field: the row stays marked **Not added** (with its own × to cancel it) until then. **Done** with a non-empty unadded row keeps the editor open and asks to **Add** or **Discard** it. Writes go one at a time, each built on the latest stored statuses, so two quick renames are saved in order and a stale write is applied again on the reread list. Names and unadded rows live outside the page: leaving the settings keeps them, and coming back reopens the editor with them; closing the window with an unadded row or an unsaved name asks the browser to confirm. Icon, color, order and removal are saved at once, as are the Planning controls, and none of them writes the name drafts; a removal that moves cards still goes through its dialog. Dragging the handle on the left changes the order of statuses and board columns. Keyboard shortcuts: Space, arrow keys, then Space or Enter; Escape cancels the move. Settings apply only to the selected project and are used in the list, main and right boards, filters, and card menus.

Click the icon next to the status name to select one of 20 available icons. **Default** restores the original icon. Icons are saved automatically for the selected project and appear in all task views; selecting an icon does not affect status behavior. You can also choose from 10 colors in the existing palette. The color is saved independently of the icon. Statuses without a selected color use the theme color.

The status ID is permanent and cannot be changed, but the name can be edited. IDs allow 1–64 lowercase Latin letters, digits, and `_`, and must start with a letter. Names allow 1–80 characters. A project can contain 1–32 statuses; IDs and names must be unique within the project.

**No status is special.** A project can rename, add, reorder and delete any status, including `backlog`, `todo`, `in_progress`, `in_review`, `done` and `canceled`. What the plugin needs to know about a status comes from the project's **workflow roles** (`workflowPolicy`), not from fixed ids. A role the policy leaves out takes its default at read time, from the project's own status list, and is never written back, so existing projects keep working as they are:

| Role | Default when omitted | Meaning |
|---|---|---|
| `doneStatus` | `done` | satisfies a dependency, closed as done, "done only" notifications |
| `canceledStatus` | `canceled` | closed as canceled; never plan-gated |
| `closedStatuses` | `[done, canceled]` that the project lists | every closed status; the done and canceled roles are always closed too |
| `notStartedStatuses` | `[backlog, todo]` that the project lists | start hints, start moves, planning entry |
| `newCardStatus` | `backlog`, else the first status | status of a new card from the API and CLI |
| `readyStatus` | `todo`, else the new-card status | the new-task dialog's and a new sub-task's status |
| `inProgressStatus`, `reviewStatus`, `testingStatus`, `bugfixStatus`, `planningStatus`, `earlyStatuses` | as before | as before |
| `pilotStatuses` | `[in_progress, in_review, in_testing, bugfix]`, unfiltered | the stale-status and pause pilot scope |

An omitted role takes its default, an explicit `null` means "no such status", and an explicit array (even `[]`) is used as stored minus statuses the project no longer lists. A write checks only the roles it changes: each must name a listed status (or be `null` where the role allows it).

**Deleting a status.** The Remove button opens one dialog when something still points at the status: the cards in it (archived ones included) move to a status you pick, and each single role that points at it (explicitly or by its default) gets a new status or *None*. Array roles drop the status on their own. An empty status that no role names is deleted at once. All of it is one request, validated before anything is written; each card moves through the normal status-change path (the closed time, the system comment `Status: Run-up → Backlog (status deleted)`, dependency state, epic roll-up, plan-debt), with no push notification. A move into a status that needs an approved plan is refused for a card without one, and then nothing moves. History keeps the old id as text. Moving a card into a status its project does not list is refused (`EXA-1: status `todo` is not in this project (statuses: …)`).

```sh
bb work-board project update EXA --statuses-file ./statuses.json \
  --move-status todo=backlog --set-role reviewStatus=none
```

`--move-status <from>=<to>` (repeatable) names where the cards of a deleted status go; `--set-role <role>=<status|none>` (repeatable) sets a single role (`none` is refused for `newCardStatus`). An import of an archive snapshot taken before a deletion follows the usual rules: without `--overwrite` it is refused as a conflict, with it the snapshot's status list returns with its cards.

```sh
bb work-board project show EXA --json
bb work-board create --project EXA --title 'Check the build' --status in_testing
bb work-board update EXA-8 --status in_testing
bb work-board list --project EXA --status in_testing
bb work-board list --project EXA --exclude-status done,canceled
bb work-board project update EXA --statuses-file ./statuses.json
```

The `statuses.json` file is a complete ordered array `[{"id":"backlog","name":"Backlog"}, …]` with the statuses to keep. It is read on the calling machine; for remote machines, use `--machine`. RPC method: `updateProject({projectId, statuses:[{id,name},…]})`; the `project.statuses` field is available in the project JSON. Export **v6** stores this array in `project.json`, and `task.status` contains the ID. Importing v1–v5 restores the original six statuses. Other archive files remain unchanged.

## Secrets Protection

Starting with **0.1.1**, creating and editing tasks and epics, writing comments (including agent-generated ones), and imports check new headers, descriptions, and comment bodies for known key formats from GitHub, AWS, Slack, Google, Anthropic, OpenAI, JWT, and private key blocks. The write operation is rejected entirely; the error identifies the field and format without exposing the value. No bypass flag exists, and `import --overwrite` does not disable the check either.

The check recognizes known formats rather than detecting all possible secrets. It does not scan attachments or previously saved data, so pre-Git commit checks should still be maintained.

## Multiple-choice questions

In a task or epic card, open **Add question** in the right bar (in narrow mode, among the top properties). Add a prompt and 2–20 options; **Allow multiple answers** enables multiple-choice mode. Save the selection with **Save answer**; **Clear selection → Save answer** clears it. This captures the definitive answer to the question, not a poll where each user casts a separate vote. Answer changes are logged in the task history. Both questions and options have fixed persistent IDs; labels are not used as references. Conflicting answers from an older revision are rejected.

```sh
bb work-board question add EXA-8 --prompt 'Which size?' --option 'Small' --option 'Large' --json
bb work-board question add EXA-8 --prompt 'Which platforms?' --option macOS --option Linux --multiple --json
```

One question asks one decision or one check: the prompt and all `--step` lines together carry at most one link (Markdown or bare URL), and `question add` and `question update` refuse more. A multi-part acceptance is several `--kind check` questions, each with its own link. While the card has plan debt (in work without an approved plan), `question add --kind check` and `--reopen` of a check are refused with the plan state and the `plan submit` command, because the plan can still change what the owner would verify; decisions stay allowed (0.73.3). `question update --reopen` asks the same thing again, makes the reopening thread the asker so the new answer reaches it, and refuses steps or links the answered revision did not have: a new state is a new question (0.58.2). For an answered check the ordered steps and the prompt's links must stay exactly the same; any change is refused with the `--supersedes` command below. A changed answered decision is asked as a fresh decision question.

When the state of an existing check changes, never add a parallel check (0.76.0). An open check is edited with `question update`; an answered check whose prompt and steps are unchanged is reopened with `--reopen`; any changed prompt link or step replaces it: `bb work-board question add KEY --kind check --supersedes ID --supersedes-revision N --prompt ...`, where `N` is the revision you read. The new check is open; the old one is closed with its answer, remark and history kept, and gets `supersededBy` and `supersededAt` (the new one gets `supersedes`). A superseded check no longer counts as open anywhere (Waiting on me, badges, plan-review pause, auto-archive), refuses answer, clear, update and `--reopen` with a pointer to its successor, and shows dimmed and collapsed under its successor in the card. The add is refused when the target is on another card (unless `--supersedes-task` names that card, below), is a decision, is already superseded, or has a newer revision or answer than `N`; `--supersedes` with a decision is refused, and so is a check while the card has plan debt. Questions in a supersede chain cannot be deleted. `question add --kind check` without `--supersedes` warns (stderr; `warnings` in JSON) when an open or answered check on the card has the same prompt (trimmed, case-folded, whitespace collapsed), naming its id, revision and state; it still saves the check, since two checks may differ only in their steps. `question list` marks superseded checks on stderr, and imports refuse links that are not reciprocal, cross cards in an archive older than v31 or form a cycle.

A check the owner rejected on one card can be replaced from a linked card where the work moved: `question add TARGET --kind check --supersedes ID --supersedes-revision N --supersedes-task SOURCE --prompt ...` (RPC `supersedes: {questionId, revision, taskId}`; the three go together). SOURCE and TARGET are two live cards of one tracker with a direct related or dependency link, in either direction, and the check must be current, rejected and not withdrawn at revision `N`; the facts are checked before any receipt work and again in the write. TARGET gets an ordinary pending check with its usual readiness, receipt, evidence and plan-debt rules, so it closes only when that check passes. SOURCE keeps the rejection with its answer, remark, history and revision, and the two checks carry `supersededBy`/`supersededAt` and `supersedes` as for a same-card replacement. A refused or lost add writes neither card, and of two concurrent replacements one wins. `question list` and the card show the card at the other end (`supersedesTask`, `supersededByTask`: `taskId`, `key`, `archived`), the rejected check on SOURCE leaves its active, rejected and held checks and the round it ended, and the replacement starts its own chain on TARGET. Removing the relation later keeps the link. A card at either end cannot be deleted, or moved to another tracker, without the card at the other end (moving or deleting both together, or the whole tracker, works); archiving keeps both. A queued answer notice of the replaced check is dropped as for a same-card replacement; a withdrawal notice names the card of the successor.

Checks keep their order and numbers. The checks of a card are one numbered flow in the order they were asked; a replacement takes its predecessor's place and number, and numbers never change: a withdrawn check keeps its number too, so after check 1 is confirmed the live list starts at check 2. A confirmed (or otherwise answered) check leaves the live list and sits in **Earlier** as "Check 1 · Approved" (with "Round N · " when the card has several rounds) with its comment, read-only; **Change answer** opens the form again. A check answered Reject, or with text alone, stays in place as a compact card "Rejected — waiting for the fix" with the owner's comment and no answer form (it also has **Change answer**), until the replacement takes its place, open for an answer. A check answer is a verdict plus an optional comment, kept together; a comment with no verdict counts as a problem. When a check is answered Reject, or with text alone, the later open checks of the same round are put on hold: they are marked "On hold until check N is fixed", stay answerable behind "Answer anyway", and nobody waits on the owner for them (Waiting on me, the badge, the board counts, stale-status and the pause signal ignore them). Replacing or reopening the failed check lifts the hold. A round is decided once, when its first check is asked: a check asked after every check of the previous round was finished starts a new round, so later edits never move checks between rounds; **Earlier** keeps confirmed and answered checks, finished rounds, withdrawn checks ("Check 2 · Withdrawn", with the reason) and answered decisions. Compatibility: after a withdrawn check of the same round, the `number` of later checks (and `heldBy.number`) in `question list` and `show` is its stable place, no longer a count that skips the withdrawn check; the other fields are unchanged. `question list` and `show` carry `number`, `state`, `round` and `heldBy`. Every question in `question list --json` and `show --json` also carries `verdict`: `"approve"` for a check answered with exactly one confirming option ("Approve" or the legacy "Confirmed" or «Подтверждаю»; a comment may come with it), `"reject"` for a check answered "Reject" or the legacy "Problem found", or with text alone, and `null` for an unanswered check, any other answer and a decision. It reads the answer only, so combine it with `withdrawnAt` and `supersededBy`; prefer `verdict` over matching option labels. "Approve" and "Reject" are verdicts only when they are exactly the two options of the check (the default); among other options they are ordinary options and the answer reads `null`. `state` keeps its values `confirmed` and `problem`; the `question list` text shows them as approved and rejected. A held check is open for answering, withdrawing and the Done refusal; only the owner-attention readers skip it. The held set lives in a derived table that is not exported and is rebuilt on import. Allowing a check to carry both an option and text relaxes the question validation for checks only: an older build cannot import such a check.

Export format **v23** preserves the withdrawal time, author and reason. These fields require v23. Export format **v22** (0.76.0) carries `supersedes`, `supersededBy` and `supersededAt` on questions. Imports of v1–v21 still work, and a v21 or older archive that carries these fields is refused. A Work Board that reads only up to v21 refuses a v22 archive by its version, so export for an older install from an older install.

A plan is not approved through a question: `question add` and `question update` refuse a question that links a task plan, and, on a task that has a plan, one that asks to accept or approve a plan. The agent runs `plan submit KEY --reviewer …` and the reviewer approves or sends notes (0.58.3; reviewer threads 0.59.0). With planning off for the project this guard does not apply.

Each `--step` is one action or one observation in one sentence, shown as its own numbered line: `--step 'Press Retry' --step 'Close the message' --step 'Check that the list appears'`, not one step that does all three. A step with several sentences is refused; a step that chains actions with "then", "and" or a comma before another action is refused too, naming the step and the fix, and nothing is saved (0.66.0). Moving a card to Done or Canceled from an agent session (`update --status`, `boardMove`/`updateTask` with `agentThreadId`) is refused while an owner question is open, listing each question; the owner, in the UI, may still close the card.

```sh
bb work-board question list EXA-8 --json
bb work-board question answer EXA-8 --question <question-id> --answer <option-id> --revision 1
bb work-board question answer EXA-8 --question <question-id> --clear --revision 2
bb work-board question withdraw EXA-1 --question <question-id> --revision 3 --reason "The review was canceled"
bb work-board question delete EXA-8 --question <question-id> --revision 3
```

A session can answer an open decision or check only when it is the card project's configured manager and the owner asked it to give that answer. Pass `--owner-request '…'` with the owner's short quote or use `--owner-request '@thread:thr_example#msg=42'`. Work Board checks the author when it can read the referenced message. A quote or unreadable reference is the manager's attestation. Earlier versions allowed other sessions to answer ordinary questions through this command. Work Board now records the manager as answering for the owner and keeps the request in the answer comment. The owner can still change, withdraw or reopen the answer. Legacy understanding questions remain owner-only, and creating or reopening a check still follows its readiness and receipt rules.

For multiple selections, repeat `--answer`. Questions are visible in the main and side cards, in `show --json` output, in delegation context, and in task mentions. Exports include the questions, options, selected IDs, answer author, and revision. Secret protection covers the question and option text as well as answer metadata.

When an answer is updated, the plugin notifies askedByThread if provided; otherwise, it targets the first pinned work thread (active ones first), or the most recent responding agent. A target thread that is archived or deleted passes the notification to its parent thread. If a thread is busy, the notification is queued. Re-submitting the same answer won't trigger another notification. Delivery failures still save the answer and display a warning. Agents re-read the current answer before proceeding. Cards and rows display a question icon with a count and tooltip. The **Waiting on me** filter works across lists, the main board, and the right board, and is remembered per project.

Free text is always available. Single choice accepts either one option or text; multiple choice also permits both. Use `bb work-board question answer KEY --question ID --revision N --text "Answer"`.

Editing: use **Edit question** in the card, or run `bb work-board question update KEY --question ID --revision N --prompt "New text"`. The `--options-file` flag reads a JSON array `[{"id":"existing ULID","label":"New label"},{"label":"New option"}]` on the calling machine; retain existing IDs and omit them for new options. `--mode single|multiple` switches the selection mode. For a completed question, explicitly choose **Clear the saved answer and request a new decision** or use `--reopen`: the original answer remains in **History**, the current state is cleared, and the status reverts to Needs answer. The old revision is rejected. Each modification saves the previous snapshot; canceling and re-saving identical content leaves the history unchanged.

Recommended options are shown in bold, without a badge or auto-selection. In the editor, toggle **Recommend** next to an option and optionally fill in **Recommendation reason**. CLI: `bb work-board question add KEY --prompt 'Question?' --option A --option B --recommend 1 --recommendation-reason 'Rationale'`; indices start at 1. Update by persistent ID: `question update KEY --question ID --revision N --recommend OPTION_ID [--recommendation-reason TEXT]`; repeat `--recommend` for multiple selection, and use `--no-recommendation` to clear recommendations. The options JSON schema supports optional `recommended: true` and `recommendationReason`. Single-choice questions allow only one recommended option, while multiple-choice allow several. The reason is only valid when `recommended=true`. Secret scanning also applies to recommendation reasons. Export v4 includes these fields in history; import from v1–v3 is supported. Legacy explicit suffixes "(рекомендую)" / "(recommended)" are displayed in bold without the suffix; saved labels are not automatically updated.

## Evidence and description templates

`bb work-board comment` without `--kind` remains a regular comment. `--kind review|qa|merge|deploy|exemption|outcome` adds verified structured data; `--body` / `--body-file` still contains free-form remarks. All SHA hashes are exactly 40 hexadecimal characters. Evidence is stored as an optional `evidence` field on the comment; the top-level `kind` remains `user`, `agent`, or `system`.

```sh
bb work-board comment EXA-8 --kind review --pr 123 --head <full-sha> --verdict approve --thread thr_review --lens correctness --body 'Review passed'
bb work-board comment EXA-8 --kind qa --head <full-sha> --verdict partial --thread thr_qa --pr 123 --target localenv --note docs/qa.md --body 'Findings in the report'
bb work-board comment EXA-8 --kind merge --pr 123 --head <full-sha> --merge <full-sha> --part 1/2 --body 'Merged'
bb work-board comment EXA-8 --kind deploy --merge <full-sha> --run <ci-run-id-or-url> --env development --body 'Deployed'
bb work-board comment EXA-8 --kind exemption --row qa --reason 'Docs only' --owner-quote 'No QA needed' --date 2026-10-23 --body 'Approved'
bb work-board evidence EXA-8 --pr 123 --kind review --kind qa --json
```

For review, PR, head, verdict, and thread are required. For qa — head, verdict, and thread. For merge — PR, head, and merge. For deploy — merge, run, and env. For exemption — row and reason; owner-quote and date are passed together. Evidence appears above the history in the card and above Comments in `show`; `--json` preserves full SHA hashes and all fields. Grouping is by PR and head, with previous heads marked as superseded. A late carry-over verdict for a previously seen head does not designate it as a new head. Deploy is linked to the PR via the saved merge. The index does not determine check completeness and does not change the status. The PR link appears when its URL is already available in the card's PR links; otherwise, only the number is displayed.

### Evidence integrity

Evidence automatically saves the thread that recorded it (null for the UI); the `--thread` flag remains tied to the verifier's thread. The card and `show --json` warn when a PR author performs the verification or when approve/pass checks are missing on the merged head; no warning is issued if the author is unknown. Data is preserved in comment exports, and old archives remain compatible. Warnings do not block recording.

New records append to the history; an existing evidence comment cannot be replaced via import, even with `--overwrite`. Secret scanning also applies to structured fields.

```sh
bb work-board template set --project EXA --name task --body-file templates/task.md
bb work-board template show --project EXA --name task
bb work-board template list --project EXA --json
bb work-board create --project EXA --title 'New task' --template task --description 'Extra criteria'
bb work-board template delete --project EXA --name task
```

Templates are stored by ID within a project, contain Markdown, and can be migrated via archive. The `--description` flag appends text after the template content. The optional `template set --label <name>` binds a template to an existing label in the same project by its ID. If a task is created without `--template`, the bound label's template is applied; ambiguity requires an explicit `--template`. Template validation and automatic status transitions are not implemented.

Links formatted as `::task{key="EXA-8"}` now render as compact badges displaying a short title, with the full title shown on hover. The syntax remains a standalone leaf directive; rendering it inline within a sentence requires BB support. Board columns expand to fit the available width with a 230 px minimum; a narrow panel preserves horizontal scrolling.

## Epics

When creating an issue, select **Type → Epic**. The list provides a **Type → Epic** filter; on the board, epics are marked with a lightning bolt. In the properties of a regular task, the **Epic** field adds it to an epic within the same project. The epic card displays linked tasks and completion progress, and the **Add task** button creates a new child task. Subtasks remain attached to regular tasks and inherit the epic's context through their parent.

Epics share the project's issue numbering, statuses, descriptions, comments, attachments, and thread bindings. The epic moves from Backlog or Todo to In progress automatically when its first task or subtask starts (0.67.0); otherwise its status is manual, and it never moves back or closes automatically. Progress is calculated based on completed child tasks. The agent receives the epic description alongside its own task context.

For permanent areas, use the standard project label `ongoing`: add or remove it via **Labels**, or run `bb work-board update ABC-1 --add-label ongoing` / `--remove-label ongoing` (to create the label: `bb work-board label create --project ABC --name ongoing`). The agent instructions exclude such epics from closure checks: you should only complete the final child tasks, while the epic's status remains as decided by the owner. Fully completing current tasks is not a reason to repeatedly ask about closing the epic. Closing a permanent area requires an explicit decision from the owner. This is an agreement for agents, involving no new status or manual editing restrictions; the label is not inherited by tasks. The `task.labelIds` field is available in JSON, while label names can be viewed with `show --json` and `label list --project ABC --json`.

```sh
bb work-board create --project ABC --title "Big initiative" --type epic
bb work-board create --project ABC --title "First task" --epic ABC-1
bb work-board update ABC-2 --epic ABC-1
bb work-board list --type epic
bb work-board list --epic ABC-1
bb work-board show ABC-1
bb work-board update ABC-2 --no-epic
```

Moving an epic to another project moves its tasks and subtasks along with it, preserving links and original keys. Moving a single task removes its association with the previous epic. Deleting an epic preserves its child tasks. Nested epics are not supported; you can change the type only after removing associations and child tasks. Existing records remain as regular tasks when updated.

The **Timeframe** field in epic properties offers **No deadline**, **Due date…**, and **Ongoing** (∞). Selecting Ongoing adds the `ongoing` label and clears the deadline; choosing a date or No deadline removes only that label. The same options are available in the compact card. Regular tasks retain their Set due date option. In the CLI, use `--add-label ongoing --no-due` for permanent epics, or `--remove-label ongoing --due YYYY-MM-DD` for time-bound epics with a date.

## Resource Locks (dev environment)

A lock is an explicit "resource in use" marker within a tracker project (e.g., the shared dev environment). Name pattern: `^[a-z][a-z0-9_-]{0,63}$`. A lock is either free or owned by exactly one holder: the calling thread (or a person, in which case the thread is empty), with a reason (1–200 characters, passes secret scanning), an optional task key, and an optional `--ttl` (1–1440 minutes). There is no queue or waiting: an occupied lock immediately returns a non-zero exit code along with the holder, reason, acquisition time, and STALE flag. Waiters are not notified, and locks are not automatically released on thread idle.

```sh
bb work-board lock acquire dev --project EXA --reason "dev QA EXA-12" --task EXA-12 --ttl 90
bb work-board lock release dev --project EXA
bb work-board lock release dev --project EXA --force --reason "holder is gone"
bb work-board lock list --project EXA
bb work-board lock show dev --project EXA      # with history
bb work-board lock acquire dev --project EXA --reason "..." --takeover   # STALE only
```

A repeated `acquire` by the same holder updates the reason and TTL. Only the holder can release a lock; `--force` allows anyone, and the reason is logged to the history. A lock is considered STALE if the TTL has expired or the holder's thread has terminated with an error, been archived, or deleted (a thread read error is "unknown", not STALE); STALE locks can be claimed via `--takeover` without `--force`. Acquisition and release are atomic (one SQLite transaction). The current state and the last 50 events per lock are stored (acquired/released/taken_over/expired).

In the project header (main view, side board, and kanban panel), each occupied lock displays a chip "dev · holder · reason · duration" (amber if STALE). Clicking it opens a card with details, a link to the holder's thread, and a Release (force) button with a reason field. No empty chips are shown, and there is no dedicated settings page. RPCs: `listLocks`, `lockHistory`, `acquireLock`, `releaseLock`.

Locks are runtime state: **excluded from export and import** (the export format remains unchanged).

## Storing a Project in Git

```sh
bb work-board export --project EXA --out .bb/tasks/<project-id>
bb work-board import --from .bb/tasks/<project-id>
# Replace conflicting imported records explicitly:
bb work-board import --from .bb/tasks/<project-id> --overwrite
```

`--project` accepts a prefix or ID. `--out` specifies a directory that must not exist, must be empty, or must already contain an export of this project. Paths refer to the initiating thread's machine; outside a thread, they refer to the BB server. Use `--machine <id-or-name>` to target a different machine. Relative paths are resolved from the calling working directory.

```text
.bb/tasks/<project-id>/
  project.json
  tasks/<task-id>.json
  attachments/<attachment-id>
```

`project.json` contains the bb-work-board format marker, version 29, project metadata, folders, labels, task IDs and templates. Task files preserve Markdown, comments/evidence, questions, worker links, aliases, dependencies and attachment hashes. Attachments use immutable IDs. Export contains no storage paths. Imports support v1–v29.

The export is first assembled in a temporary directory, then replaces the existing copy. On write or replacement failure, the original copy is preserved. Unrelated files are not allowed in the export directory; repository sources must be kept outside it.

Import validates the format, references, ID ownership, and attachment integrity, then applies changes to the database in a single transaction. New records are inserted, duplicates are skipped. Existing records with differing data require `--overwrite`; ID collisions across different projects or owners are rejected even with this flag. Tasks, comments, labels, and attachments absent from the export are left untouched. The `labelIds` field on an imported task defines its label set; updating it also requires `--overwrite`. The task number counter only increments.

The exported directory reflects the current BB state: import any pending Git changes first to avoid overwriting them with BB data. The commands do not commit, push, or trigger agents. Thread links are preserved as references; full chats, external PR content, global presets, and BB settings are excluded from the project snapshot.

## Switching from the built-in plugin

Work Board uses the ID `work-board`: the built-in ID `tasks` is reserved by BB. The `bb work-board` command remains unchanged, so both plugins cannot be enabled simultaneously.

Execute from this directory after the active agents finish logging tasks:

```sh
bb plugin disable tasks
python3 scripts/import_tasks.py
bb plugin install .
```

If you do not need the previous data, skip the import. For a different BB data directory: `python3 scripts/import_tasks.py --data-dir /path/to/bb-data`.

Perform the import **before installing Work Board**: it copies the SQLite database via the backup API and preserves IDs, keys, projects, presets, comments, relationships, and attachment files. It updates attachment URLs in copied descriptions and comments to the new plugin ID. The original data remains in place. The import will fail if either plugin is enabled or if the target directory already exists. Interface view settings and old mentions targeting the built-in plugin ID will not be migrated.

After disabling the built-in plugin, old attachment links in the chat history may stop working; task cards that have been migrated will have updated links. New mentions and cards will use Work Board.

To revert: `bb plugin disable work-board`, then `bb plugin enable tasks`. New changes from Work Board will not be automatically migrated back.

## Verification and Build

```sh
bun install
npm run typecheck
npm test
python3 -m unittest discover -s scripts -p 'test_*.py'
npm run build
```

Source release and license: [UPSTREAM.md](UPSTREAM.md), [LICENSE](LICENSE).

---

## Daily workflow

Work Board is a Linear-style tracker inside bb for planning work, delegating it to
agents, and keeping the task record connected to the threads doing the work.
It provides projects and folders, task keys, statuses and priorities, labels,
subtasks, Markdown comments, attachments, agent presets, and a full CLI.

## Install

Install Work Board from this collection after completing any required migration:

```sh
bb plugin install git:https://github.com/ShaatLa/bb-plugins.git@0.x --plugin work-board --tag-prefix work-board/
```

The plugin adds the Work Board sidebar panel, the `bb work-board` command, and an agent
skill that teaches workers how to report progress back to tasks.

## Quick start

Install the plugin with `bb plugin install git:https://github.com/ShaatLa/bb-plugins.git@0.x --plugin work-board --tag-prefix work-board/`. Then use the `bb work-board` CLI
to create a tracker project. Link it to the bb project where delegated agents
will run:

```sh
bb work-board project create \
  --name "Product" \
  --prefix PROD \
  --link-bb-project proj_your_bb_project

bb work-board create \
  --project PROD \
  --title "Ship task delegation" \
  --description "Implement the flow and run focused validation." \
  --priority high

bb work-board list --project PROD
bb work-board show PROD-1
bb work-board preset list
bb work-board dispatch PROD-1 --preset "GPT-5.6 · high"
```

When the CLI runs inside a linked bb project, `create` and `list` infer the
tracker project, so `--project` can be omitted. Task keys are case-insensitive
at the CLI boundary. You can also delegate from a task's **Delegate** menu,
choose or create presets under **Manage → Presets**, and type `@` in the bb
composer to send a task mention to an agent.

The comment composer shows a **Notify last responding agent** switch. When the
task has an agent reply, leave it on to send the new comment to the thread that
authored the latest reply, resuming that thread when it is idle. Turn it off to
keep the comment in Work Board only. If no agent has replied, the disabled control
says so explicitly. Agents and scripts can use the same behavior with
`bb work-board comment PROD-1 --body "New context" --notify`.
The app and Work Board RPC return the saved comment before notification delivery,
with `notifiedCount` initially 0. Comment change events publish immediately and
again when delivery finishes. The CLI waits for delivery, so `--notify --json`
includes the final `notifiedCount`. Failed delivery leaves that count at 0.
When run from a thread, the CLI preserves that agent thread and any explicit
`--author`; notification still targets the prior latest responder rather than
the newly recorded agent comment itself.

## CLI reference

Run `bb work-board --help` or `bb work-board <command> --help` for exact options; help
works at every level, lists each option's accepted values and limits, and exits 0. Unknown commands and options are rejected with the nearest real name, every
missing required value is reported in one error, and a failing invocation that
carries `--json` prints `{ "ok": false, "error": { "code", "message", "hint"? } }`
on stdout while stderr keeps the readable text. Add `--json` to commands when
another command or agent will consume the output.

`--project` takes a tracker project prefix or id such as `PROD`, never a bb
project id (`proj_...`); `bb work-board project list` shows both columns. Repeatable
options (`--label`, `--status`, `--exclude-status`, `--priority`, `--add-label`, `--remove-label`)
also accept one comma-separated list. File paths (`--file`, `--attach`,
`--out`, `--description-file`, `--body-file`) resolve on the invoking machine:
inside an agent thread that is the thread's machine, otherwise the server's
machine; pass `--machine <id-or-name>` to target another enrolled machine.

| Command                                        | Purpose                                                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `bb work-board status`                              | Show the installed Work Board plugin name and version. Task workflow status lives on `bb work-board list --status` and `bb work-board update --status`.   |
| `bb work-board project create\|list\|show\|update`  | Manage tracker projects, folders, colors, prefixes, and bb-project links.                                                                  |
| `bb work-board folder create\|list\|update\|delete` | Organize tracker projects into nested folders. Deleting a folder moves its projects and subfolders to the top level; no tasks are deleted. |
| `bb work-board create`                              | Create a task with description, priority, labels, due date, optional parent, and file attachments (repeatable `--attach <path>`).          |
| `bb work-board list`                                | Page/filter tasks by project, status, priority, label, active agents, or search text; supports `--sort`, `--limit`, and `--cursor`.        |
| `bb work-board show <key-or-id>`                    | Show the complete task record, including comments, attachments, subtasks, and attached threads.                                            |
| `bb work-board update <key-or-id>`                  | Update status, priority, title, description, due date, or labels.                                                                          |
| `bb work-board move <key-or-id>`                    | Move a task and its sub-tasks to `--project`. Moved tasks get new keys; old keys keep resolving, and labels are matched by name.           |
| `bb work-board comment <key-or-id>`                 | Add a Markdown comment from inline text or a file; optionally notify the latest responding task agent.                                     |
| `bb work-board attachment add\|get\|list\|remove`   | Add, fetch, list, or remove attachments. Referenced attachments require `remove --remove-references`.                                      |
| `bb work-board preset list\|create\|update\|delete` | Manage reusable agent execution presets.                                                                                                   |
| `bb work-board dispatch <key>`                      | Start and attach a new agent thread with `--preset`, or send the task to an existing thread with `--thread`.                              |
| `bb work-board report <key>` | Queue a report to the child thread’s parent (`--kind ready\|question\|blocker\|info`). |
| `bb work-board children <key>`                      | From a parent thread: list its child threads with their tasks.                                                                             |
| `bb work-board question add\|list\|answer\|update\|delete` | Ask the owner one decision or check on the task; `--step` lists how to check.                                                    |
| `bb work-board config get\|set`                     | Read or change one project setting (`--project`).                                                                                           |
| `bb work-board attach <key-or-id>`                  | Attach the current bb thread to a task when it was not delegated from Work Board.                                                               |
| `bb work-board detach <key-or-id>`                  | Detach the current bb thread (or `--thread <id>`) from a task, for example a dead predecessor after a respawn.                             |
| `bb work-board threads <key>`                       | List the bb threads attached to a task: live threads first, newest first.                                                                  |
| `bb work-board label create\|list\|delete`          | Manage project-scoped labels.                                                                                                              |
| `bb work-board seed-demo --yes`                     | Create sample folders, projects, labels, tasks, and comments for evaluation.                                                               |

Status ids are per project (`project show --json`); the system ids `backlog`,
`todo`, `in_progress`, `in_review`, `done` and `canceled` always exist. Priorities are `urgent`, `high`, `medium`, `low`, and `none`.

Task lists default to 100 rows and accept `--limit 1-500`. JSON output is
`{ tasks, nextCursor, limit }`; human output prints the continuation option
when another page exists. The cursor is opaque and tied to the filters, sort,
and current task-list revision. If tasks are added, removed, reordered, or
updated between requests—or label links/names, active task threads, or project
prefixes change—the old cursor is rejected. Restart from the first page rather
than traversing an inconsistent snapshot.

## Agents, delegation, and presets

Linking a Work Board project to a bb project enables delegation. Open a task, choose
**Delegate**, select a preset, and optionally add instructions. A preset
defines the provider, model, reasoning level, optional service tier, permission
mode, and reusable instructions. Presets are user-defined, so create the worker profiles your team
uses repeatedly before dispatching work.

Delegation creates a worker thread in the linked bb project, attaches that
thread to the task, and advances a `backlog` or `todo` task to the project's
in-progress status (default `in_progress`).
The worker receives the task description, subtasks, attachments, recent
comments, preset instructions, and a report-back contract. Its installed Work Board
skill tells it to keep Current state up to date, post results and evidence as
comments, ask the owner with task questions, and move finished work to the
project's review status. A child thread also reports to its parent with
`bb work-board report`.

If work begins outside the Delegate action, the agent can associate its current
thread with `bb work-board attach KEY`. The inverse is `bb work-board detach KEY
[--thread <id>]`; use it to drop a thread that died or moved on to other work. A done or
canceled card releases a thread by itself once that thread finishes its current
turn or starts a new one ("Thread detached (automatic)"), so a session reused for
other work neither warns on the closed card nor adds to its cost. The task
page and `bb work-board threads` list live threads before completed or failed ones,
newest first.

### Threads of closed cards (0.60.0)

When a card moves to Done or Canceled (or the project's done status), the sessions
Work Board itself created for it are archived: a thread spawned by Delegate with a
preset, including threads originally spawned for former scheduled cards. Everything else is only
kept: sessions linked by title, "Existing thread", a manual `attach`, a parent
fallback, reused threads on former scheduled cards, and links from before 0.60.0 or
from an import. An idle session is archived at once; one that is still working
(including the session that closed the card) is archived on the first idle of the
turn that was running, and a new turn cancels that. Before every archive Work
Board re-checks the card, the link, other open cards, an open plan review, pinned
state, queued input and live children, and any doubt or SDK error keeps the thread.
A restart cancels pending archives. The result is listed in the card's activity log
and in the output of `bb work-board update KEY --status …` (and the board drag
RPC) as `closedThreads`; `--json` carries the same list.

Since 0.75.0, a kept or still-working session whose turn after the close changed files in its
environment hears about it once, at the end of that turn, and so does its parent
(an archived parent is replaced by its own parent); a turn that only answered a
message adds no notice of its own. Work Board compares the environment's Git state
(HEAD and each uncommitted file's revision, read through the built-in Git plugin)
at the turn start and end. Any doubt sends nothing and logs one info line: no
environment, the Git plugin missing or disabled, a failed, truncated or slow (5 s)
read, a missing HEAD SHA, an environment switched during the turn, or another thread
on the same environment that was running or active between the two reads. A
restart, or the thread failing, being deleted or archived during the turn, discards
the comparison without a log line. A failed notice is retried once, at the end of
a later turn, so an answer-only turn can deliver a notice owed from earlier. Since 0.98.0 the notice
is quiet about turns it cannot explain by the closed card: it is skipped while the thread is
still linked to another open card (any status before Done or Canceled), which is what a
thread working card after card in one environment is doing, and a closure is compared
only for 24 hours after it was written. A thread with no open card that closed its card
and keeps editing is still told. Several cards that closed this way produce one message
to the thread and one to its parent per turn, listing every card, and a notice owed
from an earlier turn is withdrawn (not sent) when either rule now applies to it. Every skip
logs its reason. Project settings, one key at a time with
`bb work-board config get|set KEY VALUE --project PREFIX` or in Settings:
`archiveThreadsOnClose` (on by default, Archiving) and
`archiveReviewerOnApproval` (on by default, Planning). A plan reviewer is archived
after it approves only when it was submitted with `plan submit KEY --reviewer thr_x
--dedicated-reviewer` (a reviewer spawned for that review; a reused thread never
is) and has no other open work. Export format **v21** carries both settings; an
import never changes an existing project's own and never archives anything.

## Task mentions

Type `@` in the bb composer and select **Work Board** to search by task key or title.
Sending the mention gives the agent the task's description, status, priority,
labels, subtasks, attachments, recent comments, attached threads, and CLI
action contract as context. Work Board linked to the current bb project rank first.

Inside a task description or comment, `@` also inserts a task pill. These
references are stored in Markdown as `[PROD-1](bbtask://PROD-1)`, so they remain
portable in task content.

Mentioning a task key such as `PROD-1` in an agent request also activates the
Work Board skill, which directs the worker to read and update the tracked task.

## Known limitations

- The **Auto** delegation preset is deferred; choose an explicit preset.
- List filters are local UI state and are not persisted in the URL.

## Fast follow

- Batch task-list enrichment for comments and attached-thread state.
- Add notifications and an inbox for task activity.
- Add a command palette entry for Work Board to cmd-K.


## Ask the owner on the task

Keep the task attached to your agent thread. Set Current state to explain what you need and why, and keep the workflow status accurate.
Use a decision when you cannot proceed without a choice, or a check when you know the next step and need validation.

```sh
bb work-board question add ABC-12 --kind decision --prompt 'Which approach?' --option 'Use the existing service'
bb work-board question add ABC-12 --kind check --prompt 'Does the form save?' --step 'Open the form' --step 'Press Save'
```

Repeat `--step` to give a check its "How to check" steps: the card lists them, numbered, between the question and the answers, so the owner does not look for them in comments. `question update --step …` replaces the steps; without `--step` it keeps them.

Both types use options and always-available free text. Decisions require at least one option. Checks default to Approve and Reject when no options are supplied; explicit options replace those defaults. Checks created earlier keep their "Confirmed" / "Problem found" labels, which still count as verdicts. Multiple choice permits several options. Type is a label, not a different answer workflow. The answer is delivered to the asking agent thread (queue-if-active), falling back to an attached thread or the latest agent commenter for older questions.

**Check answers are batched.** An Approve to a check is held, per card and per receiving thread, while the card still has another open check; nothing is sent yet and `question answer --json` (and the `answerQuestion` RPC) reports `notification: "held"`. The held batch goes out as one message (one per thread) when the last open check closes (answered, replaced, reopened elsewhere, withdrawn or deleted), when the owner answers a check of that thread with anything but Approve (a Reject or a comment goes out at once, together with the held approvals), or 15 minutes after the newest held answer (a per-minute timer; the first sweep after a restart sends what came due while bb was down). The message starts with a summary line (`KEY: 3 of 4 checks approved, 1 rejected.`), then each answer in the usual format, saved order, and ends with one "read the current saved decision" line; the "confirmed the last open check" hint appears once, at the end. A held answer that is reopened, replaced, or withdrawn before it is sent is dropped, and its withdrawal says "before it was delivered; nothing to undo". Decision answers and withdrawals of delivered answers go out at once. Held answers are stored in the plugin database (so a restart loses none) and are this machine's delivery state: they are not part of an archive or git snapshot, and an import starts with none. The card key in a message, like the rest of it, is read when the batch is claimed and stored with the claim, so a resend after a restart is identical even if the card was moved to another project meanwhile. A message is never edited after it is claimed for sending; a newer answer follows in its own message, and a crash can repeat a message but not lose one. A message whose delivery fails is kept and tried again by a later drain or the per-minute sweep, after a wait that starts at 30 seconds; it is never dropped for failing: the wait doubles up to 10 minutes, a warning is logged once at the third failed attempt, and it stays until delivered or the card is deleted. The answer call itself reports the first failure as not notified. While a thread has such a message waiting, newer answers for that thread wait behind it (other threads are not held), so they arrive in order.

Waiting on me means a live unfinished task with at least one unanswered question of either type. Cards use an orange border and question type badges. Open questions appear in the order they were asked, oldest first; answered questions are under Earlier in timeline order.

Archive v17 removes the task execution and requester fields. Question records add kind (decision/check) and askedByThread (thread ID or null), including history snapshots. Imports v1–v16 discard the old task fields and default questions to decision with no asking thread. No questions are created by the database migration.

Project status pushes apply to agent and plugin automation changes. Owner changes in the UI or CLI outside an agent thread never send a status push, including Done.


### Excluding statuses in the CLI

```sh
bb work-board list --project EXA --exclude-status done --json
bb work-board list --project EXA --exclude-status done,canceled --json
bb work-board list --project EXA --status todo,done --exclude-status done --json
```

The flag can be repeated. Exclusions are subtracted from `--status`, or from all statuses if the flag is omitted. If no statuses remain, the output is empty. The filter is applied before pagination and combines with the other filters. The archive format remains v5.


The copy button next to the card key copies both the key and the current title as `ABC-12 · Task Title`. It works on the main screen and the side panel; a checkmark indicates a successful copy, while an error shows a message.


Sub-task questions are visible on both boards and in the Kanban tab via the parent card. The top counter sums questions from the parent and its sub-tasks; the tooltip shows the breakdown. Click the counter to expand sub-tasks, or use **Sub-tasks · completed/total**. The expanded list shows the key, title, status, and question count; tasks with questions appear first. Clicking an item opens the sub-task in the current panel. The **Waiting on me** filter keeps the parent visible when questions exist within sub-tasks, and automatically expands only sub-tasks waiting for a response, excluding completed and canceled ones. The counter and filter update after a response is submitted. Sub-tasks do not become independent cards/columns and are not involved in board drag-and-drop. In the list, **Waiting on me** shows a waiting sub-task as its own row, since the list has no parent cards to expand (0.55.1).


### Archived worker threads (0.7.2)

Work Board keep multiple worker links. Opening a task's thread list, notifying a worker, and BB's archive event check actual thread state. Archived, deleted and missing workers are detached; an available replacement stays attached. If none remains, follow the latest worker's `parentThreadId` chain to the nearest available ancestor, up to the root. If that ancestor is later archived, continue up its parent chain. The task becomes unassigned only when the chain has no available ancestor. Cycles, missing threads and private side-chat boundaries stop traversal. Transient lookup failures preserve the links for a later check.

New and replacement workers should run `bb work-board attach KEY`; this preserves other current workers. `bb work-board detach KEY --thread thr_old` detaches explicitly, without automatic parent fallback. Attachments and detachments are recorded as system events in Activity with thread links; these comments also survive export/import in the unchanged archive v6. Unarchiving a detached worker does not reattach it automatically. Notifications never retry a failed send to another worker, avoiding duplicate deliveries.


### Task archive (0.8.0)

The **Archive** section keeps completed cards off working lists and both boards. Archiving is manual: open a Done/Canceled card and click **Archive task**, or select a project in **Archive** and click **Archive completed**. A family with unfinished children stays on the board. Archiving a task or epic archives its completed children too; restoring it restores the family. Individually archived sub-tasks whose parent is archived require restoring that parent first. Status, IDs, descriptions, questions, evidence, comments, attachments and worker history are preserved. Completing a card does not immediately archive it. In plugin settings, **Automatically archive completed tasks** offers Off (default), 3, 7, 14 or 30 days. The hourly check requires the whole active family to be Done/Canceled and inactive for that period. Task edits, comments, attachments and question changes restart the inactivity period. Unanswered questions and working agents prevent automatic archival. A restored card gets a fresh inactivity period.

The archive has project filtering, search, card links and **Restore**. Archived cards remain directly accessible by key. Agents use `bb work-board archive KEY`, `bb work-board restore KEY`, `bb work-board archive-completed --project PREFIX`, and `bb work-board list --project PREFIX --archived [--search TEXT] --json`. `--include-archived` lists both scopes; the two flags are mutually exclusive. `bb work-board show KEY` also works for archived cards. Dispatch requires restoring the card first.

Export v7 always includes both archived and live cards, with required `task.archivedAt` (`null` or a UTC ISO timestamp with milliseconds). Import v1–v6 defaults an absent timestamp to null. No task is deleted by archiving or restoration.

### Archive queries and automatic retention (0.8.1)

The Archive view supports project and text search (key, title or description), inclusive UTC date bounds, a date field (archived, created or updated), and pages of the latest 25/50/100/500 matching cards. Use equal start/end dates for one day. Previous/Next browse further results; restart results if a concurrent write makes a pagination cursor stale.

Agents can combine these with the existing status, type, priority and label filters:

```sh
bb work-board show EXA-8 --json
bb work-board list --project EXA --archived --latest 20 --json
bb work-board list --project EXA --archived --search "registry access" --json
bb work-board list --project EXA --archived --on 2026-10-24 --json
bb work-board list --project EXA --archived --from 2026-10-01 --to 2026-10-24 --latest 50 --json
bb work-board list --project EXA --archived --date-field created --on 2026-10-01 --json
```

`--latest N` selects newest order and the page size (1–500); a `nextCursor` permits continuing with the same filters. `--sort newest` also works with `--limit`. Dates are `YYYY-MM-DD`, inclusive in UTC. With `--archived`, the default date field is archived; otherwise it is created. `--date-field updated` selects last task-record modification (including archival/restoration), not the last comment. `--on` cannot be combined with `--from`/`--to`. Exact key/ID lookup is `show`, which reads either archive scope. The RPC uses `dateField`, `dateFrom`, `dateTo`, `sort: "newest"` and the existing `limit`/`cursor`.

Automatic retention is a per-project setting (`project update --auto-archive` or `config set autoArchiveAfterDays`) and is off until enabled. It runs while BB has the plugin loaded; missed checks are caught by the next hourly sweep. It preserves the existing manual and bulk actions. Export stays v7, includes all records, and carries no device settings.


### Waiting for PR CI (0.30.0)

`bb work-board pr wait --url <PR URL> [--head <SHA>] [--timeout 45m] [--ignore-context NAME]... [--json]` blocks on the bb server until every required check of the PR head settles: exit 0 green, 1 red (failed names printed), 2 cancelled or superseded, 3 no verdict (DIRTY, draft, no run, unknown required set, timeout). The required set comes from branch protection and rulesets; Actions checks older than the PR's latest `ready_for_review` are ignored, so a finished draft run is never judged, and of several runs of one workflow on the head only the newest counts. Required checks that a project gate posts only after CI (for example a ready-check status) go into the project Git setting "Checks outside CI" (`prWaitIgnoredChecks`) or `--ignore-context`; the wait does not judge them and names their state in the green message. See the work-board skill, section "Waiting for PR CI".

### PR file overlaps

Open linked PRs in the same repository show shared files across different tasks. Configure up to 50 `overlapRules` in Git/PR Advanced settings (the **Highlight shared files** switch, then one row per rule with a pattern and Changed or Added; turning the switch off keeps the rules and disables only rule matches; ordinary shared files are still listed. The switch is the per-project key `git.overlapEnabled`; while it is absent it follows the rules, and `config get` returns the effective value) or `git-config --file`, for example `[{"pattern":"migrations/**","match":"added"},{"pattern":"docs/traceability/*.json","match":"changed"}]`. `changed` highlights shared matching paths; `added` highlights matching additions or rename targets even when their names differ. Patterns support `*`, `**` and `?`. Cards show a marker and PR details list matched files; `show --json` and `pr list --json` include `overlaps`. File lists are fetched during sync only when the PR head changes, capped at 3,000 files with `truncated` recorded. Cached files and overlap results are local and not exported; rules round-trip in export v8.

### GitHub PR/CI synchronization (0.9.0, export v8)

Open **Work Board settings** with the gear icon next to Refresh on the Work Board page, or use **Settings → Plugins → Work Board**. Choose a tracker project, then **Git and pull requests**. Each tracker project has its own repository list (`owner/repo`), optional periodic synchronization (off initially, five minutes when enabled), title discovery, lookback and check/workflow settings. Each GitHub repository discovered in BB projects is a switch that saves at once. **Other repositories** expands a manual `owner/repo` field, an **Add** button and a removable repository list. Every control of the card edits one draft, the whole intended configuration. Switches, rule matches and added or removed entries save at once; typed text (numbers, rule patterns, check names) on Enter or when focus leaves the card, never while typing. Moving to another control of the card commits nothing by itself: a switch or rule match then saves the whole draft with the edited text, **Discard** reverts it, and **Add rule** only adds its row. The values are checked with the server's schema first, and an invalid one is shown and not sent; nothing saves while a new rule has no pattern. A write sends the whole draft with `setGitSyncConfig` `baseConfig` = the stored configuration this page last knew; while it, a **Reload** or a sync is in flight the card is disabled, and on success the base and the draft are exactly what was sent. A clean card follows later reads. A change made elsewhere is caught by the server's `baseConfig` refusal: the edits stay, and **Reload** discards them and shows the stored settings; **Advanced settings** contains lookback, post-merge observation, required checks and workflow names. Check and workflow names are entered as separate removable entries: type a name and press Enter or a comma; a pasted list is split into names. Multiple projects can watch the same repository; multiple repositories and PRs per task are supported. The first connector supports public and private repositories on github.com. Other hosting providers and GitHub Enterprise hosts are not implemented.

The connector reads GitHub using `GH_TOKEN`, `GITHUB_TOKEN`, then the server's existing `gh auth token --hostname github.com`; public repositories can use anonymous access. It never switches accounts, writes PR comments/labels, merges PRs or changes a local checkout. Private repositories need read access to PRs, contents/commit statuses, checks and (for post-merge observation) Actions. Optional protection/review metadata can remain unknown if unavailable; a required-check override avoids requiring additional administration access. Tokens and account data never enter exports.

The compact **Pull requests** list appears below the task properties in the right column (below the content in narrow panels). PR, check, workflow and evidence links use BB’s native URL navigation. Expand a PR row for checks, merge/review details and link actions; the header icons refresh or add a link. **Link PR** in a task card accepts a full canonical GitHub PR URL, a role (**delivers**, **design**, **related**) and optional delivery part `k/m`. Explicit links are confirmed. Whole keys in PR titles and worker-environment metadata produce suggested related links. Environment PRs are suggested only for attached tasks whose whole key (including historical aliases) appears in the PR title, head branch or body. PRs naming only other tasks, or no task key, are skipped; link these explicitly when needed. This does not alter manual links or persistent exclusions. A single-repository project's structured evidence `--pr` can also suggest a reference; bare numbers are ambiguous across multiple repositories. Ordinary PR-body/comment mentions and branch names do not create delivery links. Task key aliases work after prefix changes. Confirm/edit a suggested link to choose its role. **Exclude** persists across polling; **Relink** explicitly restores it. Links survive thread archival and task title changes, and include immutable task/remote PR IDs. Renamed GitHub repositories update their configured path after a successful direct lookup.

Cards in the list, central board and side board show a compact PR/CI summary. Task details on both surfaces show every linked PR, current head SHA, check states, required/optional/unknown requirements, review decision, merge state/queue, unresolved-thread count when available, freshness and errors. CI uses the current PR head, latest check IDs and latest commit statuses; failed, pending, skipped, neutral and cancelled checks stay distinct. Green CI is not a merge approval. These checks describe the PR head; test-merge/merge-group check evaluation and complete signing/ruleset diagnostics are not claimed. GitHub's reported merge blockers are displayed separately.

Task statuses stay owner/agent controlled with one exception: when a confirmed `delivers` PR is open or draft, a linked task in one of the project's `earlyStatuses` (default `todo`, `in_progress`) moves to the project's `reviewStatus` (default `in_review`). Set `earlyStatuses` to `[]` or `reviewStatus` to `null` to turn this off. Automatic merge evidence and other workflow transitions are not implemented. No generic definition of “task complete” is inferred from discovered PRs or their roles.

#### PR lifecycle messages (0.77.0)

Git sync sends the card's working session a short message when a linked PR changes; nobody subscribes. Each message starts with Work Board's origin line and the card key, and is sent once:

- **CI verdict** — every required check of the current head has finished: `EXA-1 · PR #42 CI green on abc1234 (required checks passed).` or `… CI red on abc1234: failed lint, unit-tests.` Required means the `requiredChecks` setting, or GitHub's own requirements when it is empty, minus `prWaitIgnoredChecks`. There is no verdict while any required check is pending, while the requirements are unknown, or when none are required. Success, neutral and skipped count as passed; failure, cancelled, timed out and action required as failed. Each new head gets its own verdict; a head that goes red, then green, then red again on a rerun is reported red and green once each.
- **Merge queue removal** — a queue entry Work Board saw is gone while the PR is still open. The entry's own removal is found on the timeline by pairing it with the one add within ±2 s of the entry's stored enqueue time; the message then gives the removal time (UTC) and GitHub's reason, and for a failed-checks removal up to 5 failed checks of the commit the queue tested (`+N more` beyond that, `and more` or `(first 100 checks inspected)` when only the first 100 checks were read, `none found (first 100 checks inspected)` when none of them failed). When the pairing is not certain or the timeline is unreadable it says `reason unavailable`. It ends with whether the PR was back in the merge queue at that poll. A merge-generated removal sends nothing. A whole queue visit between two polls is not detected.
- **Merged** — `EXA-1 · PR #42 merged as def5678 at 2026-01-01 12:00 UTC.`
- **Deployed** — the first successful push or manually dispatched (`workflow_dispatch`) run of a `postMergeWorkflows` workflow on the base branch whose commit contains the merge, and whose successful attempt completed within `postMergeDays` of the merge. The message asks the session to collect the deployment evidence, run the final check and close the card.
- **Stopped waiting** — no such run within `postMergeDays`: `… Work Board saw no successful deploy run with merge def5678 within 7 days; it stopped waiting.` When the runs could not be read to the end it says it could not verify one instead. No wait starts when `postMergeWorkflows` is empty.

A PR seen for the first time (also right after the upgrade) is only recorded: states it is already in send nothing, and a merge older than `postMergeDays` gets no messages. A failed refresh sends nothing.

A message goes out as soon as the refresh that produced it is saved, while the pass reads the next PRs. Each scheduled pass reads open and draft PRs before merged and closed ones; a PR due for 15 minutes goes first within its group. The deployment search runs after the PR refresh, with one 45-second budget per pass shared by every project: waits go least recently searched first, a wait cut by the budget keeps its progress and resumes on the next pass, and a cut pass never counts toward the three final passes. The log notes how many waits the search advanced and how many it left for the next pass.

PR events go to the card's working session only; the copy to the manager (`prEventsManager`) and its "Copy PR messages to the manager" switch were removed. `config set prEventsManager` is refused with "PR copies to the manager were removed" and `config get` no longer lists it; a lead that is itself the manager gets its own message as the session. At startup, manager copies that were never sent are deleted with a log line each, and one in `sending` or `unknown` is left to the existing settle path. The recipient is the session that opened the PR, chosen by one rule: the PR link's owner, named with `pr link KEY --url URL --owner self` (or `--owner thr_x`; RPC `linkPr` field `ownerThreadId`) when it is live; otherwise the card's only linked session; otherwise the root of the card's session tree, the one linked session with no other linked session among its ancestors (a lead whose readers, critics or executors are linked too; unlinked sessions in between do not count); otherwise the one linked session whose environment is on the PR, when GitHub PR Status could read every linked session's environment. Only `--owner` sets the owner: a plain relink, title or environment discovery and a refresh keep it. When none of these picks one session (several roots, such as two unrelated sessions, with two on the PR branch or none on it, or an environment read that failed or took over 5 s), the message waits as `awaiting_owner`, is checked again every 30 minutes (a recheck that finds a single match sends it) and goes out as soon as `--owner` names the owner; after 24 hours it ends as `no_recipient:ambiguous` and is no longer sent. The session that opens a PR should therefore link it with `--owner self`. A card with no linked session drops the message (`no_recipient`); a thread read that fails, or a chosen session that is stopping, is retried later with a growing delay. Done and canceled cards still get merge and post-merge messages but no CI or queue messages. Two per-project keys control the messages: `prEvents` (`on` by default; `off` stops them) and `prEventsManager` (`off` by default; `on` also sends a copy to the project's attention manager, `config get manager`, unless it is archived, deleted, a side chat or stopping). Read and change them one at a time with `bb work-board config get prEvents --project ABC` and `config set prEventsManager on --project ABC`, or with the **PR lifecycle messages** and **Copy PR messages to the manager** switches in the project's **Git and pull requests** card. `bb work-board pr events EXA-1 [--json]` lists a card's messages and their delivery state (`sent`, `unknown`, `failed`, `awaiting_owner`, `no_recipient`, `no_recipient:ambiguous`, `skipped:<reason>`). A delivery whose outcome is unknown is never sent again; a refused one gets three transport attempts in total (at most two retries). Delivery history is kept for 30 days. A thread counts as a recipient only if it is live itself: an archived owner or session never hands over to its parent, and a link kept only as a parent fallback is no candidate. With no live lead the event is sent to no one (not a parent, not the manager) and is written once as a card comment (`… No live session to tell.`), with the delivery ending as `no_recipient`.

Work Board never closes or moves a card because of these messages: the session collects the evidence and closes the card itself.

```sh
bb work-board git-config --project ABC --json
bb work-board git-config --project ABC --file ./git-sync.json
bb work-board pr link ABC-12 --url https://github.com/example/service/pull/42 --role delivers --part 1/2
bb work-board pr link ABC-12 --url https://github.com/example/service/pull/42 --owner self
bb work-board pr list ABC-12 --json
bb work-board pr unlink ABC-12 --url https://github.com/example/service/pull/42
bb work-board sync --project ABC --json
bb work-board show ABC-12 --json
```

A configuration file accepts `enabled`, `repositories`, `pollMinutes` (1–60, default 5), `lookbackDays` (1–365, default 30), `titleDiscovery` (default true), `requiredChecks` (up to 50 unique names, empty reads available GitHub requirements), `prWaitIgnoredChecks` (up to 50 required check names that `pr wait` does not judge), `postMergeWorkflows` (up to 10 unique names or workflow ID strings) and `postMergeDays` (1–90, default 7). Omitted settings use their defaults. `git-config --file` replaces the whole configuration, not a partial patch. CLI file paths use the invoking machine or `--machine`; credentials belong on the BB server. `pr list --json` includes snapshots and errors; `show --json` exposes the same data as `prLinks` in addition to legacy environment PR checks. The public RPC contract exposes get/setGitSyncConfig, linkPr, unlinkPr, listPrLinks, prSummaries and syncGit.

### Settings one key at a time

Every per-project setting can be read and changed on its own: `bb work-board config get [KEY] --project PREFIX [--json]` lists all keys or shows one, and `bb work-board config set KEY VALUE --project PREFIX` validates and saves only that key, printing `KEY=value`. Keys: `autoArchiveAfterDays`, `staleIdleMinutes`, `statusNotifications`, the read-only `attentionMode` and `manager` (changed by the owner in the project settings, 0.61.0), every repository-check field with a `checks.` prefix (`checks.remote`, `checks.branch`, `checks.script`, `checks.args`, `checks.intervalMinutes`, `checks.timeoutSeconds`, `checks.snapshots`; the read-only `checks.enabled` is the owner's, 0.64.0) and every Git/PR field with a `git.` prefix (`git.enabled`, `git.repositories`, `git.requiredChecks`, `git.prWaitIgnoredChecks`, `git.pollMinutes` and so on; `git.overlapEnabled` returns the effective boolean, derived from `git.overlapRules` while the key is absent). VALUE is JSON or plain text; list keys also take a comma-separated value (`config set git.requiredChecks "CI, Lint" --project EXA`). The same calls are RPC `config.get {projectId, key?}` and `config.set {projectId, key, value}`; for `git.*` keys `config.set` also takes `expected`, the stored value the change was built on, and refuses the write when it differs (the settings page sends it for repository membership and rule matches). `git-config --file` and `project update` keep working.

Global preferences are native plugin settings: `bb plugin config work-board` lists them, and `bb plugin config work-board set startScreen active` or `set badgeInReview true` changes one. Fields (ten): `startScreen`, `openThreadsIn` (`bb` or `agent-hub`), `checksBbCli` and `checksRuntimePath` (the repository-check runner's `bb` path and script PATH; empty inherits the server environment), and one boolean per navigation badge criterion (`badgeOpen` and `badgeWaitingOnOwner` on by default; `badgeInReview`, `badgeNeedsAnswer`, `badgeFailedThread`, `badgeStaleIdle` off). Values saved before 0.44.0 move there once on upgrade. The settings page's General group edits the same fields through RPC `globalSettings.set {values, expected?}`, which writes only the given keys after checking each against its field, so one invalid value rejects the whole patch; with `expected`, a stored value that differs from it rejects the patch too. `globalSettings.get {}` returns every field with its default.

`openThreadsIn` (`bb` by default) chooses where Work Board's own thread links open: session rows, comment authors, thread mentions in descriptions and the open-session buttons. The choices are **bb chat** (`bb`) and **Agent Hub** (`agent-hub`). With `agent-hub` they open the conversation in the Agent Hub plugin; when it is not installed and enabled they keep opening bb chat. `answers`, Agent Hub's former id, is no longer offered; a stored `answers` opens bb chat until Agent Hub is chosen again. Thread mentions inside rendered comment Markdown are routed by bb and always open bb chat.

Periodic scans share repository discovery, revalidate current checks independently of PR updatedAt, retain last good snapshots on errors, use conditional authenticated REST requests and rate-limit backoff, and stop writes after disposal/configuration changes. All open PRs and recent closed/merged PRs are discoverable, within bounded pages (100/page, up to 20). Linked PRs are fetched directly. Old merged PRs stop background fetching after the post-merge window; old unmerged closed links are rechecked hourly to catch reopening. Manual Sync bypasses these observation intervals. A large repository/window can exceed the bounded discovery limit; narrow the lookback or explicitly link a PR. Failed discovery never removes an established link. Snapshots indicate stale state rather than treating an unavailable API as success/closure.

**Post-merge workflows** are optional, read-only push-run observation on the PR base branch. Configure exact workflow names or stable workflow ID strings. A cancelled run remains pending; a later run covers it only if it is the same workflow/base branch/repository and the compare API confirms its commit contains the merge commit. The card then shows **Superseded … covered by run X on commit C**, with the covering run's pending/passed/failed/skipped result. Diverged/behind commits do not cover it. Ambiguous names across workflow IDs yield unknown. This records workflow coverage, not a task-completion or deployment guarantee.

Export v8 adds required top-level `project.json.gitSync` and `tasks/<id>.json.pullRequests` arrays (including exclusions), preserves v7 archival fields, and contains no CI snapshots, credentials, HTTP caches, cursors or last-poll timestamps. Files/directories are unchanged. Imports accept v1–v27; legacy imports without these fields preserve existing local sync settings/links. Conflicting imported links/config require `--overwrite`; missing links are not deletions. Imported snapshots are never trusted—remote state is fetched again. Coordinate downstream strict export checkers before upgrading to the v13 exporter.

## Dispatch and Thread Hierarchy

`bb work-board dispatch KEY --preset NAME`, when called from a thread, makes the new thread a child of the caller (`BB_THREAD_ID`), so lifecycle notifications and archiving follow the hierarchy. `--parent-notifications auto|stuck|off` specifies which child turns wake the parent (without the flag, bb's default value applies); `--no-parent` runs the thread outside the hierarchy (the flags are mutually exclusive). Launching from the UI by a user and `--thread` do not change the parent. Agent recommendations are in the "Building a hierarchy without burning provider limits" section of `skills/work-board/references/hierarchy.md`.

## Sequence claims

Create a project sequence with `bb work-board seq create registry_version --project EXA --next 234 --format '1.{n}'`. Use `seq list`, `seq show`, `seq set-next` and `seq delete` with `--project`. Claim with `bb work-board claim registry_version --project EXA --task EXA-12 [--pr URL] [--another]`; plain output is the rendered value. Release with `claim release registry_version 234 --project EXA --reason 'reason'`. Active claims appear on the task. Claims are idempotent per task unless `--another` is supplied; released values are never reused. `set-next --force` permits a lower counter, but allocation remains blocked until it exceeds all prior claims. Sequence state is not exported or imported, and PR close or merge does not release claims automatically.

## Right Panel Tab and Task Links (0.14.0)

**Work Board** is a permanent right panel tab for the thread, located next to Info and Diff, rather than a closable tab from the “+” menu. A `::task` card opens a task in this tab. The tab remembers what was open in the thread (a task or board) until the app is restarted; a “open task” request from chat executes only once and is not repeated when returning to the thread. The Navigation and Kanban tabs on the Work Board page are registered in the same way (`experimental_tab`), and their IDs remain unchanged. The open task counter is visible on the navigation item again (`experimental_useBadge`).

In bb chat responses, task links use standard Markdown syntax `[EXA-12](/plugins/work-board/work-board/task/EXA-12)`. Clicking the link on a thread page opens the task in the right panel Work Board tab without leaving the chat; clicking with ⌘/Ctrl/Shift/Alt or clicking outside the thread opens the Work Board page in the main area. The `bb work-board show` and `create` commands output it in ready format (the `link` field when using `--json`), and mentioning a task via `@` passes it to the agent. The plugin adds a brief rule about these links to the system instructions for threads in bb-projects connected to Work Board. It appears for threads started or resumed after installation.

PRs from worker environments are read via the built-in GitHub PR Status plugin (`bb--github-pr-status`) in a single batch request: in bb 0.48, `bb.sdk.environments.pullRequest` no longer exists. If the GitHub PR Status plugin is disabled, such PRs are marked as unavailable; explicit PR links and Git synchronization continue to work as before.

## Work Board Badge Counter (0.15.1)

In Work Board settings (Settings → Plugins → Work Board or the gear icon on the Work Board page), the **Navigation badges** switches under General choose what the Work Board navigation badge counts: open tasks and tasks waiting on you (both on by default), tasks in review, tasks with unanswered questions, tasks with failed threads, and tasks with idle threads that lack updates (threshold controlled by the Flag idle threads after setting). You can select multiple criteria: the badge shows the number of unique tasks matching at least one criterion, counting each task only once. The tooltip provides a breakdown, for example, "3 tasks: 2 with unanswered questions, 1 in review". If no criteria are selected, the badge is hidden. Only non-archived tasks are counted; `done` and `canceled` statuses are excluded everywhere. Settings are native plugin fields (`bb plugin config work-board`) shared across all devices; RPC: `getNavigationBadgeCriteria`, `setNavigationBadgeCriteria`, `navigationBadge`. The badge updates on task and thread events, when criteria change, and additionally once per minute when thread idle monitoring is enabled.

### Upgrade and rollback (0.16.0)

Export v9 preserves optional workflow status icons and colors. Imports accept v1–v27, including v8 archives that already contain this metadata. Update strict archive consumers before upgrading. Before rolling back, keep a v9 backup: older releases may reject v9 archives or status metadata; do not remove icons or colors from live data to make a rollback work.

Each project can configure workflow rules with `bb work-board project update PREFIX --workflow-policy-file policy.json` (also accepts `--machine`). RPC clients can set `updateProject({projectId, workflowPolicy})`. The JSON object accepts `bugfixStatus`, `doneStatus`, `inProgressStatus`, `reviewStatus`, `testingStatus`, `planningStatus`, `earlyStatuses`, and `ownerDecisionLabel`; omitted fields use defaults. `earlyStatuses` are the statuses an open delivering PR moves to `reviewStatus`. While a task has an open question, Work Board adds the label named by `ownerDecisionLabel` (default `owner decision`; projects created before 0.47.0 keep `решение владельца`), creating it if missing. Set a status or label to `null` to disable rules that depend on it, or use an empty array for `earlyStatuses`. The default bugfix-to-done transition is rejected because review or testing failed; other exits remain available. Policy travels with project exports.

### Upgrade and rollback (0.28.0)

Export v14 includes optional per-project workflow policy, outcome evidence and deploy PR citations. Imports retain support for v1–v13. Update strict archive consumers before upgrading; keep a backup before rollback because older releases cannot read v10 archives. Diagnostic flags are calculated from local records and are not completion evidence.

### Related tasks (0.29.0)

The Dependencies section has one Add button (pick Blocked by, Blocks or Related, then a task) and lists every link on its own line. Related is for tasks that share context without blocking each other. The link is symmetric, stays within one project and never affects Blocked badges or advisories. CLI: `dependency add KEY --relates-to KEY` and `dependency remove KEY --relates-to KEY`; `dependency list` and `show --json` include `related`. Export v15 carries related links; imports accept v1–v26.
Question creation, answer changes, revisions and deletion reconcile the configured owner decision label with open questions. Manual task label edits, label renames/deletion, policy changes and archive imports do not reconcile existing questions; the next question change does. A null ownerDecisionLabel disables this reconciliation.
`bb work-board list --stale-status` filters diagnostic flags before pagination. List and show JSON expose `staleStatusFlags`; list RPC returns flags separately from task records. These diagnostics use the last recorded thread statuses and PR snapshots, not a live remote check. An unavailable PR snapshot is reported as `pr_state_unavailable`, except that a PR last seen merged stays merged when a later refresh fails (0.55.2); recorded active thread status may be out of date. A task in the review or testing status with no open PR gets `no_open_pr`; in the testing status a merged PR also counts, since testing after the merge is expected (0.55.3). In the review status a PR merged less than 2 hours ago counts too (0.75.0), while the lead collects post-merge evidence; the latest merge time that parses and is not in the future is used, and a merged PR without one gets no grace. After the grace the flag appears, and the attention pilot's 10-minute hold starts then. One request uses one clock: `list --stale-status` selects and shows the flags of the same instant, and a cursor from before an expiry is refused as stale. In the attention ledger `pr_state_unavailable` is raised only after the read has failed for 15 minutes, and at most once per failure episode (an episode lasts while any linked PR has a recorded read error); an unread PR alone raises nothing. Linking a PR whose read failed or never happened asks for it to be read first in the next sync pass, and the server log names the cause of a failed read once per failure streak. Nonexcluded closed PRs produce `closed_unmerged_pr`. A done task clears `no_merge_or_outcome` with structured merge evidence or `bb work-board comment KEY --kind outcome --body '…'`. Existing done tasks with a non-system comment are grandfathered until they change status. Diagnostics never move tasks.
## Card activity (0.18.0)

Card activity is separate from task workflow status. An attached session with both thread and runtime status active makes the card Working; idle or host-waiting sessions stay Attached. This applies to every card linked to that session, including parent links. Unattached sessions never imply card work. Accepted request markers and manual activity start/stop claims are diagnostic context only; they cannot hide or fabricate live execution. Pending owner interactions produce Waiting for owner, and queued card dispatches produce Queued when the session is not executing. A failure to read extra event/request metadata does not suppress verified live runtime activity. Missing thread/runtime data is treated as unknown. Observed execution or agent comments records work history; with no remaining sessions it gives Abandoned, except on done/canceled cards. Active work on terminal cards is warned about. Archive v10 preserves work history, not live claims or queue identities; imports v1–v9 remain accepted.


### Activity diagnostics (0.19.0)

Central and thread task details show the workflow status picker, live activity and attached-session links in a compact panel. Dispatch controls sit directly below it. The new-session preset button is shown only when no session is attached; attached cards keep the existing-session navigation and picker. Wide cards place this group above the properties rail; narrow cards show it inline. Technical explanations and identities are available through CLI diagnostics rather than in the task form.

`bb work-board show KEY` includes activity explanations and links to recent agent reports. `show KEY --json` exposes the same `activity` object as `listTaskCardMeta`: optional `diagnostics` contains `explanation`, `hasWorked`, `complete`, `checkedAt` and `inactiveSessions`; each session's optional `diagnostics` includes the source explanation, runtime/thread status, focused task, turn, request, queue and interaction identities. Diagnostics contain identifiers, not request or interaction contents. Check `complete` before interpreting missing activity; unavailable thread/runtime data leaves unverified sessions Attached; missing supplementary event data does not override a verified active runtime. Work history predating diagnostics records only that work happened, not the exact original execution or detachment event. Agent reports remain in `comments`; no history is fabricated.


### Sessions created outside Work Board

A session created directly in BB is automatically attached to every unfinished agent card explicitly named anywhere in its title, within the linked BB project. Examples: `Designer (Codex): EXA-455 Reference scenes`, `EXA-405, EXA-441`, and `EXA-202+359` (both EXA-202 and EXA-359). Duplicate keys are ignored; existing manual links remain intact.

Created/active lifecycle events attach immediately. Card metadata and thread reads also discover currently running sessions, sharing a bounded read for 10 seconds; titles generated later are picked up on a subsequent refresh. Only running ids are fetched, in batches of at most 200; idle history is not scanned. Manual detachment prevents rediscovery for that card while other named cards can still attach. Archived/done/canceled cards, unrelated projects and unavailable/private side-chat sessions are skipped. A system comment records the exact title reference. Runtime activity continues to determine Working versus Attached. Missing/malformed keys are not guessed. Failed discovery marks diagnostics incomplete without hiding verified execution or falsely marking an orphan Abandoned.


### Advisory checks

Cards, task details, and CLI `list` / `show` expose advisory warnings (`advisories` in JSON). An unresolved predecessor with a confirmed delivering PR that has merged prompts an acceptance-criteria or remaining-work check; the evidence includes the predecessor, PR URL, merge SHA, merge time, observation time and expiry. Related, design-only, excluded and unconfirmed links never count. Evidence requires enabled repository sync, a successful snapshot, and freshness within the configured polling interval; missing, failed or stale data remains unknown.

Agent tasks in `in_progress` with complete activity diagnostics and no live attached session prompt reassignment or queueing. The report includes the latest retained attachment and task activity; removed attachment details may no longer be retained. Session checks expire after one minute. When advice expires, an open board, list or task view rechecks only the affected tasks in one batched metadata read and keeps the last answer visible meanwhile, so a warning does not blink out between checks; a hidden view rechecks when shown again. Advice that could not be rechecked disappears one minute after expiry. There are no extra GitHub requests. PR refreshes invalidate both predecessor and dependent advice. These checks never move statuses, remove dependency links, block commands or send notifications. Only Done satisfies a dependency; a merged PR alone does not.

Label and preset management is available from the top panel: **gear icon → Manage labels and presets → Labels**. The **Plugin settings** item in the same menu opens Work Board settings.

Inline code in a question prompt or step (`` `value` ``) shows as code with a copy button that copies exactly that value. A value of 61 characters or more shows as its own block with a labeled **Copy** button; a shorter one stays inline with the icon. The card header includes a **Copy task link** button next to the key, which copies a Markdown link for pasting into the agent chat; the card does not have a separate duplicate Share button.

### Reports to the parent thread (0.40.0)

`bb work-board report KEY --kind ready|question|blocker|info [--need <text>] (--body <markdown> | --body-file <path>)` queues a report from a child session to its parent. It must run inside a bb thread. A question or blocker requires `--need`, one or two sentences on what the recipient must decide or do; without it, with a blank one, or with one that asks nothing (starting with `nothing`, `none`, `no action` or `n/a` in any case, or a lone `-`), the command exits non-zero, delivers nothing, and points progress to `update KEY --progress`. The need leads the report on its own line as `Needed: …`. A question or blocker is also refused while the reporting thread has its own open owner question on the same card asked within the last 30 minutes; the parent already sees that wait on the card, so the hint points to `update KEY --progress`. `--kind ready` and `--progress` are not affected. The report does not go to the card log; the log keeps evidence, owner decisions and system records. The caller's own `parentThreadId` is woken with `queue-if-active`, and the message starts with `KEY · KIND`. If the parent is busy and its last queued message is a Work Board notice, the report is appended to it instead of queued separately. When the caller is the card's session, the report (led by **READY**, **QUESTION** or **BLOCKER**) also replaces the card's Current state; a line starting with `Handoff:` in the previous Current state is kept above the report, and a report over 4 KB is cut there and ends with a pointer to the parent thread. A helper, meaning a thread whose parent is already attached to the card, only wakes that parent and leaves Current state alone. A thread without a parent, or with an archived parent, gets an error and nothing is saved. If waking fails, Current state stays replaced and the command exits 1 with a hint to use `bb thread tell <parent> --mode queue`. Progress is not a report kind: `update KEY --progress` replaces the card's state note and wakes nobody.

Project setting `steerReviewerVerdicts` (`off` by default; Settings, Manager, "Steer reviewer verdicts into the lead's running turn"; `bb work-board config set steerReviewerVerdicts on --project PREFIX`) delivers reviewer verdicts to the lead with `steer-if-active` instead of the queue, and skips the merge into a queued Work Board notice, so a verdict can overtake an earlier queued report of the same child, which stays unchanged. It covers a `ready` or `blocker` report from a child whose direct parent holds the card and whose first brief for that very card names the role `reader` or `critic` (any other role, a missing or unreadable role, `question` and `info` stay queued), and an agent reviewer's version-bound plan approval or changes request, sent to the primary recipient only (the author copy, the owner's decisions, reviewer wakes and plan state notices stay queued). The setting is local to the machine and is not part of the archive.

`--kind info` tells the parent about a meaningful milestone with no action requested. Pass a nonblank body of at most 4,096 UTF-8 bytes that passes the secret guard and omit `--need`. Info appends to the last eligible editable Work Board notice while it remains queued or waiting. Otherwise it sends with `queue-if-active`. It leaves the card, Current state and thread links unchanged and works during an open owner question. Retry the command if delivery fails.

A session that took its card by message is not attached by the title scan. Its first ready, question or blocker report, or its first `update --progress`, attaches it to the card when the thread has a parent, is not attached yet and is not a helper. Top-level threads such as a manager and helpers are never attached this way; other updates never attach.

### Children's state notes (0.41.0)

`bb work-board children [--thread <id>] [--all] [--json]` lists the open (non-archived) child threads of the invoking thread, or of `--thread`. For each child it shows the unarchived cards it is linked to, excluding Parent thread fallback links, with each card's status and Current state note (`progressNote`, `progressUpdatedAt`). Done and Canceled cards are hidden unless `--all` is given; each child reports how many it hid in `hiddenFinishedCards` (0.41.1). The text output shortens each note to one 200-character line; `--json` returns full notes. It reads one page of 200 children (`truncated: true` when there may be more) and wakes nobody.

### Held cards are not stale (0.41.2)

An in-progress card that has an unfinished blocked-by predecessor (one in any status except Done, including Canceled) is held by rule. It no longer gets the `no_active_thread` stale flag or the `no-live-session` advisory. A card with an open owner question (unanswered, not superseded and not withdrawn) waits for the owner and does not get the `no_active_thread` stale flag either; the flag returns once the question is answered or withdrawn and no thread works on the card. An in-progress card with no live thread, no unfinished predecessor and no open owner question is still flagged.

## Check readiness

In project settings, turn on **Check readiness** to require a smoke note when someone adds, replaces, reopens or changes the prompt or steps of an owner check. Record what you ran and observed in the environment the owner will check. If the owner's steps run in a deployed environment, the observations must come from that environment itself (20–2000 characters). For a card without UI, include the command and its result.

```sh
bb work-board question add EXA-1 --kind check --prompt "Does Save work?" --smoke "Saved a draft and reopened it successfully."
```

The smoke note is a card comment. `--beyond-design` (RPC `beyondDesign`) is deprecated: it is still accepted and stored, but never required or shown. The switch defaults to off. The CLI can read it with `config get checkReadiness`. Direct RPC callers can change it or clear an answer because the platform cannot distinguish them from the owner panel.

## Done after review

In project settings, the owner can enable **Done after review** (`doneRequiresReview`, default `off`). Read it with `bb work-board config get doneRequiresReview --project EXA`. An agent entering Done, including a custom Done status or a move from Canceled, needs a real review, not a pass through a review status.

- **Done only from chosen statuses.** The owner can choose the statuses an agent may move a card to Done from (`doneFromStatuses`, default none, which means any status): in project settings, "Done only from" appears under the switch with chips and a "+ Add status" select, and the hint names the project's real statuses. With a list, a move from any other status is refused first, naming the allowed statuses and the card's own, and the review below is still required from an allowed one. Closed statuses (Done, Canceled) cannot be chosen, and a status that is deleted or becomes closed drops out of the list. A card moved in from another project arrives already in Done, so with a list it is refused for an agent. Read it with `bb work-board config get doneFromStatuses --project EXA`; the owner or an agent sets it with `bb work-board config set doneFromStatuses in_review,in_testing --project EXA` (a JSON array or `a, b`; `[]` clears it). `bb work-board project show EXA` prints "Done only from". Only the owner turns the switch itself on or off.
- **Cards that deliver PRs.** Each PR the card delivers (confirmed `delivers` links, plus every PR a `merge` evidence record names) needs an approving `review` or passing `qa` comment that names the PR and its gate head, from a thread that is neither the mover nor a known author of that PR. The gate head is the merged PR's final head, the head of a current open snapshot, or the head of the `merge` record when there is no snapshot. With no current snapshot the move is refused and says to run `bb work-board sync --project EXA`. An approval older than the last In Progress still counts when it matches the gate head.
- **Cards with no PR.** They need one approving review from a thread other than the mover, recorded after the card last entered In Progress.
- **The reviewer records it itself.** An approval counts only when `evidence.recordedByThread` equals `evidence.thread`, so the review's own thread ran `comment --thread <self>`. A record made by another thread (the mover, the manager, the panel) or an older one without `recordedByThread` is kept and shown but does not count; nothing is rewritten. `comment --kind review|qa --thread <X>` from another thread still saves the comment and prints a one-line note saying so (`--json` is unchanged). Gate decisions log `recordedByThread` and `selfRecorded` for each approval.
- **Refusal.** It lists what is missing per PR and shows `bb work-board comment EXA-1 --kind review --pr 12 --head <sha> --verdict approve --thread thr_example --body "..."`. The refusal names the reader that must record its own review (or says a named reader cannot count and asks an independent reviewer), with one command per PR. Otherwise the owner can move the card on the board.
- **Authors are positive evidence.** They are the PR's first explicit owner (the thread that opened it: `pr link KEY --url URL --owner self`), claimed once per tracker and PR and kept across relink, unlink and handover; the owner a non-excluded link names now, read live (correcting a mistaken routing owner removes it, and notification routing is unchanged); and threads that declared their own contribution. A thread that only shares a checkout or environment of the PR is not an author, and a Reader label does not exempt a contributor. Declaring is optional and the gate never requires it. A thread records its own contribution with the native agent tool `work_board_pr_contributor_add {key, url}`: it declares only the calling thread (the host supplies it per call; there is no actor or target argument), the thread must be attached to the card, and the PR must be linked to it. The tool takes effect from the next session start, and no CLI command or RPC does this, because both carry a thread id the caller chooses. Declarations record the thread and time, are idempotent, survive detach, archive, relink and handover, and move with the PRs a card family links when it moves to another tracker; there is no removal. A writer nobody recorded stays unknown, can still approve, and a Done entry with no known author ends in `(no author known)`; an independent eligible reviewer, or the owner moving the card, still passes. If the author records cannot be read, the move is refused with a retryable message. The decision record lists each author with source `baseline`, `owner` or `declared`. Upgrading retires the former checkout-based author marks and seeds the baseline from the owners of the current links; stored gate decisions and review receipts are unchanged.
- **Merge records.** Recording a `merge` confirms the card's single unconfirmed or discovered `related` link for that PR as `delivers`, and writes a system comment. A manual role, an excluded link, or a number shared by several links is left alone, and Done is refused for a shared number until one link is removed.
- **Audit.** Every agent attempt at Done, passed or refused, is kept in a local decision record (links, merge records, gate head, snapshot state, authors and approvals used). A passed Done entry ends in `(review: #12 approve@1a2b3c4 by thr_example)`.

Agents must create new cards in another status first. On a project move, each family member newly considered done must qualify. Entering Canceled, owner moves on the board and automatic moves stay free of this gate. Raw RPC callers that omit `agentThreadId` have the same access as the panel.

Archive v26 adds `project.doneRequiresReview` and v27 adds `project.doneFromStatuses`. Restoring a new project uses the saved settings (older archives default to off and to any status; the list is filtered to the project's open statuses, and an archive below v27 that carries it is refused). Existing projects retain their local setting on overwrite. The review log, author threads, gate decisions and link history stay local, and replaying an approval comment never qualifies a card.

### Automatic In Review

A card in Todo or In Progress moves to In Review by itself when a PR it delivers becomes ready for review: the snapshot is open and not a draft, and the PR is new to the card, was a draft or closed before, or has a new head. The history entry reads `Status changed to In Review by Work Board (owner/repo#12 ready for review at 1a2b3c4)`. A card an agent moved back to In Progress to fix findings stays there until a new head arrives. Drafts never move a card, `in_testing` and later statuses are never pulled, and a `bugfix` card moves only for a head pushed after a reviewable one. A card whose plan gate blocks the move is tried again on the next poll.

### Check receipts

On the primary host, save the registry as UTF-8 JSON in `~/.bb/work-board-receipt-validators.json` under the BB server user’s home directory. For example:

```json
{"example":{"argv":["/opt/validation/check"],"cwd":"/opt/validation"}}
```

Work Board reads the file on each validation, so edits take effect without a restart. A missing file means there are no registered validators. An unreadable or invalid file prevents gated writes. Keep the program, its dependencies and its directory under the owner's control. In project settings, enable **Check receipt**, enter the registered ID, timeout (5–300 seconds, default 60), and a hint telling agents how to produce the receipt. Optionally scope checks with a URL path regex such as `^/canvas/` and a wrapper such as `/_frame?src`. A wrapper follows one same-origin parameter value once. Ordinary queries and fragments do not count. Link hosts such as `127.0.0.1` (one row each, `linkHosts`; **Link wrappers** are rows too, `linkWrappers`) limit the pattern to absolute `http`/`https` links on those hostnames, on any port. Relative and protocol-relative (`//…`) links then never count. Without link hosts, the path alone decides on any host. In Settings, hosts and wrappers are rows with × and an add row (Enter or ✓); a value in the add row that is not added, an empty row or a duplicate disables **Save check receipt** and a line under the list says why, so nothing is saved or dropped unintentionally.

An agent can enable Check receipt with a host-registered validator. For example,

```sh
bb work-board config set checkReceipt '{"validatorId":"example","hint":"Generate a receipt","linkPathPattern":"^/example/"}' --project EXA
```

To tighten the setting, pass the full value. Keep the validator, timeout and hint, and either retain the pattern and all existing wrappers (adding wrappers is allowed), or remove the pattern to cover every check, including checks without links. Without a pattern, any wrapper list is allowed. Each changed value requires a current host registration. Only the owner can disable the setting or make other changes in project settings.

An agent supplies `--receipt <file>` on check add, supersede, reopen or changes to prompt or steps. The CLI reads up to 256 KiB of UTF-8 from the caller's machine. With readiness enabled, supply its flags too. A scoped clear uses reopen, and moving cards into a gated project requires withdrawing their open scoped checks first.

The registered program runs without a shell. Its UTF-8 JSON stdin has this shape:

```json
{"version":1,"action":"add","project":"EXA","task":"EXA-1","question":{"id":null,"revision":null,"prompt":"Check [preview](/canvas/example)","steps":[],"links":["/canvas/example"]},"callerThreadId":"thr_example","callerWorktree":null,"receipt":"receipt text"}
```

Update and reopen carry the pre-write question ID and revision. Supersede adds a `predecessor` with its ID and revision. A local caller's worktree is data for inspection only. Never execute code from it. Exit zero with a fresh non-empty stdout verdict line (up to 500 characters). Work Board records the line verbatim and the SHA-256 of the original receipt bytes alongside the saved check revision. Reused verdicts and stale validations are refused.

The normal CLI enforces this workflow. BB cannot authenticate panel actions separately from raw RPC calls. A raw client can omit or substitute its thread or select or disable a registered validator. An archive can introduce an open check. Work Board exposes no RPC to write the registry. Local agents running as the server user have the same filesystem access and can edit it. The setting and verdict ledger stay local, and changing the selection is logged.

### Pausing work

When an unfinished card is waiting, use `bb work-board pause EXA-1 --reason "waiting for a release" --for 2h` (at least 1 minute, no upper limit; `m`, `h` or `d`). `bb work-board resume EXA-1` ends the pause; `bb work-board pause log EXA-1 --json` shows its history. A message that starts a turn on the linked thread, or a status change, also ends it; `pause` names those linked threads in its output (`endsOnTurnOf` in `--json`, the caller first); a Work Board reminder never does, and one that went stale while queued is deleted instead of delivered. Pauses suppress stale-status pilot notices while they last.

When a manual pause runs out, its setter hears about it once; if the setter and its live ancestors cannot be told, a pause the owner set goes to the manager (who acts for the owner), but one a thread set is written on the card instead and never falls back to the manager.

A paused card reads **Paused** as its activity state (`activity.state: "paused"` in `show --json`, the board metadata and `taskActivity`), in place of Abandoned, Assigned and Queued; Working, Waiting for owner and Error still win, and a done or canceled card is never Paused. Removing the pause restores the earlier state. The task page, the side panel and the board show the pause as a Paused block (a chip on a board card, its reasons in a tooltip): a predecessor is a link to its task, an owner question is a link that scrolls to it on the card, and a pause that waits on something already resolved says so until the next check ends it. Each pause in the card metadata (`listTaskCardMeta`) may carry `targets`, the tasks or questions it waits on now; the stored reason, the pause log and the A/B data are unchanged.

In projects with automatic pause enabled, an idle linked thread's background commands, agents and workflows pause its card until the work ends or eight hours pass. Held and owner-question waits are recorded as well. Automatic pause is Off or On in Manager settings (`updatePauseMode` and `config set autoPause` take `off` or `on`; `ab` is refused with "the A/B trial was ended; choose on or off", and a stored `ab` reads as On). Every card of a project with it on is treated: the executor receives a notice first and has ten minutes to act before the manager is told. The A/B trial is ended: the `pause report` command, the `pauseReport` RPC and the card's control-arm line are gone (the tables the report read stay, because migrations are append-only).

A project receives no missing-PR flag until any card in that project has had a PR linked; excluded PR links count too.

## Strict planning

In project settings, **Plan freeze and Recap** (`strictPlanning`, default `off`; shown when planning is on) turns on two rules. Read it with `bb work-board config get strictPlanning --project EXA`; `bb work-board project show EXA` prints a "Strict planning" row. An agent, such as the project's manager, may turn it on with `bb work-board config set strictPlanning on --project EXA`; turning it off is the owner's, in the project settings (`config set … off` is refused with `owner_only`). While it is off, every path behaves as before, and `--kind` on plan writes is accepted and ignored.

- **Recap.** The Recap is a field of the plan, not a part of its body, for the owner's information: what he gets and sees, what is out of scope, and the assumptions. Use short Markdown sections with headings, sentences or bullets, and inline code for paths and commands. Skip tables. After the reviewer approves, the lead sets it with `bb work-board plan recap KEY (--file PATH | --body TEXT)` (RPC `setPlanRecap {taskId, body, author}`; at most 4 KB, through the secret guard; `--clear` removes it, and with no input the command prints it). It creates no plan version, needs no base version, is allowed in any plan state (a frozen plan included) and writes the card comment `Recap r<N> by <author>`. `recap_revision` only grows: every set and every clear is the next revision. Work does not wait for the owner: in a strict project the approval message to the lead ends with `Write the Recap for the owner now: …`, and while an approved plan has no Recap, `show KEY` and `plan show` carry the advisory `Recap missing: write it with bb work-board plan recap KEY` (`recapWarning` in `--json`; it never refuses anything).
- **Waiting on me and the acknowledgement.** A card is waiting on the owner when the project is strict, the plan has an `approvedVersion`, it has a Recap, and the current revision is not acknowledged: the reason is `Read the recap`, with a link to the Plan card (`waitingReason` and `waitingLink` in `list --json` and `show --json`, the text column, and `recapWaiting` in `questionCounts`). The Plan card and the Plan tab show the Recap block with its state (`Not read yet`, `Read by <owner> · <time>`, `Changed since you read it`) and an **Acknowledge** button; an acknowledged Recap folds to one line with an `Acknowledged` badge. The owner acknowledges with RPC `acknowledgePlanRecap {taskId, revision, author}` (an agent author is refused, and so is the hidden `plan acknowledge-recap` from a thread); a revision that is not the current non-empty one fails with `stale_recap`. Acknowledging messages nobody and writes the comment `Recap r<N> read by <owner>`; clearing leaves the old acknowledgement in place, and it acknowledges nothing current. A new Recap set brings the card back to Waiting on me; plan edits alone do not. The head carries `recap: {body, revision, updatedAt, updatedBy, acknowledged, acknowledgedAt, acknowledgedBy, firstAcknowledgedAt, waiting}` (null while strict planning is off) in `getTaskPlan`, `plan show --json` and `show --json`; `firstAcknowledgedAt` is set once and never cleared.
- **No gate.** `plan submit` has no Recap check (the `recap_unconfirmed` refusal of 0.126–0.127 is gone); the open-decision refusal and the state rules are as in 0.125. The keep metric counts a card as gated when it has `recap.firstAcknowledgedAt` or a confirmed `spec` question of release 0.126.0. Only the owner answers such a stored question (`Only the owner answers an understanding question`, through the context thread and `BB_THREAD_ID`).
- **Carry-over of 0.127.0.** An appended migration copies the `## Recap` section of a plan whose Recap field is empty into the field as revision 1 (set by the plan's last author, at its `updated_at`); when the 0.127.0 confirmation matched that text it becomes the acknowledgement of revision 1. Independently of any match, every plan with a first confirmation time keeps it as `firstAcknowledgedAt`. The section stays in the plan body, and the old columns stay unused.
- **Approved plan freeze.** Every approval (a reviewer's `plan approve`, the owner's approval and the owner setting the state to approved) records `approvedVersion` and `approvedAt`, and the first one `firstApprovedVersion`; they are in `getTaskPlan`, `plan show --json`, `plan log --json` and `show --json`. `bb work-board plan show KEY --approved [--json]` prints the approved version (`KEY has no approved plan version` otherwise). Once a plan has an approved version, an agent's `plan set`, `plan edit` and `plan restore` need `--kind defect|scope` (RPC `editKind`), in every state, a draft after a defect fix included; a person in the Plan tab is never refused. Without a kind the write is refused with `plan_frozen`. `--kind defect` saves as usual, returns the plan to draft, writes `defect fix of approved v<A>` in the version comment, and goes back to the reviewer as the diff from the approved version when submitted. `--kind scope` is saved too (version comment `scope change of approved v<A>`), returns the plan to draft and sets `scopeChangedAt` to its time (each scope change moves it to the latest); every approval clears it. The plan goes to review as usual, the reviewer is asked to review the whole plan, and after the approval the approval message asks the lead to update the Recap for the new part (a changed Recap is waiting on the owner again). The project's manager (the `manager` setting) is told once with a delivery receipt, and the output states whether it was told, the delivery failed, or there is no live manager (`notice` in `--json`). The project setting `notifyManagerOnPlanScopeChange` (`on` by default; Settings, Manager, "Tell the manager about plan scope changes"; `bb work-board config set notifyManagerOnPlanScopeChange off --project PREFIX`) turns this notice off: the change is still saved and logged on the card, nobody is looked up or messaged, and `notice.outcome` is `disabled` (a value added to `told`, `failed`, `gone` and `none`). The setting is local to the machine and is not part of the archive. Every scope change is logged as a system comment on the card.

Archive v30 adds the plan's Recap field (`recapBody`, `recapRevision`, `recapUpdatedAt`, `recapUpdatedBy`) and its acknowledgement (`recapAckRevision`, `recapAckAt`, `recapAckBy`, `recapFirstAckAt`), and drops the v29 columns `recapConfirmed*`, `recapRequested*` and `recapFirstConfirmedAt`; v29 added the plan's `scopeChangedAt`, and v28 added `project.strictPlanning` and the plan's `approvedVersion`, `approvedAt` and `firstApprovedVersion`. A v29 import maps the way the migration does: it takes the `## Recap` section of the imported body as revision 1, a matching confirmation becomes the acknowledgement, and `recapFirstConfirmedAt` becomes `recapFirstAckAt` whether or not the section matches. A new project takes the saved setting (older archives default to off); an existing project keeps its own. A v28 import is accepted: the retired `specLabels` is ignored and a pending `scopeQuestionId` becomes `scopeChangedAt` (the approval time). An archive below v30 that carries a v30 field, below v29 a v29 one, or below v28 a v28 one, is refused, and an older plan gets its approved versions derived from its state and review history. Update strict archive consumers before upgrading to the v30 exporter.

Archive v31 is written only when a check was replaced across cards: its question graph then spans two cards, so the archive validates all question links of the tracker together (both ends in the archive, each question on its own card, reciprocal links, checks only, no cycles, a rejected predecessor on a cross-card link). Every other snapshot stays v30, and v1–v30 still require a same-card chain in the archive; an older reader refuses v31 as unsupported. An import checks the destination tracker's whole question graph after the merge, so a v30 import that leaves a local cross-card link intact works, and one that drops or rewires one end is refused with nothing written. Task counts and the question fields (`kind`, `history`, `answeredBy`, `supersededBy`) keep their meaning.
