# Staffing: launch profiles for a card's roles

Read this file when a project has staffing on and you are the card's lead or planner, when a staffing reminder reached you, or when a staffed start was refused. Staffing is off by default; with it off every start works as before.

A card that needs a session (executor, designer or QA) is staffed in a round, after its plan is approved. Nobody names a model: the lead and the planner each pick a **profile** by key from Spawn Gate's catalog (`bb agent-spawn-gate profiles list`), and two proposals match when they name the same key. Work Board stores keys, never model ids; the catalog maps a key to a provider, model and effort and may change it for every plugin at once.

## Steps (agent tool `work_board_staffing`)

The tool takes the calling thread from the host; no input names an actor. Every refusal says why and changes nothing.

1. **Declare** (current lead, or the manager while the card has no lead): `action: declare`, `roles: [{role, reason}]` for the roles this card needs. A role is never inferred.
2. **Lead proposes**: `action: propose`, `role`, `profile`, a short `reason`, and the launch `inputs` (`task`, optional `boundary`, `consumers`, `brief`, `planPart`, `environment`). Look at the card and the limits first; the proposal stores the limits reading Work Board took (source, time, pace figures, or "unavailable"). A heavy profile needs `heavyReason` when the observed heavy-model share is above its target. A profile above the role's default tier needs `aboveDefaultReason`.
3. **Planner proposes** after it has written the plan: `action: propose`, `role`, `profile`, `reason`. The planner is the plan's author while it holds the planner role; with several planners the lead names one with `action: select_planner`. One session cannot supply both proposals.
4. **Agreement.** Equal keys agree at once. If they differ, the lead settles it with `action: decide`, `choose: planner|lead`, a `reason` and the `expectedRevision` read from `bb work-board staffing show KEY`. The lead or the configured manager can also `action: override` an eligible profile before a launch is claimed.
5. **Start.** When a role is agreed and every existing gate allows it (the critic's plan approval, the owner's Approve when that is on, dependencies, the start queue, no live holder of the role), Work Board claims the launch and Spawn Gate starts the session under the lead (the manager only while the lead slot is empty). An agreed card does not jump the start queue.

A scope change of the approved plan ends the round: declare again. A defect edit keeps the agreed profile and only waits for the critic.

## Reading

- `bb work-board staffing show KEY [--json]`: roles, both proposals, the effective profile, why a role waits, the started session and the provider, model and effort Spawn Gate actually used.
- `bb work-board staffing log KEY [--json]`: every event of the card's staffing in committed order, outcomes on Done included. The card's Staffing tab shows the same log.

## When a start is refused or stuck

- Spawn Gate refused before anything started: the current lead gets one queued notice with the code (with no lead nobody is messaged; the Staffing tab and log keep the refusal). Nothing retries by itself. After the fix, `action: retry` makes a new attempt; editing the profile or inputs does too.
- `above_default_reason_required`: nothing was admitted. Call `action: override` with the same profile and `aboveDefaultReason`.
- `project_active_card_limit`: the same attempt is asked again when the project has room; no notice per check.
- Outcome unknown: a session may exist. It is reconciled by attempt id and never started again; the manager is told once. Check the card's attachments before acting.
- **Emergency start** (`action: emergency`, current lead, or the manager only without a lead): after an automatic start was blocked or refused, start by hand with a short `reason` and either `profile` or all of `providerId`, `modelId`, `effort`, never both. The plan approval, the owner's Approve, dependencies, queue and role occupancy still apply. It goes through Spawn Gate's admission and is logged as an emergency start, and the manager gets one notice. While Spawn Gate is unreachable the request is held, not bypassed.
- **Successor** (`action: successor`, current lead, or the manager only without a lead): a role that is already `started` cannot be staffed again by `declare`, `override` or `emergency`. When its session handed off unfinished work and is detached from the card, archived, deleted or missing, pass `reason`, the role's `expectedRevision` and the `previousAttemptId` of its last confirmed launch (both in `bb work-board staffing show`: the role's `rN` and the launch attempt id; `--json` has them too), the builder `inputs` for the successor (at least a `task`) and, only to start with another model, a `profile` (v1), a `pair` (v2) or all of `providerId`, `modelId`, `effort`. An explicit selection always wins, even right after an agreed start, and follows the manual-start (`emergency`) rules with this call's `reason`; without one the successor repeats the agreed selection, but only when the last launch actually used it (a role with no agreement, or a launch started by hand with another selection, needs an explicit one). A selection above the role's default tier needs `aboveDefaultReason` in the same call: the reason saved with the agreed selection does not carry over to an explicit one. If the replaced session is attached again before Spawn Gate reads the claim, the request ends and must be repeated. It uses the same gates and Spawn Gate admission as any start and is logged beside the original start (`successor_requested` with the reason and the previous session). It is refused while the previous session is still attached and the host has it, and while a detached predecessor's attachment is `pending` or `unconfirmed`: archive that session, wait for the reconciliation pass, then call `successor` again. A held successor keeps its attempt id; do not call `successor` again for it. Every answer that is not a start begins with a code in brackets, then the explanation: `[stale_revision]`, `[previous_session_live]`, `[selection_required]`, `[above_default_reason_required]`, a Spawn Gate refusal code, `[spawn_gate_unavailable]`, `[outcome_unknown]` and so on; an unexpected failure has no code and says the start may already have been requested, so read `staffing show` before repeating. The log's `successor_requested` records the selection actually used and the reason.

## Reminders

A step still missing after 30 minutes gets one queued message to the session that owes it: the current lead for the declaration, its proposal or a mismatch; the planner for its proposal. The manager is never a fallback: with no lead, or no planner that can be bound, nobody is messaged and the Staffing tab shows the missing step. A declaration is reminded only for a plan approved after staffing was turned on, and each reminder is sent once per card and scope, whoever the lead or manager is later. A step taken first cancels its reminder.

## Snapshots

A snapshot with staffing history is archive v38 (v41 when a role has a logged successor: its launches form one chain of `successor_requested` events; a paged export stays v40 with `recordVersion: 41`). It carries the confirmed provider, model and effort of each started session for analysis, and the SHA-256 of its task and brief with the environment's kind and base branch. It never carries a task, brief, boundary, consumers, environment id, claim, attempt or peer message (holds and refusals appear as codes). Imported rounds are closed history and never queue a session.

## Trackers on staffing v2

Read `bb work-board staffing catalog KEY` for the ready selections by role. Use `pair: { strength, effort }` in `propose`, `override` and pair-based `emergency`. Strength is `simple|mid|strong|top` and effort is `low|medium|high|xhigh|max`. Both values must match for automatic agreement. The explicit emergency tuple is unchanged. Tokenomos still records heavy-model usage; v2 proposals have no `heavyReason` field. Supply `aboveDefaultReason` when Spawn Gate holds a pair above the role default.

Capacity and quota holds retry the same attempt. An empty catalog or a selection with no eligible model rechecks after a catalog or policy revision, or `action: retry`. An unknown outcome is reconciled by its original ID and protocol. A missing or unbound answer cannot release that attempt.

Export v2 history with `--staffing-v2` only after verifying the destination reads v39. It uses the same archive paths and includes confirmed placement, without the launch binding, digest or selection explanation. A tracker with only v1 staffing history still exports v38. Imported history does not start sessions.
