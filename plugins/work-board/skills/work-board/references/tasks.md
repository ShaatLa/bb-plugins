# Task commands and handoff

Create a card at the end of the project queue without a lead with `bb work-board create --project EXA --title "Work" --queue`. Add one or more predecessors with repeatable `--blocked-by EXA-1`. The card, dependencies and queue entry are committed together; creation fails if any part fails. `--queue` is unavailable when triage is on: the manager queues the card through triage. Only the manager or owner may subsequently move or remove a card without a lead.

## Work a task

1. Before starting, run `bb work-board preflight ABC-12 --with-dependencies` once.
   It lists every dependency link and your stored [role](threads.md#session-roles),
   plan state and waits. Only Done satisfies a predecessor. Report blockers,
   including canceled or reopened predecessors.

   Run `bb work-board preflight ABC-12` again after an attach or a role change. Use
   `bb work-board show ABC-12 --brief --role-guidance` for project role guidance, or `bb work-board show ABC-12 --brief` if you need the description.
   Read decisions (`decision context ABC-12 --json`), the plan (`plan show ABC-12`),
   history and attachments with their own commands.
   Read the brief before any comments.

   For other reads, reuse the same card's answer while it is current.
   After a change or wait, refresh only what you need.

   - For status, stored role, plan state or wait flags, use `bb work-board preflight ABC-12`.
     If it answers the question, stop. `Next` suggests checks for starting work.
     Verify missing or unknown information before relying on it.
   - For the description, Current state, start guidance or questions, skip
     `preflight` and use `show ABC-12 --brief`. It includes full open questions
     and compact answered questions. For the plan text use `plan show ABC-12`.

   The brief already lists attachments, subtasks, labels, priority, attached
   threads and PR links. Prefer text unless scripting.
   Omission hints name commands for comments, evidence, full questions/history
   (`question list ABC-12`) and per-check PR details (`show ABC-12 --json --comments 0`). JSON puts
   those commands in `more`. Add `--comments N` for the latest N of all kinds.

   The responsible session replaces Current state at each milestone and hand-off:
   done, next, blockers, links to key comments/attachments. Do not append a log;
   keep history in comments. Sub-sessions do not write it. Use
   `update ABC-12 --progress "..."` or `--progress-file <path>` (invoking machine),
   or `--clear-progress`. The note is limited to 4 KB UTF-8 and secret-guarded;
   saving changes neither status nor comment history.

   Ordinary `show ABC-12` displays the comment count and latest ID without comment bodies.
   Add `--comments N` to include the latest N; `show --json` still includes all
   comments by default. Read comments newest page first:
   ```sh
   bb work-board comment list ABC-12 --preview --limit 20
   bb work-board comment show <comment-id>
   bb work-board comment batch ABC-12 --id <comment-id> --id <comment-id>
   bb work-board comment list ABC-12 --after <latestCommentId> --cursor <nextCursor>
   ```
   Use a preview page to find comments, `comment batch` when you already know
   several IDs of one card (such as the evidence IDs in a report) and
   `comment show` for one full record. `batch` returns what `show` returns for
   each ID, in order; a missing or another card's ID is only marked unavailable.
   It takes at most 20 IDs.
   Preview shows IDs, time, kind, author, UTF-8 size and 200 collapsed characters;
   `comment show` returns the full comment and attachments. List hides system
   comments by default and reports `hiddenSystem`; include them with repeatable
   `--kind user --kind agent --kind system`. IDs in full `show` and lists support
   `comment show`, `--after` (strictly newer) and `--cursor` (strictly older).
   Both boundaries resolve before kind filtering. JSON reports `latestCommentId`
   of any kind (also in `show`) and `nextCursor`, null when the window is exhausted.
   An unknown boundary requires restarting without that option.

   For project-wide discovery, `bb work-board list` returns at most 100 rows by
   default. Pass `--limit 1-500`; in JSON, continue with `nextCursor` via the
   same filters/sort and `--cursor <value>` (human output prints the exact
   continuation option). A task-list mutation makes an old cursor stale, so
   restart without it.

2. Fetch every relevant attachment before making assumptions about it:

   ```sh
   bb work-board attachment get <attachment-id> --out <path>
   ```

3. Do the work. At each milestone replace Current state
   (`update KEY --progress`: done, next, waiting for). Post a comment only for
   results and evidence, such as a completed investigation or an
   implementation ready for validation, one per real milestone. Only the session responsible for the task (the
   attached worker) comments on it; a sub-session reports to the configured card roles
   and the responsible session folds its result into its own
   milestone comment. Keep a comment to the outcome, evidence and next step:
   an agent comment over the project setting `maxAgentCommentKb` (default 8 KB)
   is refused; `--kind` evidence comments are not limited. Record decisions in
   the description or plan, attach long material as a file (`attachment add`,
   step 4) and comment a short summary that points to it:

   ```sh
   bb work-board comment ABC-12 --body "Implemented the change; focused validation now passes."
   ```

   Add `--notify` only when the new comment should be delivered to the thread
   that authored the task's most recent agent reply. This resumes an idle
   recipient; with no prior agent reply, the comment is recorded without
   targeting an unrelated thread. In agent context, the new comment keeps the
   current thread identity and an explicit `--author`, while delivery still
   targets the prior latest responder rather than the new comment itself.

4. Attach result artifacts that belong with the task, such as reports,
   screenshots, patches, or generated files:

   ```sh
   bb work-board attachment add ABC-12 --file ./report.md
   bb work-board attachment add ABC-12 --file ./screenshot.png
   ```

   Read `attachments.md` for comment attachments, initial files,
   removal rules, and machine selection.

5. Set the status to match the completion criteria. Use `done` when they are
   met, or the project's review status (`workflowPolicy.reviewStatus`, default
   `in_review`) when required review remains:

   ```sh
   bb work-board update ABC-12 --status in_review
   ```

   Change task hierarchy with `bb work-board update ABC-12 --parent ABC-10`, using
   either a task key or ID for the parent. Promote a subtask to the top level
   with `bb work-board update ABC-12 --no-parent`; the two parent flags cannot be
   combined.

   Move a task and its sub-tasks to another tracker project with
   `bb work-board move ABC-12 --project XYZ`. The task gets a new key in that
   project; the old key keeps resolving, so use the new key from then on.

   If the work cannot proceed, leave the status accurate and put the specific
   blocker, what you tried and what would unblock it in Current state. If the
   owner must decide or check something, ask with `question add`; a child
   thread also sends `report --kind blocker` to the configured recipients. Do not mark a
   blocked task complete.

6. Delegated threads are attached automatically. If this thread was not
   delegated from Tasks, attach it yourself so the task shows the active work:

   ```sh
   bb work-board attach ABC-12
   ```

   On handoff or replacement, detach the outgoing thread so `bb work-board threads ABC-12` (live threads
   first, newest first) stays accurate. Omit `--thread` to detach the current
   thread:

   ```sh
   bb work-board detach ABC-12 --thread thr_dead_predecessor
   ```

### Taking, handing off and finishing a task

One task has one responsible worker session at a time; the board shows it as the attached thread.

- **Take.** When you start real work on a task you were not delegated from Work Board, `bb work-board attach KEY` first, then follow the start hint and any planning gate. Delegated sessions are already attached; still set the status when work actually starts.
- **Hand off.** If you stop before the completion criteria (passing it to another session, or blocked on the owner), write the exact state and next step into Current state (keep or add a `Handoff: <path>` line), leave the status accurate, and `bb work-board detach KEY` unless you stay responsible. Do not leave a task attached to a session that will not continue it.
- **Finish.** Set `done` or the project's review status per the completion criteria. No detach is needed: links stay as history.
- **Sub-sessions** (reviewers, researchers, fix sessions you spawn) do not comment on, attach to, or change the status of the task; they reply to their parent thread, and the responsible session records the result on the task once. Every comment is kept forever and travels with Git snapshots, so many writers on one card make it slow to read and too large to export.
- **Orchestrators** (a manager session that only delegates) do not attach themselves to the tasks they hand out. If a worker session disappears while its task is unfinished, Work Board attaches the worker's parent as **Parent thread** so the task stays accountable; a new worker attaching replaces it, and finishing the task (done or canceled) releases it automatically. Project-specific status rules (who moves a task to review, testing or done) belong to the project's own workflow docs and Work Board workflow policy, not to this skill. A manager keeps cards in one project queue, assigning a lead with `bb work-board queue add KEY --thread <executor>` or leaving it unset with `bb work-board queue add KEY --start`; `queue list --all --project P` shows the global order, as described in the [delegation reference](delegation.md).

When you take a task from Backlog or Todo, move it as `bb work-board show` suggests (In progress, or the planning status when the project requires a plan) before you start; its epic follows automatically.

## Link tasks in responses

When your reply to the person mentions a task, write the key as an inline
Markdown link, including for a task you just created:

```md
Fixed in [ABC-12](/plugins/work-board/work-board/task/ABC-12).
```

`bb work-board show KEY` and `create` print this link (`link` in `--json`).
In a thread, clicking it opens a task tab in that thread’s right panel. A plan link opens a separate Plan tab. Use it only in bb chat; GitHub, Slack and task
comments take plain keys.

When the person needs the live status card, emit this leaf directive on its
own line instead:

```md
::task{key="ABC-12"}
```

`key` is required. Optionally add `title="…"` as a display fallback shown
while the card loads and when the key no longer resolves. The card shows the
live status, title, and priority, opens a task tab in that thread’s right panel. A plan link opens a separate Plan tab. Emit one directive per
line; each renders its own card.

`bb work-board show KEY` and `create` print this link ready to copy. Use `::task{key="EXA-12"}` on its own line only when the person needs the live status card.

## CLI conventions

- `bb work-board --help` lists every command, and `bb work-board <command> --help` prints
  that command's arguments, accepted values, and limits. Both exit 0.
- `--project` takes a tracker project prefix or id such as `ABC`, never a bb
  project id (`proj_...`). `bb work-board project list` shows both columns.
- `bb work-board status` reports the plugin's name and version. A task's workflow
  status is `bb work-board list --status <status>` and
  `bb work-board update ABC-12 --status <status>`.
- Repeatable options (`--label`, `--status`, `--priority`, `--add-label`,
  `--remove-label`) accept a repeated flag or one comma-separated list.
- Unknown options and stray arguments are errors, never ignored, and every
  missing required value is reported in one error. A failing command run with
  `--json` prints `{"ok":false,"error":{"code","message","hint"?}}` on stdout.

## Compact reads

These commands read recorded evidence. They do not discover sessions, refresh GitHub or grant permission to start.

- `bb work-board preflight EXA-1 --with-dependencies --json` is the start check: status, stored role, plan state, active exemption, triage route, owner wait, pauses, the next step, and `dependencies` with every `blockedBy`, `blocks` and `related` link, as `dependency list` returns them. A failed dependency read fails the command.
- `bb work-board preflight EXA-1 --json` refreshes the same summary without the link lists. It samples up to ten predecessors, unmet first.
- A missing caller is unknown. A stored assignment (`session.state`, `session.role`) does not establish liveness. `session.inCatalog` concerns new assignments. A lead or planner can retain duties after the role leaves the catalog. A former lead is historical. Each action checks permissions.
- `bb work-board attention --project EXA --limit 50 --json` scans non-archived cards in manual order, including epics and subtasks. It returns `scanned`, `items` and `nextCursor`. Each item carries the key, status, owner waits, stale flags, unknown evidence, the unmet count and up to ten unmet keys. Check `unknown` even when there are no stale flags. An unread PR can coexist with a known open one.
- `--limit` counts cards scanned before filtering (1–100, default 50). Continue with the same project and `--cursor` until `nextCursor` is null, even if `items` is empty. Each page reflects its own read time. Restart without a cursor if the list changed. Use `show KEY --brief` for missing card details. Drop `--json` for compact text.

## Source of a new task

If `sourceRequired` is on, pass `--source owner` (optional `--source-note` and `--source-url`), `--source card --source-card EXA-1`, or `--source session --source-note "What was found"` to `bb work-board create`. URLs must be HTTPS. Sources can also be supplied when the setting is off. Epics are exempt. Plugin-created and split cards are attributed automatically.
