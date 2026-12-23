# Project settings and notices

Read this file when you change project workflows or statuses, set up status pushes or manager attention, or handle secrets.

## Secret guard

Card text that the board export carries is checked at write time against the credential classes of the board snapshot checker, and a refusal stops that write: titles, descriptions, current state, comment bodies, authors and presets, attachment names and MIME types, evidence, questions and answers, plans and notes, project, folder and label names, and imports. The classes are GitHub, AWS, Slack, Google, Anthropic and OpenAI keys (the `sk-admin-` kind included), JWTs, private keys, an AWS access key id anywhere, and a generic assignment: `password`, `secret`, `token` or `api_key` (any letter case, with `_` or `-`) followed by `:` or `=` and 12 or more non-space characters. A 40-character hash or digest alone is fine. The refusal names the class and the field, never the value. Remove the credential and refer to it by a non-secret identifier or a placeholder; there is no bypass flag, including for imports with `--overwrite`.

A one-use role authorization is a credential for this guard. Never write its value after `token:`, `token=` or the like; write `authorization: <reference>` or `the role authorization (see the command output)` instead. A bb thread title or preset name that the guard would refuse cannot be refused (the attach must work): the local session link keeps it, and the export and card notes show a fixed neutral label instead. Existing records are not rescanned.

Project status pushes apply to agent and plugin automation changes. Owner changes in the UI or CLI outside an agent thread never send a status push, including Done.

Exclude workflow statuses with `bb work-board list --project ABC --exclude-status done --json`. Repeat `--exclude-status` or comma-separate, e.g. `--exclude-status done,canceled`. It combines with other filters: excluded statuses are removed from the `--status` selection, or from all statuses when no `--status` is supplied. Excluding every selected status returns an empty result. Filtering happens before pagination; keep the same effective filters for `--cursor`. This CLI option uses the existing RPC `statuses` inclusion filter; no archive change.

## Project workflows (0.6.0)

Settings → Task statuses lets owners select a status icon from 20 existing glyphs, or Default to remove the override. The optional `icon` field uses IDs validated by `shared/statuses.ts`; preserve it when replacing a workflow. The color picker offers 10 palette values, without a Default swatch. The optional `color` field still accepts all 11 values in `shared/colors.ts` so existing Teal selections remain readable; omitting the field uses the theme color. Preserve both fields when replacing workflows. Icons and colors are project-specific presentation and do not change completion semantics.

Discover status IDs with `bb work-board project show PREFIX --json` (`project.statuses`, ordered `{id,name,icon?,color?}` array). Use IDs with `create/update --status`, `list --status` and `--exclude-status`; names are editable labels. `project update PREFIX --statuses-file PATH [--machine HOST]` replaces the complete array from the invoking machine. `project update PREFIX --status-notifications off|all|done` controls status change pushes. Keep all six system IDs. Custom IDs use `[a-z][a-z0-9_]{0,63}` and are open stages; only `done` completes and `canceled` cancels. Removing a status in use is rejected. Moving an epic/task between projects requires all its current status IDs in the destination. Archive v6 persists the workflow; v1–v5 import as the original workflow. API list filters also accept `excludeStatuses`; inclusion and exclusion are combined.


## Manager attention: stale-status notices

Work Board sends the manager a batched notice only for a linked PR closed without merging (a blocker); the other stale states show on the board and are not sent. The switch is On or Off per project (`bb work-board config get attentionMode --project KEY` reads `live` or `off`), changed by the owner in the project settings or by the project manager as below; other agents never change it or the manager setting, and every change is recorded. If you receive a `Stale status` notice about a PR closed without merging, check the card: move it, ask the owner on the task, or comment the reason. An occurrence clears by itself when the flag is gone. Read the manager with `config get manager`. The manager comes only from Work Board (no fallback recipient); an unusable manager (none chosen, deleted, archived, stopping, a side chat, unverifiable) blocks turning notices on and pauses delivery while they are on.

## Stopped-lead reminders

A card out of Backlog whose lead session stopped with nothing to wake it gets one `Stale status` message ("you stopped with nothing that would wake you") to the lead, then one to the manager if the lead stays stopped. Per project: `config set leadIdleNotices on|off` (default on) and `config set leadIdleMinutes N` (1-1440, default 10). If you receive one as a lead, continue the work, or record what you wait for on the card (a report such as `blocked` or `ready-close`, a pause or a question). A `working` report or a free-text note is not a wait. Taking a card's lead role moves it from Backlog to Planning, or to In progress when planning is off or its plan is approved (a plan exemption does not skip Planning).

## Status push notifications

Settings → select a project → Activity and notifications → Notify me of status changes applies only to that project: Off (default), All status changes, or Done only. Uses the enabled BB Push notifications channels. Only agent and plugin automation status updates notify; owner UI/CLI changes are suppressed. All paths use the same store observer; no-op saves and rolled-back changes do not notify. Rapid changes to the same card are coalesced before delivery. Delivery failures are logged, never roll back work, and are not retried automatically.

## Manager-only project settings

Only the project's current manager (or the owner in the app) changes: `activeCardLimit`, `planning`, `maxPlanIterations`, `planExemptionPolicy`, `requireRecapApproval`, `queueMode`, `attentionMode`, `manager`, `sessionRoleInstructions`, `oracleMode`, `oracleThread`, `statusRequiresApprovedPlan.<status-id>`, turning `planFreeze`/`overview`/`strictPlanning` off and turning `autoPause` on. A `project update` that would make a flagged status canceled is refused until that flag is cleared. As the manager, call `work_board_authorize_project_setting {project, key, value, expected?}`, then run the command it returns: `bb work-board config set KEY VALUE --project PREFIX --authorization REF`. `expected` is only for `activeCardLimit`: its `activeCardLimitRevision`. A reference is one use, lasts 5 minutes and is refused once the setting or the manager assignment changed; read the value again and prepare a new one. Change one setting at a time, and only when the owner or your brief calls for it. Anyone else gets `owner_only`: ask the manager or the owner. Turning `planFreeze`, `overview` or `strictPlanning` on and `autoPause` off needs no authorization; one passed anyway is checked and used up like any other.

Labels: `bb work-board label rename <name-or-id> --name NEW --project PREFIX` keeps the label on its cards.
