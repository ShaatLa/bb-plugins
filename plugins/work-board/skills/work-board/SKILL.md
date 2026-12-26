---
name: work-board
description: "Work on or manage records in Work Board, including task keys such as ABC-12."
---

# Work Board

## Before starting

Run `bb work-board preflight KEY --with-dependencies` once (`--json` for scripts). It checks stored facts only: every `blockedBy`, `blocks` and `related` link, card status, your role and attachment, plan state, version and exemption, triage route, owner wait, pauses and the next step. `Unknown` lists what it could not establish. If the command fails, do not treat the card as ready. Only Done clears a dependency. Report blockers, including canceled or reopened predecessors.

It includes no card texts. Read what you need separately:

- Description, Current state, questions: `bb work-board show KEY --brief`; project role guidance: `show KEY --brief --role-guidance`.
- Decisions: `bb work-board decision context KEY --json`.
- Plan: `bb work-board plan show KEY`.
- History and attachments: see below.

After an attach or a role change, and to refresh status, plan state or wait flags, use `bb work-board preflight KEY` alone. To recheck only the links, use `bb work-board dependency list KEY --json`. Otherwise reuse current answers for this card.

Scan owner waits, stale status and unmet dependencies with `bb work-board attention --project PREFIX`. Follow cursors across empty pages.

Fetch files with `bb work-board attachment get ID --out PATH`. Follow omission hints. Prefer text. For history use `bb work-board comment list KEY --preview --limit 20`, then `bb work-board comment show ID`; for several known IDs (a report's evidence), one `bb work-board comment batch KEY --id ID1 --id ID2`.

- The responsible worker runs `bb work-board attach KEY` unless already delegated. Follow the start hint and project workflow. Check status IDs in `bb work-board project show PREFIX --json`. A tracker prefix or ID differs from a bb project ID.
- Read [plans](references/plans.md) before planning or reviewing. When planning is required, enter planning first and wait for approval before implementation. Use `plan submit` with a reviewer. Select the owner only at their request. Use the plan review flow for approvals.
- Sub-sessions report to the configured card roles. Leave attachment, comments and status to the responsible worker. Managers who only delegate stay unattached. Read [delegation](references/delegation.md) before dispatch or queue changes.
- For an enrolled project, read [Definition of done](references/dod.md) before creation, edits or checks. Pass one to ten `--dod-item` values on new tasks, including subtasks. Epics are exempt. Inspect requirements with `bb work-board dod show KEY --json`. Use `work_board_authorize_dod` for changes and checks, or `work_board_check_dod` to check several items of one card in one call.

## Triage

In a project with `triage=on`, `preflight` and `show` may print a `Triage:` line. Follow it: Fast Track has no plan, launch the executor directly; Planning needs an approved plan first. The project manager triages an unstarted card with `work_board_triage_card {key, route, reason}`.

A reported plan defect puts the card first in the queue for a new lead and tells the manager once. When the builder refuses a card's description (`builder:invalid_scope`, for example no usable `Scope:` line), the manager is told and the owner is not asked: the manager edits the description, the queue skips the card until then and starts it by itself afterwards. `bb work-board pause` run from the manager's thread takes the report off the card; the Current state keeps its text.

## Work and handoff

Replace Current state at milestones with `bb work-board update KEY --progress "…"` (4 KB). Include results, next step, blockers and evidence links. Keep history in comments. Post one `bb work-board comment KEY --body "…"` per meaningful result with validation and remaining risks. Attach long reports: the project setting `maxAgentCommentKb` limits an agent comment (default 8 KB; `--kind` evidence comments are not limited). Never include secrets.

For a decision that changes or constrains work, the project manager prepares a one-use grant with `work_board_authorize_decision`, then runs `bb work-board decision create KEY --body TEXT --authorization REF` (or `--body-file PATH`), `decision mark KEY --comment ID --authorization REF`, or `decision unmark KEY --comment ID --authorization REF`. Read marked decisions with `decision list KEY --json`, or the latest decision and owner answer with `decision context KEY --json`. Old `Resolution:` text is not automatically marked. The card interface also offers decision controls. The owner-facing RPC methods reject plugin callers, but the host cannot distinguish a direct client RPC call by an agent from the owner UI; client identity is unverified. Manager CLI and manager RPC writes require a verified manager grant.

If blocked, record why and what would unblock you. A child reports blockers to the configured recipients with `report --kind blocker`. When handing off, include the next step and handoff path, keep status accurate and run `bb work-board detach KEY` if responsibility ends. At completion use the project's review status while review remains. Move to Done only when all criteria are met. Completed links stay as history.

Send a report whose text you already have with one call: `work_board_report {"key":"EXA-12","kind":"blocker","need":"Decide the retention period.","body":"Cleanup is blocked: …"}` (`incident: true` instead of `kind` for an incident). It records and delivers like `report`; read `receipts`, and never repeat a recorded report. Where the project's rules require the text in a file, write it and run `bb work-board report KEY --kind TYPE --body-file PATH`.

## Record a review verdict

Your own: `work_board_review {key, head, verdict, body}` from a session attached to the card other than its lead (current or former), or `bb work-board comment KEY --kind review --head SHA --verdict approve --body-file PATH` without `--thread`.
For another reviewer use the CLI with `--thread thr_…`.
Before another review round, read `bb work-board evidence KEY --kind review --summary --json`: `card.changes` counts the returns of the whole card, and `--head SHA` or `--pr N` narrows only the list. Read one remark with `bb work-board comment show <commentId>`. Drop `--summary` only when you need every text.

## Ask the owner on the task

Stay attached and explain the need in Current state. Read [questions](references/questions.md) first. Use this flow for task decisions and checks instead of chat. Use `bb work-board question add KEY --kind decision` for a choice or `--kind check` for validation. Ask one thing in one or two short sentences. Put each action in its own `--step`. Use at most one link to the product or design server. Use links for acceptance, put evidence in comments, and never send screenshots or image pairs for approval.

Edit an open check, reopen an unchanged answered one, or supersede it if its link or steps changed. Begin the replacement with what changed. Withdraw obsolete questions with a reason. Never answer your own question. Resolve open questions before Done. Canceling a card withdraws its open questions with the reason "Card canceled".

## Links and commands

In replies to the person, link every mentioned task like [EXA-1](/plugins/work-board/work-board/task/EXA-1). Use plain keys in GitHub, Slack and task comments. For command options use `bb work-board COMMAND --help`.

## More guidance

- [Task commands](references/tasks.md) covers pagination, attachments, moves, handoff and live task cards.
- [Sessions](references/threads.md) covers roles, recovery and dispatch.
- [PR and CI](references/pr-ci.md) covers evidence, review, checks and merging, and waiting for the build of a commit pushed without a PR (`bb work-board commit watch KEY --sha SHA`, then end your turn).
- [Hierarchy](references/hierarchy.md) covers dependencies, epics, limits, locks and recurring tasks.
- [Project](references/project.md) covers workflow and manager attention.
- [Attachments](references/attachments.md) covers files, machines and removal.
- [Storage](references/storage.md) covers export, import, archives and maintenance.

## Session chat notifications

See the [session chat inventory](references/thread-message-inventory.md) for delivery controls. `reportTypes` configures recipients for each type (`lead`, `manager`, `both`, `none`, or `up`: the active lead reports to the manager, any other sender to the lead); READY, QUESTION and BLOCKER default to the card lead. Reports are queued; incidents go to the manager. Settings and delivery journal are local, not archived.

Set a type’s card appearance one field at a time with `reportIcon.TYPE` and `reportColor.TYPE`. The icon accepts a status glyph or `hidden`; the color accepts a status palette color. Set either to `null` for its default. By default, manager, both and up routes are shown. Removing a type clears its appearance.

Discover your project's configured report types and guidance with `bb work-board report-types --project PREFIX` (add `--json` for structured output). `show KEY --brief` also lists sender guidance and recipients. Configure one field at a time with `reportWhen.TYPE` and `reportAction.TYPE`; stage sender guidance before adding a custom type.

For a missing contract in an approved plan, the current development lead or assigned code reviewer calls `work_board_report_plan_defect {key, version, missed, failure}` with the approved version, omitted contract and observed failure. It returns the card to planning and stops development sessions. End the turn after the call.
