# Process Journal

Record how a process failed, track proposed fixes, and decide what to keep after measuring the effect. In BB, open **Process Journal** to select a project and manager. The board groups proposal cards by **Proposed**, **Applied**, **Measuring**, **Kept** and **Reverted**. Kept and Reverted show the last three months. Open a proposal card to see its details and Entry. With the right panel open on a desktop-width window, cards open in its Journal tab and the board stays visible. **History** also includes Withdrawn proposals.

## Status display

Open **Settings → Plugins → Process Journal → Statuses** and select an enabled project. Edit column names, icons and colors, then drag a row by its handle to reorder it. With the handle focused, press Space, use the arrow keys, then press Space to drop or Escape to cancel. Display changes save automatically. A name saves when you leave its field or press Enter. Hidden columns are available from **Hidden columns** on the board, with a count and paginated proposal list for each. Hidden states also remain available in the **History** filter. Display edits keep every proposal in its existing state with its original deadline.

The keyed CLI read `bb process-journal config get boardDisplay --project proj_example` returns `{revision, columns}`. An unset setting returns revision 0 and null columns. A save takes `{expectedRevision, columns}` with all five canonical IDs (`proposed`, `applied`, `measuring`, `kept`, `reverted`) exactly once, in display order. Each row includes `id`, `name`, `icon`, `color` and `visible`. Use `default` for the built-in icon or color. Use null columns to restore the defaults, passing the revision you read.

```sh
bb process-journal config set boardDisplay '{"expectedRevision":1,"columns":null}' --project proj_example
```

On `board_display_conflict`, reload the setting before writing again. The keyed `config.get` and `config.set` RPCs use the same shape. Ordinary keyless config reads retain the existing project configuration. The `list` input optionally accepts `withTotal: true` to include the total across pages under the same filters.

## Configure a project

Start with the project disabled. Set one field at a time, using BB project and thread IDs.

```sh
bb process-journal config set managers '["thr_example"]' --project proj_example
bb process-journal config set defaultManager thr_example --project proj_example
bb process-journal config set timeZone UTC --project proj_example
bb process-journal config set enabled true --project proj_example
bb process-journal config get --project proj_example
```

| Field | Purpose |
| --- | --- |
| `managers`, `defaultManager` | Local allowed manager threads and fallback assignment. Full mode needs `defaultManager` or an assigned Work Board manager. The current Work Board manager is also eligible. |
| `timeZone`, `checkTime` | Project timezone and the local check time used for a date-only Work Board edit. |
| `graceMinutes`, `appliedMinutes` | Time between escalations and the initial deadline after Work Board confirms a fix. |
| `boardProject` | Optional Work Board project ID. Use a linked or unlinked board scoped to this project. Work Board 0.257.0 or newer supplies guarded writes and card PR links. |
| `scheduleManager`, `scheduleSkill`, `scheduleTime` | Active session in the same project (defaults to the project's manager), project skill, and local time of a review. |
| `catchUpMinutes`, `scheduleEnabled` | Frequency for checking missed runs and the schedule's independent enable switch. |
| `incidentOnly` | Default `false`. When `true`, the project records incidents only: see Incident-only mode. |
| `scheduleCoveredThrough` | Optional local `YYYY-MM-DD` of the last occurrence covered by an earlier workflow. The journal starts after this date. |

To replace an archived `defaultManager` without disabling the journal, keep it in `managers` while adding the new active thread, move `defaultManager`, then drop the old thread:

```sh
bb process-journal config set managers '["thr_old","thr_example"]' --project proj_example
bb process-journal config set defaultManager thr_example --project proj_example
bb process-journal config set managers '["thr_example"]' --project proj_example
```

Adding an archived or cross-project thread to `managers` is still rejected; only entries already in `managers` are kept without re-checking activity. When the project has an assigned Work Board manager (from its linked tracker, or matching `boardProject` if set), you can clear `defaultManager` to `null` and `managers` to `[]` while enabled, and the journal continues using the Work Board manager.

Use **Settings → Plugins → Process Journal → Self-compound** to set the daily time and choose a skill from the run session's BB skill catalog. The time saves when you leave the field or press Enter, and a skill saves when selected or entered by exact name. **Use project’s manager** follows the current Work Board manager when `boardProject` is set and the linked tracker supplies one, otherwise the local default manager, falling back to the linked Work Board manager when `defaultManager` is unset. Turn it off and choose another active session in the project to override it. Enabling can queue the most recent eligible run immediately. **Review runs** opens the selected project's run history.

The schedule queues the configured manager once for the most recent eligible local date. An active run blocks later dispatches until it has an outcome. **Review runs** shows each automatic review’s status and outcome and flags unfinished runs once another occurrence is due. The manager submits results from the assigned thread with stable keys and finishes the run. Use the local CLI to close an abandoned run with a reason.

## Incident-only mode

A proposal is optional in every mode. One `entry-add` with `title`, `failure`, `gap` and optional `links` and no `proposal` records an incident, and `entry-list` returns it:

```sh
bb process-journal entry-add --project proj_example --input '{"title":"Skipped check","failure":"A check was missed","gap":"The checklist had no owner"}'
```

Set `incidentOnly` to `true` for an owner-led project. The setting keeps its name and default (`false`); a project without it keeps the full lifecycle unchanged.

- **Who writes.** Only an active thread listed in `managers` or the current Work Board manager creates entries and proposals (`entry-add`, including a nested `proposal`, and `proposal-add`). This includes the local CLI outside a thread and the UI: create records through a configured manager thread. A manager records an entry or a goal proposal only after discussing it with the owner; the journal records that as human policy and does not verify it. Threads outside `managers` are told to report a process failure to their manager and not to write to the journal. Enabling the journal needs no default manager, but creating records needs a configured manager.
- **No mandatory review.** A proposal's own manager, while still eligible as a local or Work Board manager, moves it to Applied, Measuring, Kept or Reverted without hypothesis or result review rounds. Put the owner's approval reference in the required transition `reason`, for example `Owner approved goal EXA-1`; the timeline stores the actor and reason. The journal does not verify that reference. Revision, state, date and measurement rules still apply: a manual observation (`proposal-measure`) is required before Kept or a normal Reverted, and a pending entry translation still blocks Applied and Kept. Other callers and full mode keep the review requirements. Review requests stay optional: the board shows a review status only for a requested review that is still current.
- **Automation that stays.** Due metric commands and manual check reminders, deadline reminders and scheduled review runs continue. Reminders go only to the proposal's current manager if it is eligible as a local or Work Board manager; while it is not listed, that work waits and is delivered after the manager returns or the mode is turned off; a scheduled run goes only to the current schedule manager. The scheduled prompt asks the manager to record an item only if it was already discussed with the owner.
- **Automation that stops.** Review wake-ups and delivery, manager escalations, owner questions and notices, Work Board reconciliation and automatic proposal creation do not run, including work queued before the switch. Entries, proposals, review history and settings are kept. Turning `incidentOnly` off restores the full lifecycle and its review requirements, and any proposal already past its deadline is handled on the next sweep; turning `enabled` on in full mode again needs a default manager or an assigned Work Board manager.

Other projects are unaffected. The board lists proposals only, so read incidents with `entry-list`.

## Lifecycle

Create an Entry for the failure and its evidence. Record one or more fix proposals with a hypothesis, deadline, success metric and rollback condition. Get independent hypothesis approval in Proposed before applying the fix. Record the implementation evidence in Applied, then move to Measuring with a check time and a later decision deadline. Record an observation before keeping or reverting. An independent review of the measured result is required before Kept. An urgent revert from Applied or Measuring requires an explicit override and reason. Record actual rollback evidence separately. Withdraw a superseded proposal with a reason.

Proposal deadlines and check times use Unix milliseconds in the CLI and RPC. The UI displays them in project time. On an open proposal, use a date's pencil to open its calendar below the date. Close the calendar to save, or press Escape to discard the edit. In Measuring, the check date has its own pencil. A check date tied to a Work Board card reconciles on the next normal pass; diverging updates use the conflict controls on the proposal. Stable submission keys are optional for interactive Entries and proposals and required for scheduled run submissions.

A minute sweep runs checks and sends deadline reminders. If the obligation remains open, it reminds the manager and asks that thread to open an Agent Hub question. An unreachable manager or a request without acknowledgment falls back to a stable Agent Hub notice. Threads may have received a message if the plugin was interrupted before recording delivery. Look for its stable reference in the timeline before sending it manually. Notice delivery is tracked separately from question acknowledgment.

With Agent Hub 0.12.0 or later, new proposal escalation notices let the owner assign another active session in the project or withdraw the proposal with a reason. Assignment preserves the dates and starts a fresh escalation grace window for the new manager. It does not change the project's manager list. If the proposal changed after the notice, open it to see the current state. Done dismisses the notice in Agent Hub. A retry after a lost response returns the recorded action result.

### Independent review

The proposal manager assigns an existing independent thread in the same project. A thread can review multiple proposals. The entry author, anyone who has a recorded translation edit for the entry, the manager, recorded proposal participants and verified linked Work Board executors cannot review. The reviewer can be an ancestor or descendant of any of those threads.

All attachments returned for linked Work Board fix cards count as executor evidence, including those with the `Parent thread` preset name. The attachment API can return a worker with that name. Previously recorded executor evidence remains on the proposal.

1. The manager runs `review-assign` with `proposalId`, `revision`, `reviewerId`, `generation` (initially zero) and `reason`.
2. The manager runs `review-submit` with `proposalId`, `revision`, the assignment `generation`, the stage's `baseVersion` (initially zero) and `submission: {"stage":"hypothesis"}`. For a result, use `"stage":"result"` with a `conclusion` and `observationIds` (event sequence numbers from `proposal-detail`).
3. From the assigned reviewer thread, read `proposal-detail` and record `review-decide` with `proposalId`, `stage`, `version`, `generation`, `verdict` (`approved` or `changes_requested`) and free-text `feedback`. Review feedback can be written in any language.

If a review request cannot be confirmed, or a verdict is still missing after 24 hours or at the proposal deadline, the proposal manager gets a message. When that session is archived or deleted, the current Work Board manager gets it. A round with a verdict or a newer version sends nothing. These reminders do not create Agent Hub notices.

A hypothesis approval carries into Applied while the snapshot is current. Deadline and check date changes and archiving the reviewer preserve the approval. Reassigning the reviewer reopens the current stage and preserves approved prior stages. Substantive edits require a new approval and supersede any result approval. A result review freezes the selected observations, including qualitative notes and evidence links. New observations stay in the timeline and can be included in a fresh result submission.

On first upgrade, proposals already in Applied or Measuring can use the existing experiment and evidence at result review. The next Kept transition needs result approval. A substantive change to an existing experiment needs hypothesis approval first. A proposal first applied during a later downgrade also needs hypothesis approval after upgrading again. The board shows the current review status and the proposal page shows the reviewer, versions, snapshots and feedback. If a transition lacks its current approval, the CLI returns `review_required` and RPC returns a conflict with that issue.

### Metrics

Use Markdown for a qualitative definition or observation. A quantitative metric can also have a unit, baseline, target and numeric observations. A trusted metric command must print exactly one finite number to stdout. Configure named commands in the plugin's native `metricCommands` setting as a JSON object.

```json
{
  "example-count": {
    "file": "/usr/bin/printf",
    "cwd": "/tmp",
    "args": ["0"],
    "timeoutMs": 1000
  }
}
```

A proposal references `example-count` by name. Process Journal launches commands without a shell, with a bounded runtime and output, and passes no proposal data to them. Assign commands only when you trust the executable and its directory. A failed or interrupted command leaves a timeline entry and requests a manual observation.

### Work Board

Link external evidence on the Entry or proposal. Use `fix-link` for an existing Work Board card or `fix-create` to create a fix card. Retry creation with the original key. A deleted or moved target needs review before you choose a new operation. When the next reconciliation sees both an approved hypothesis and completion of every linked fix card (Done or a confirmed PR merge), the proposal moves to Applied. A merged PR counts only when the card has a confirmed, active Work Board link with the `delivers` role, or a confirmed manual link with another role. Link it with `bb work-board pr link EXA-1 --url https://github.com/example/repo/pull/1 --role delivers`. Work Board Git/PR sync supplies the merge status; an absent snapshot or a refresh error shows PR status unavailable unless a linked snapshot already proves the merge. A PR belonging only to an attached session’s environment does not count. Done completes the card independently of PR status. If all the fixes finish while the proposal is still waiting for hypothesis approval, the journal alerts its manager through the normal reminder queue.

Choose at most one deadline-source card per proposal. Its date and the measuring check timestamp synchronize in project time. If both changed independently, choose a date in the proposal details or use `fix-resolve-deadline`. A card date must correspond to a check before the decision deadline.

## CLI and RPC

Use `bb process-journal <operation> --input '<JSON object>'` inside a BB thread, or pass `--project` outside one. The CLI emits JSON and a nonzero exit code on failure. Run `bb process-journal --help` for commands. RPC uses dotted names such as `proposal.detail` and `fix.resolveDeadline` and a `projectId` field. Use the CLI inside the assigned manager thread for operations that require its identity, including owner-question acknowledgment and scheduled submissions.

```sh
bb process-journal list --project proj_example --input '{"view":"history","range":"quarter","limit":25}'
bb process-journal proposal-detail --project proj_example --input '{"proposalId":"proposal_example"}'
bb process-journal fix-create --project proj_example --input '{"proposalId":"proposal_example","revision":2,"key":"example-first-fix","deadlineSource":true}'
```

See [the Process Journal skill](skills/process-journal/SKILL.md) for mutation payloads.

The proposal’s Process failure section shows the entry. Managers use `entry-update` to edit a field. Entry history shows who edited each field and its earlier values. An entry shared by several proposals updates on all of them.

With `entry-update` (`entry.update` over RPC), pass the entry revision and one field in `patch`. Start from the revision returned by `entry-list` or `proposal-detail` (1 for existing unedited entries). If the write returns `stale_revision`, reload and check the current value before reapplying. `entry-history` (`entry.history`) returns revisions newest first with the prior and updated values. Follow `nextBeforeRevision` as `beforeRevision` to page.

A material entry edit advances the linked open proposals' revisions and supersedes pending and approved review rounds. Applied and Measuring proposals need a current independent hypothesis approval before result review or Kept. The edit preserves proposal dates, state and observations. Closed proposals retain the recorded review snapshots and verdicts.

Mark a faithful translation with `translation: true` in `entry-update`. The entry displays its revised text and pending confirmation. While confirmation is pending, approval-dependent actions wait. An independent project thread can list pending entries with `entry-list --input '{"translationPending":true}'`, compare the current values to `pendingTranslation.before` in `entry-history`, and confirm or reject up to 25 entries in one `entry-review-translations` call. Both verdicts keep the edited text and supersede earlier reviews on linked open proposals. The manager submits a fresh hypothesis review of the translated entry before result review or Kept. Earlier verdicts and snapshots remain in review history. Entries confirmed under the previous rule retain their existing approvals until a new material edit or translation decision.

Translation reviewers must be active threads in the entry's project. The entry author and anyone who has a recorded translation edit for the entry are excluded by thread ID. When an entry has open proposals, the reviewer also needs to meet each proposal's review rules above.

When the linked Work Board manager changes, the next minute sweep transfers open proposals assigned to the previously observed manager. Other assignments and closed proposals stay unchanged. An unavailable Work Board lookup uses local settings and does not change existing assignments.
