Spawn Gate start contract v1 (implementation contract)

Command:
  bb agent-spawn-gate start [--project <projectId>] [--parent-thread <threadId>] [--dry-run] -- <builder args...>
Project and parent default to the invoking bb CLI context. Both are required after resolution. Pass each selector once. Put --dry-run before the first --, e.g. `bb agent-spawn-gate start --project proj_example --parent-thread thr_example --dry-run -- --card EXA-1`. The CLI rejects --dry-run in builder options. Other arguments after the first -- are passed to the builder verbatim as argv, without a shell.

RPC:
  plugin: spawn-gate
  method: start
  input: {projectId:string, parentThreadId:string, args:string[], dryRun?:boolean}
The same start implementation serves CLI and RPC. The plugin validates the parent belongs to projectId before running the builder. Start requires the project's Script or Card mode (see Card mode); existing Instruction mode and mint remain supported through their current contract.

Builder execution:

- Start and mint call Project Instructions `source.get` with `sync: true` and
  a 60-second deadline. Project Instructions can fast-forward a clean, behind
  clone only if its project setting `allowSync` is enabled. The `instructions`
  command calls the read-only RPC path. A start dry-run may update the shared
  clone when sync is enabled. It still creates no admission or child thread.
- With a fresh shared source, Spawn Gate fetches the reported commit from the
  local clone into its private checkout. The configured `script` resolves inside
  that pinned checkout. The separate Spawn Gate remote and branch apply to
  projects without an enabled shared source.
- On every start, fetch `branch` from the configured builder `remote` at depth 1. A blank `remote` uses the project's Git remote. A blank `branch` uses the selected remote's default branch. Run the repository-relative `script` in a clean plugin-owned checkout at that commit. Fetch, authentication and checkout failures abort. `sourceBranch` and `sourceCommit` identify the fetched builder branch and commit.
- The configured script is repository-relative, must stay within that checkout, and runs with cwd at the checkout root. .py scripts use python3; other scripts must be executable with an appropriate shebang.
- stdin: one JSON object {version:1,projectId,parentThreadId}. The plugin resolves the server-installed bb CLI, adds its directory to builder PATH, sets BB_CLI to its absolute path, and resolves/logs the actual python3 executable for .py builders. It also sets BB_PROJECT_ID and BB_THREAD_ID to these resolved IDs for builder bb read commands. No caller cwd is required.
- Servers supporting ordered provider fallback set `BB_SPAWN_GATE_ORDERED_FALLBACK=1`. Builders intended to run against older servers should emit the new policy fields only when this variable is set.
- stdout: exactly one JSON object, UTF-8. The combined stdout/stderr limit is 1 MiB. All logs go to stderr. Exit nonzero, invalid JSON, unsupported version, unknown fields or invalid spawn values abort before mint/spawn.
- On nonzero exit, write a JSON object with `reasonCode` and optional `retryable` on the first stderr line, e.g. `{"reasonCode":"missing_required_sections"}`. Codes match `^[a-z][a-z0-9_]{0,39}$`. Use a fixed code per refusal reason and write human-readable details on following lines. For report compatibility, Spawn Gate checks the last nonempty line if the first has no valid code. The report counts valid codes as `builder:<reasonCode>` and uncoded failures as `builder_error`. The caller still receives the failure diagnostic.
- For the refusal journal, the first stderr line may use the same bounded JSON format, even when the builder exits zero. The journal stores only that structured diagnostic. It saves a card reference only when builder arguments contain a valid task key in `--card EXA-1` or `--card=EXA-1`. It discards raw stderr, arguments, stdout and briefs.
- No mint or bb thread spawn inside the builder.

The [Work Board builder example](examples/work-board/README.md) documents the
native `spawn_gate_owner` tool. The example's canonical script path is the only
one that receives the optional `workBoard` stdin field. It contains the
authoritative card snapshot and `authority` v1, bound to project, tracker,
task, requested card key, canonical card key, role, parent, scope, plugin,
current manager, registered owner and owner state. Spawn Gate builds and
rechecks that context before admission. The tool changes owner registrations
through the verified current Work Board manager. It does not use a copy of
that assignment in the server-local owner file.

`work_board_manager_unverified` holds on an unavailable or unverified manager.
`builder_owner_unverified` holds when the owner cannot be verified.
`builder_owner_unavailable` identifies a confirmed archived, deleted or
out-of-project owner. The current manager may start work while that owner is
unavailable. The gate queues one notice per project, plugin and registered
owner until the registration changes.

Builder stdout (strict object; omit optional fields, do not emit null):
{
  "version": 1,
  "brief": "Complete child task, verbatim; any repository-specific first line is ordinary text",
  "spawn": {
    "title": "Task title",
    "providerId": "codex",
    "model": "<catalog model ID>",
    "reasoningLevel": "high",
    "parentThreadId": "thr_example",
    "parentNotifications": "auto",
    "environment": {"type":"host","workspace":{"type":"managed-worktree","baseBranch":{"kind":"named","name":"main"}}}
  }
}

Required: version=1, nonempty plain brief without an `agent-admission ` line, spawn object, spawn.parentThreadId (must equal the request's resolved parent). Optional spawn fields: title, providerId, model, tier (see Model tiers), reasoningLevel, serviceTier, permissionMode (accept-edits|auto|full), parentNotifications (auto|stuck|off), environment. No arbitrary argv/flags/projectId/prompt/input/origin/token fields.

Optional builder output field for role-aware provider admission:

```json
{
  "providerPolicy": {
    "eligible": [
      {"providerId":"codex","model":"gpt-6.1-sol"},
      {"providerId":"claude-code","model":"claude-opus-5-5"},
      {"providerId":"antigravity","model":"gemini-4-argon"}
    ],
    "reason":"This task must use the same provider as the preceding review."
  }
}
```

- Include each provider eligible for this role and tier once, up to 16 entries.
  Use the repository's role policy to build this list. Never derive it from a
  caller-supplied allowlist. Set `spawn.providerId` to one of the entries.
- Use the optional candidate `model` for alternatives with model-specific
  windows. The selected provider is measured using `spawn.model`. For
  Antigravity the default is the shared Gemini pool, and an Argon model uses
  the separate Argon pool.
- Set `reason` only when the caller gave an explicit reason. Omit it otherwise.
  An empty or whitespace-only reason does not waive a refusal. Neither a
  reason nor any pace result can open a provider excluded by the role.
- When installed, Tokenomos `limits.get` v1 supplies fresh applicable pace,
  forecast and room for the launch host. Unknown pace cannot trigger a
  refusal, and unknown room cannot establish an alternate. Missing or stale
  observations use the checks below. Provider rows retain the concrete
  `source`, name its category in `sourceKind`, and may include
  `forecastPercent` and `forecast`.
- Spawn Gate reads `provider-usage.v1.listResources` and `getResource` from
  each eligible provider's usage plugin for the target host. It compares the
  highest pace among applicable weekly windows, observed within the last hour
  with a current reset. Before 4% of a weekly window has elapsed at the
  observation time, the reported pace is null and a fresh reading has room
  only when more than 96% of the quota remains. After that point, room means
  pace below 1.0 with quota remaining. All applicable windows must have room.
- For Codex and Claude Code routed through Account Pooler, account selection,
  quota and exhaustion belong to Pooler. Spawn Gate reports quota and pace as
  unknown and admits an otherwise valid start; the first request can still be
  rejected by Pooler. Project `quotaLimits` applies only to confirmed direct
  provider readings. Unknown routing or placement provides no quota or fallback
  evidence. The server-local routing snapshot cannot classify a different host.
- For unpinned starts with multiple providers, give each candidate an exact
  model or policy tier so discovery can verify it on the launch host. Eligible
  lists are sets. A verified free Slots device wins first. Otherwise the highest
  fresh, positive Tokenomos room score wins. Equal scores use uniform sampling.
  Unknown or zero room cannot win. Account Pooler still chooses the account.
  With no verified candidate, the start holds before minting with
  `quota_unavailable` and is retryable.
- `orderedFallback` remains readable for old builders and controls the
  legacy staffing v1 fallback only. An explicit Card tier and an explicit
  emergency tuple remain single candidates. The `paceThreshold` setting
  defaults to 1.25 and still applies to explicit provider pins and legacy pace
  reporting.
- Set `pinned: true` for an explicit provider pin. The spawn must match the
  eligible entry's provider and model. The gate keeps that provider and
  requires a nonblank `reason` when its known pace reaches the threshold,
  including for single-provider lists. Successful pinned overrides expose
  `providerPace.override` and include the reason in the admission brief and
  `report --events` under `overrides`.
- A successful result includes `providerPace: {threshold,overridden,providers}`
  when the builder supplied the policy. Provider rows identify the source,
  window, percentage used, elapsed share and pace. Missing values are null.
  The admitted brief and the dry-run's brief include a Provider pace section.
  On a switch, that section names both providers and the pace threshold.
  `providerPace.fallback` carries the same decision as structured data.
  `report --events` exposes successful switches in the `fallbacks` list.
- An ordinary unpinned start that proceeds at or above the measured pace
  threshold without an alternative exposes
  `providerPace.notice: {providerId,pace,threshold,reasonCode}` in its result
  and in dry runs. The reason is `no_eligible_alternative` when the selected
  provider is alone, or `no_alternative_with_room` when alternatives exist
  but the policy permits proceeding without one. The CLI prints the notice
  to stderr by default and includes it in JSON output, including with
  `--json`. A project's `report --project <id> --events` includes actual
  starts with these notices under `paceNotices`, with the child thread ID.
- Builders omitting `providerPolicy` retain v1 behavior. The legacy mint
  payload has no provider choice or eligible set.

Environment is the bb SDK environment object, not a list of CLI flags:
- Omit: {type:"project-default"} is used.
- Reuse: {type:"reuse",environmentId:"env_..."}.
- New worktree: {type:"host",hostId?:"host_...",workspace:{type:"managed-worktree",baseBranch:{kind:"named",name:"main"}}}; baseBranch may instead be {kind:"default"}.
- Personal: {type:"host",hostId?:"host_...",workspace:{type:"personal"}}.
- Existing path: {type:"host",hostId?:"host_...",workspace:{type:"unmanaged",path:"/absolute/path"}}.
For non-personal host workspaces, an omitted hostId is resolved from the parent session’s environment, then the project’s default source host. If neither exists, start fails before minting. Explicit hostId is preserved. Dry-run returns the resolved hostId. Personal workspaces keep core’s existing default behavior.

An explicit `--machine <id-or-name>` or RPC `machine` overrides the project's
`machine` setting. With a selected machine, project-default uses its project
checkout (or a personal workspace for the personal project). A requested
worktree retains its base branch and needs a Git source on that machine.
Reuse must refer to a ready environment in the same project on that machine.
An explicit `hostId` must agree with the selected machine. The builder must
set `spawn.providerId` so Spawn Gate can check provider readiness there.

The builder still runs on the bb server with the existing JSON v1 input and
environment, plus `BB_SPAWN_HOST_ID` when a machine was selected. Declare a
heavy Slots requirement by passing `--requires-heavy-lease`, setting RPC
`requiresHeavyLease: true`, or emitting optional top-level
`requiresHeavyLease: true` in builder output. Spawn Gate checks host support
before minting. The child requests its own lease.
Paths describe the selected execution host, not the builder checkout. The builder checkout is never used as the child workspace implicitly.

Plugin sequence: validate builder JSON -> mint exact brief for resolved project/parent -> spawn via bb SDK with returned prompt and whitelisted spawn fields. The plugin owns tokens, attribution, project binding and spawn invocation. It does not retry spawn automatically, to avoid duplicate children.

start result (CLI always prints this same JSON):
- Normal: {dryRun:false,threadId:string,projectId:string,parentThreadId:string,sourceBranch:string,sourceCommit:string}.
- --dry-run: {dryRun:true,projectId:string,parentThreadId:string,sourceBranch:string,sourceCommit:string,build:<validated builder stdout>}. Refreshes checkout and runs the builder without minting or creating a thread. A later launch fetches and runs the builder again.
- Both results include `hostId` when the request or project setting selected an execution machine.
Existing mint input/output remains unchanged: {projectId,parentThreadId,brief} -> {token,expiresAt,prompt}.
Enforcement is not changed by installation or start. Enable each project explicitly after its builder integration is ready.

## Model tiers

The per-project setting `modelTiers` maps a tier name to the current model as
`<providerId>/<modelId>`, split at the first `/`. The default `{}` turns the
rule off. Tier names match `^[a-z][a-z0-9-]{0,31}$`; a project has at most 32.

- Change one tier with `bb agent-spawn-gate config set modelTiers.<tier> <providerId>/<modelId>`
  or RPC `config.set {projectId, key:"modelTiers.<tier>", value}`. An empty
  value removes the tier. Read the map with `config get modelTiers`.
- A write is refused unless `providers.models` on the bb server lists the
  model. An empty list, a `modelLoadError` or a failed call also refuses it.
- A builder may emit `spawn.tier` instead of `spawn.model`, and `tier`
  instead of `model` in a `providerPolicy.eligible` entry. Spawn Gate sets the
  tier's `providerId` and `model` and removes `tier` before spawning. A tier
  with a model, or with a different `providerId`, is `invalid_builder_output`.
  Builder stdin and environment are unchanged; a builder that needs the map
  reads it with `bb agent-spawn-gate config get modelTiers`.

With a non-empty map, the only allowed pairs are the tiers' current
`(providerId, model)` pairs. The rule applies to `spawn` and every eligible
entry in `start`, before minting. A model without `providerId` is
`invalid_builder_output`. With enforcement enabled, the `message.dispatch` hook
applies the same rule to each non-exempt start's `requestedExecution` before
its admission is used. That covers Instruction mode, `mint` followed by
`bb thread spawn`, and direct starts. Human window starts stay exempt. A
project with enforcement off checks only `start`. No reason overrides the rule.
Spawn Gate never writes a model ID into a brief or the injected instructions.

| reasonCode | When |
| --- | --- |
| `unknown_tier` | The tier is not in the map, or the map is empty and the builder named a tier. |
| `model_not_current` | Any other pair, including a stale or unknown ID or a provider with no tier. The message names the current model of the tier whose name is a token of the ID, or lists the provider's tiers. |
| `tier_required` | No tier and no model, or a blank provider at dispatch. |

## Work Board Recap approval

Work Board owns the optional project setting `requireRecapApproval`. When a
Work Board card starts with the exact role key `executor`, `designer` or
`qa`, Spawn Gate uses the current `recapGate` decision from `getTaskPlan`
before a start can mint an admission. The same check applies in dry runs and
with `--plan-part`. Work Board determines fast-path and planning exemptions.

In Script mode, this applies to builders invoked with both `--card` and
`--role` before the argument terminator. Both split and equals forms work.
The check runs after a successful builder result and requires a card in the
linked Work Board project. Builders using other selectors, implicit roles,
or different role keys are outside this convention. In Card mode, Spawn Gate
uses the validated card and role directly. A Work Board change after the check
can take effect on the next start.

When the gate response is unavailable, Spawn Gate checks the Work Board
setting. A confirmed off setting or a Work Board version that reports the
setting as unknown preserves legacy behavior. A Work Board outage or other
unverified policy refuses a governed launch.

## Work Board session roles

Spawn Gate reads the linked Work Board project's `sessionRoles` catalog for
Card starts and Script starts with both explicit `--card` and `--role` before
the argument terminator. Split and equals forms work in Script mode. The
launch role must be an active key in that catalog, including in dry runs.
Launch policies and the Recap check still apply. An older Work Board that
reports the setting as unknown preserves legacy launch behavior.

On a confirmed real start, Spawn Gate requests a Work Board attachment with
the stable task ID, the new child ID and the exact role. Work Board owns
idempotency and lead replacement. A successful new lead assignment makes the
previous holder historical in the same Work Board transaction. A dry run
performs no attachment write.

A real success in CLI, legacy RPC and `start.v2` keeps `threadId` and adds
an optional `attachment` for participating launches:

- `{status:"attached", card:"EXA-1", role:"observer"}` confirms the link.
- `{status:"unconfirmed", card:"EXA-1", role:"observer", message:"..."}`
  reports that Work Board did not confirm the requested attachment. Check or
  correct the existing child using its returned `threadId`.

The read-only command
`bb agent-spawn-gate sessions [--project ID] --card KEY --role ROLE` returns
`{card, role, threadIds}` for exact Work Board links. It searches retired
roles too. A lead lookup includes only the current assignment, even if its
thread is unavailable. The consumer checks availability separately. An empty
lookup or older Work Board gives an actionable error.

## Card mode

Card mode builds the launch inside Spawn Gate from a Work Board card, the
arguments, the project's model tiers and one Markdown template. No project code
runs. Set `method` to `card`, `templateFile` to a path in the Project
Instructions clone (read at the verified commit, at most 20,000 characters) and
at least one `modelTiers` entry. The result is the same v1 build a Script
builder prints, and the rest of `start` is unchanged: tier resolution,
placement, pace, mint and spawn. `sourceBranch` and `sourceCommit` name the
Project Instructions branch and commit.

Arguments after `--`, each at most once:

```text
--card KEY --role ROLE --tier TIER --effort LEVEL --task TEXT
[--brief-file /absolute/path] [--consumers TEXT] [--boundary TEXT] [--reason TEXT]
[--environment ENV_ID | --new-environment worktree [--base-branch BRANCH]]
[--permission-mode accept-edits|auto|full] [--plan-part HEADING]
```

The role is one word (`^[a-z][a-z0-9-]{0,31}$`). `--model` and `--provider` are
refused: the tier sets both. `--brief-file` is an absolute path on the bb
server to a UTF-8 file of at most 100 KB; its text replaces `--task` in the
brief.

The template starts with a `---` line, a strict JSON object and another `---`
line; the brief template follows. See [examples/card/brief.md](examples/card/brief.md).

| Front matter key | Meaning |
| --- | --- |
| `version` | `1` |
| `title` | Title template, with the brief placeholders. Whitespace collapses; at most 200 characters. `{task}` is shortened (see Short title task below). |
| `roleFile` | Optional clone-relative path with `{role}`. |
| `parentNotifications` | `auto`, `stuck` (default) or `off`. |
| `roles.<role>` | `worktree` (always a new managed worktree), `tiers` (only these `tier` or `tier:effort` values), `aboveTiers` (need `--reason`), `requiredSections` (headings the card must have). `roles["*"]` gives defaults; a role's own entry replaces them field by field. See also the exact-role `grants` field below. |
| `providers.<providerId>` | `roles` that may start it and a forced `permissionMode`. |
| `taskRoles` | Up to 16 `{pattern, role}`: a case-insensitive JavaScript regular expression on `--task` and the brief file that requires the role. |
| `quotaLimits.<providerId>` | Percent 1–100. A confirmed weekly reading at or above it refuses the start; unknown readings proceed. |

A `requiredSections` entry that starts with `#` must equal a whole card
description line. Any other entry is a label: it must equal the line or start
it, followed by whitespace. The section needs a nonblank line, on the label's
own line or below, before the next Markdown heading or configured heading.

| Placeholder | Value |
| --- | --- |
| `{card}`, `{role}`, `{effort}`, `{parent}` | Card key, role, reasoning level, parent thread ID |
| `{tier}`, `{Tier}` | Tier name, and the same with a capital first letter |
| `{tierLevel}` | `above` when the tier is in the role's `aboveTiers`, else `default` |
| `{task}` | Brief: the brief file text, else `--task`. Title: the first line of `--task`, shortened (see Short title task below). |
| `{consumers}`, `{boundary}`, `{reason}` | The arguments, empty when absent |
| `{dependencies}` | `- KEY: status` per predecessor, with ` (not done: this work waits on it)` unless Done, or `none` |
| `{roleFile}` | Absolute path of the role file in the process clone, empty if unset or absent |
| `{processRoot}` | Absolute path of the process clone |
| `{roleGrants}` | Body only. Grant text defined on the exact launching role. |

Rendering is a single pass, so argument text is never expanded again. `{{` and
`}}` are literal braces. Any other `{name}` (a letter or `_`, then letters,
digits, `_` or `-`) is refused. `{roleFile}` and `{processRoot}` point into the
live process clone: start reads it only when Project Instructions reports it
clean at the verified commit, and it can move on afterwards like any process
document. A blank-line block whose
`{consumers}`, `{boundary}`, `{reason}`, `{roleFile}` or `{roleGrants}` is empty is dropped. No
placeholder carries a model ID.

#### Short title task

In the title, `{task}` is the first line of `--task` with whitespace collapsed,
made short for a session list. Only the title changes: the brief, the
`taskRoles` check and the Work Board classification still receive the full
`--task`.

1. One leading repeat of this launch's own card key and role is dropped, with
   the separator after it. The forms are `<role> <key>`, `<key> <role>` and
   `<key>`, matched case-insensitively as whole values and followed by `:`,
   an em or en dash, a spaced hyphen (trailing whitespace on the line still
   counts), or the end of the line. A different key
   or role, a longer word, and mentions later in the line stay as written.
   For `EXA-1` and `lead`, `Lead EXA-1: Check the plan` and `EXA-1 lead - Check
   the plan` become `Check the plan`; `Resume EXA-1` and `EXA-12: Check` do not
   change.
2. A remainder of up to 48 characters is kept as written. A longer one keeps
   the longest run of whole words that fits in 47 characters, loses trailing
   spaces and `, ; : — – -`, and gets `…`. A first word that is itself longer
   than 47 characters is cut inside the word at 47 characters, never inside a
   surrogate pair. If the punctuation cut leaves nothing, only `…` remains.
3. If nothing is left, a title template that ends in `: {task}` loses the
   colon, so the title never ends in `: `.

Set `roles.<role>.grants` to a string of up to 2,000 UTF-16 code units.
Missing, empty or whitespace-only grants drop a block containing `{roleGrants}`.
The wildcard role cannot define grants, and `{roleGrants}` is invalid in the title.
Within grants, Spawn Gate expands only `{card}`, `{role}`, `{parent}`,
`{processRoot}` and `{roleFile}`, once, before inserting the result in the brief.
Other unescaped placeholder names cause `invalid_template` with the template
path and role field. Escape literal braces with `{{` and `}}`. Links and
substituted values are inserted as text.

For a successful preview or newly confirmed Card start using `{roleGrants}`,
an absent or blank grant records `role_grants_missing`. Find it in
`roleGrantEvents` with `bb agent-spawn-gate report --project proj_example --events`.
The event includes the project, card, role, tier, operation and template source
commit. The preview or launch proceeds and the event carries no brief content.

The build sets `spawn.tier`, `reasoningLevel`, `title`, `parentNotifications`,
`permissionMode` (the argument or the provider's forced mode) and the
environment: `--environment` reuses one; `--new-environment worktree` or a
`worktree` role gives a managed worktree on `--base-branch` or the default
branch; otherwise the project default. It also sets
`providerPolicy: {eligible:[{providerId, tier}]}`, so the brief gets the
Provider pace section.

### Approved plan parts

Pass `--plan-part` with a Work Board heading or nested path such as
`Build > Checks`. The selector is trimmed, limited to 500 characters, and
must fit on one line without control characters. Spawn Gate requires the
current plan version to be approved. It validates the section using
`bb work-board plan show` at that exact version and puts this reference in
the brief:

    ## Approved plan part
    Read this approved plan section before starting:
        bb work-board plan show EXA-1 --version 3 --section 'Build > Checks'

The command uses the canonical key and POSIX shell quoting for the selector.
A selector starting with a dash uses `--section='…'`.

Set `planPartExperimentRole` to the exact executor role to opt in per
project. An empty string (the default) disables assignment. Card mode assigns
eligible cards with a current approved plan by the parity of the first
SHA-256 byte of the stable Work Board task ID (even A, odd B).

- A validates the selector and keeps the existing brief.
- B puts the generated reference and caller's `--task` text under separate
  headings, `Approved plan part` and `Routing`. They replace `{task}` or
  are appended if the template omits that content. Caller-supplied brief file,
  consumers, boundary and reason content are omitted from the B brief.
- Other Card-mode starts with the flag append the reference. Starts without the
  flag keep the existing brief, including when an arm is assigned.

Assigned starts and dry runs include `experimentArm` in the result. The
arm follows the token into the consumed admission without changing the
prompt marker. The report's per-project `experimentArms` groups real launch
counts by `arm` and `planPartRequested`, with `starts` and `refusals` counts.
For the comparison, use rows with `planPartRequested: true`.
`report --events` adds `experimentEvents` with `timestamp`, `projectId`,
`arm`, `card`, `planPartRequested`, `reason` and `childThreadId`.
A successful start has `reason: "success"` and its child's thread ID.
Failures after assignment have a reason and a null child ID. Dry runs and
refusals before assignment are excluded from the experiment counts and events.

#### Staffed launches in the experiment

Automatic and emergency Work Board staffing launches (v1 and v2) in Card mode
join the experiment by the same rule: the exact `planPartExperimentRole`, a
confirmed card and a current approved plan. The group never depends on the
provider variant or on how many times one attempt is replayed. A staffed
launch without a plan part still gets a group, with `planPartRequested: false`
and the same brief in both groups.

- A keeps the staffed brief byte for byte, including the appended reference
  to the selected plan part.
- B replaces the main task text with the pinned plan reference and the bound
  task under `Routing`, like a direct B launch. Unlike a direct B launch it
  keeps the explicit `boundary`, `consumers` and above-default reason in
  their fields, and the role grants, title and environment. The inline
  brief the claim carries is not repeated. Boundaries that exist only inside
  that inline text are not carried over.
- The `taskRoles` check reads the claim's task and inline brief (the task
  when there is no brief) before any replacement, so both groups are checked
  on the same text. Plan text is never part of the check.

The group is saved per staffing attempt before the launch is sent and is not
recomputed on a replay. Each attempt writes at most one event, under a key
tied to that attempt:

- one `success` event with the child's ID when the child is confirmed, whether
  the reply reached the sender, a restart intervened or reconciliation found
  the child later;
- one event with the refusal reason and a null child ID after a confirmed
  refusal that started nothing;
- no event for dry runs, for holds before admission (however often they
  repeat) or for an outcome that is still unknown.

Attempts already dispatched before this behavior existed get no group
afterwards.

Events of staffed launches carry `launchKind: "staffed"`. Each staffed B event
also carries `inlineBriefBytes`, the UTF-8 length of the claim's inline brief
(0 when there was none); the text itself is never stored. Direct launches and
older events have neither field. To compare groups of staffed launches only,
select events with `launchKind == "staffed"`; `experimentArms` stays the
shared daily total of every launch.

| reasonCode | retryable | When |
| --- | --- | --- |
| `invalid_builder_config` | false | No Project Instructions source, no `templateFile` or no model tiers |
| `invalid_arguments` | false | Usage, `--model` or `--provider` |
| `invalid_template` | false | Missing file, front matter, unknown key or placeholder, bad pattern |
| `card_not_found` / `wrong_project` | false | Unknown card / board project not linked to the launch project |
| `card_not_open` | false | The card is archived, Done or canceled |
| `board_unavailable` | true | Work Board did not answer or could not verify card lifecycle |
| `plan_not_approved` | false | No current approved plan |
| `plan_part_not_found` | false | Work Board could not find the selected section |
| `plan_unavailable` | true | Work Board could not verify the pinned section |
| `unknown_tier` | false | Tier not in `modelTiers` |
| `tier_not_allowed` | false | Not in the role's `tiers` |
| `reason_required` | false | An `aboveTiers` tier without `--reason` |
| `provider_not_allowed` | false | The tier's provider is limited to other roles |
| `invalid_permission_mode` | false | Conflicts with the provider's forced mode |
| `role_needs_worktree` | false | `--environment` for a `worktree` role |
| `invalid_environment` | false | `--environment` with `--new-environment`, or `--base-branch` without a new worktree |
| `invalid_brief_path` / `unreadable_brief` | false | Relative path / unreadable, not UTF-8 or larger than 100 KB |
| `role_required` | false | A `taskRoles` pattern matched |
| `missing_sections` | false | A required section is absent or empty |
| `quota_exhausted` | true | A confirmed weekly window of the measured reading at or above `quotaLimits` (the fullest window, not the highest-pace one) |

## Card lifecycle before admission

Card mode and Script starts that declare both `--card` and `--role` check
the named Work Board card before admission. An archived card or a card in the
tracker's Done or Canceled status returns `card_not_open`. Restore or reopen
the card, or choose another. Dry runs use the same check. A real start reads
the card again immediately before minting. That narrows the race with a
concurrent Work Board update, but the read and admission are separate operations.

If the lifecycle cannot be verified, `board_unavailable` is retryable so the
caller can retry after Work Board recovers. No child is admitted while the
lifecycle is unknown. A bare mint or a Script start with opaque arguments has
no reliable Work Board card identity and follows its existing path.

## Card parent authority

Set `"requireCardParentRole": true` in the verified Card template front matter to require the actual launch parent to be the current lead on the exact Work Board card, the configured manager of its tracker, or a live top-level session in the same project. This also applies to a configured Script template with an explicit card selector. Pass `--card` and `--role` once each for such a Script launch. A lead can have its own parent. Work Board scheduled and staffed starts, including emergency starts, use the same check. A real start refreshes authority before mint; a concurrent edit after that read remains possible.

`card_parent_role_forbidden` is a confirmed, nonretryable refusal. Ask the card's lead to start the child. `card_parent_role_unverified` is retryable. Neither mints an admission or starts the child. Staffing retains its `gate_refused` outcome and includes the reason in the message. An unset flag in verified policy preserves existing behavior.

## Card-bound admissions

In an enrolled project, the public `mint` method refuses with `card_admission_required` in the forbidden diagnostic. Use a verified card start through the card's lead. Existing Work Board Schedule, Start now and staffing continue through the shared builder. The parent rule checks the launch parent. Requester authority is a separate policy.

A new agent child needs the one-use token and card proof persisted by the verified launch. Dispatch checks both against the launch ledger, project, parent and exact brief. A previously issued token without proof, or a token whose proof disagrees with the ledger, returns `card_admission_required`. Expiry, revocation and consumption remove the token and its proof together; existing sessions and the host top-level human exception remain available.

Enrollment is persisted after a verified policy read. An unreadable policy never clears enrollment. Enrolled or never-verified configured policy holds new admissions with `card_policy_unverified` on read failure. The diagnostic names the cause and the clone when known. A verified Off record preserves legacy dispatch through a source outage; building a new brief still needs its usual source reads. Before rollback, drain or invalidate outstanding admissions and account for the older version's lack of this check.

## Versioned start result

RPC `start.v2` accepts the same input as `start`. An authenticated live call
from Work Board may also carry its persisted `workBoardLaunchId`. It returns
one of:

```ts
type StartV2Result =
  | { outcome: "success"; result: StartOutput }
  | { outcome: "refused"; reasonCode: string; retryable: boolean; message: string };
```

`StartOutput` is the existing dry-run or real-start result. A refusal confirms
the request stopped before minting. The message is for display. Use
`reasonCode` and `retryable` in caller logic.

Only a boundary `unknown_method` from `start.v2` permits a fallback to legacy
`start`. Transport failures, unexpected handler errors and failed output
validation remain RPC errors. Mint may have written an admission before
throwing, and a spawn response can be lost after BB accepted the request.
Reconcile ambiguous outcomes before retrying.

Retryable means the same request may succeed later. Callers must bound
retries, including when provider setup or the Slots status remains unavailable.
The Slots check measures heavy lease support and does not report free slots.
Both Slots preflight sites use the same classification. A legacy Slots reply
can confirm support only for its own local host.

A nonzero builder exit can declare a code and retry hint on its first stderr
line, such as `{"reasonCode":"host_full","retryable":true}`. The result uses
`builder:host_full`. An absent or non-boolean hint means false. The JSON
object allows only these two keys, with normal JSON parsing semantics (last
duplicate key wins). The builder owns the claim that rerunning is safe and
useful. Later lines and successful exits cannot declare retryability. Reports
also group a valid first-line code with a retry hint under `builder:<code>`,
regardless of the hint value.

| Known site or condition | reasonCode | retryable |
| --- | --- | --- |
| threads.get explicitly returns a structured not_found; parent belongs to another project | invalid_parent | false |
| Start requested outside Script mode | wrong_mode | false |
| Invalid configured script/remote/branch, no configured or project remote, unsafe/escaping/untracked script path | invalid_builder_config | false |
| Successful default-branch discovery with no matching HEAD, verified source commit cannot be fetched from the local clone or does not match, configured script missing from the resolved checkout | builder_unavailable | false |
| Builder executable resolution fails or process launch returns ENOENT (e.g. missing executable, interpreter or working directory) | builder_unavailable | false |
| Process runner deadline and output cap when executing the builder itself | builder_timeout / builder_output_limit | false |
| Builder nonzero exit with first-line code; nonzero/tool exit without a valid code | builder:<code> / builder_error | builder boolean / false |
| Malformed or schema-invalid builder stdout; spawn parent mismatch | invalid_builder_output | false |
| Selected provider or pinned model not in eligible list | provider_not_allowed | false |
| Unknown or ambiguous machine selector | invalid_machine | false |
| Known enrolled machine disconnected or inactive | machine_unavailable | true |
| No project source on host; wrong reuse project/host, reuse not ready or path missing; different explicit host; workspace inaccessible; no Git commit; missing providerId for explicit host; unresolved hostId with no default source | invalid_placement | false |
| Active parent waiting for its environment assignment in the implicit-host path | parent_not_ready | true |
| Pace policy or pinned pace rejects | over_pace | true |
| Tier missing from the map; pair not a current tier model; no tier and no model (see Model tiers) | unknown_tier / model_not_current / tier_required | false |
| The launch role is absent from the active Work Board sessionRoles catalog | `session_role_not_in_catalog` | false |
| Spawn Gate could not verify the Work Board sessionRoles catalog | `session_roles_unavailable` | true |
| A linked Work Board card still needs Recap approval | `recap_approval_required` | false |
| Spawn Gate could not verify the Recap gate or establish that it is off | `recap_gate_unavailable` | true |
| Script-mode Work Board selectors are ambiguous, the card is missing or it belongs to another tracker | `invalid_arguments`, `card_not_found`, `wrong_project` | false |
| Script-mode Work Board card lookup is unavailable | `board_unavailable` | true |
| Card-mode argument, template, card, role, environment, brief file or quota refusal (see Card mode) | listed in Card mode | `board_unavailable`, `plan_unavailable` and `quota_exhausted` true, others false |
| Explicit machine provider state is not ready, including an unavailable providerStates RPC fallback | provider_not_ready | true |
| Heavy Slots RPC fails, fails schema validation or returns legacy localHostId only for a different host | slots_status_unavailable | true |
| Valid leaseHosts map has no heavy pool for selected host | heavy_slots_unsupported | false |
| SDK input validation before entry | untagged definite SDK refusal | false |
| Transient or opaque threads.get failure; other unclassified SDK/dependency, Git/bootstrap or process error; caller cancellation; SDK output failure; all failures after entering mint or sending spawn | untagged unknown | no automatic retry |

## Work Board staffing v1

Work Board reads `profiles.list.v1 {projectId?}` to obtain the opaque effective
catalog revision and profile summaries. The host catalog starts empty. Project
entries replace a host entry by key; removing an override reveals the host entry.
Ordinary admissions do not read this catalog. Read a catalog and its concrete
tuples with `bb agent-spawn-gate profiles list [--project ID] [--json]`.

The settings UI changes one entry at a time by owner-only convention. BB cannot
prove who made a settings change, and a client can call the settings endpoint
through the plugin RPC CLI. If a settings path is exposed through
`bb agent-spawn-gate config set`, agents can reach it just as they can reach
`modelTiers`. The owner notice is the only signal the owner receives to detect
such a write. There is no separate catalog CLI write command.

The native `spawn_gate_profile_write` tool uses the host-verified session.
It appears in BB project sessions. For project writes, it checks that the
session is live in that project and is the current Work Board manager of its
sole linked tracker. It checks again after live model validation and before
committing. Work Board must be enabled and at least 0.169.0. Spawn Gate checks
the response shapes, the exact tracker and manager IDs, and the same unique
tracker link on a fresh read. If any check fails, the write is refused. A
Work Board manager change takes effect on the next verified write. There is
no cross-plugin transaction with the final authority read. BB verifies the
calling session. Work Board's manager assignment follows its owner-app
convention.

Host writes still require the separate host catalog manager configured in
Spawn Gate plugin settings. The tool takes the effective `expectedRevision`
and returns `stale_catalog_revision` when a newer edit changed it. Re-read the
catalog before explicitly retrying. Profile changes and effective changes to
the host manager setting create an audit record and an owner notice. A
validated tuple matches the provider's live model ID and effort.

Newer-version notices use an explicitly configured `familyPrefix` when the IDs
share that prefix and have numeric version suffixes. A project model change
notice is sent to the current verified Work Board manager. If the manager or
verified reads are unavailable, delivery waits and is retried. Host model
notices continue going to the configured host catalog manager.

The former project `catalogManagerThreadId` is read-only legacy data and grants
no rights on this version. The UI field is removed with the authorization
change. An older server uses stored IDs again. Before rolling back, confirm
that each stored project ID is empty or matches the current verified live
Work Board manager, and restore the old server and its UI together. If the
check fails, keep the compatible version unless the owner explicitly approves
restoring the former policy and clearing or reassigning the differing values
before resuming catalog writes.

Only authenticated Work Board can call `staffing.start.v1`,
`staffing.emergency.start.v1`, or `staffing.outcome.v1`. Each takes only
`{attemptId}`. Spawn Gate reads the authoritative claim from
`staffing.claim.get.v1`, verifies the card and launch policy, and checks the
unchanged claim immediately before mint. Card-mode builder inputs, including
brief text and its path citations, come from the claim. Script builders see the
bound inputs as their matching arguments and must support those options. A
supplied brief is materialized in a private temporary file during the Script
builder invocation. Direct paths from the claim are never opened as brief files.

Spawn Gate validates tuples on the resolved execution machine. The ordinary
pace selector may choose an explicitly equivalent Card-mode candidate when the
role policy establishes equal tier ceiling and effort. A Script builder must
authorize the exact primary tuple and cannot substitute another tier without
such a policy. `held` with `above_default_reason_required` means no admission
or spawn was attempted. Supplying the reason creates a new revision and attempt;
the original attempt continues to read as held. A `refused` result confirms a
pre-admission refusal. `unknown` requires reconciliation and is not replayed.
A `started` receipt records the confirmed child and actual tuple before the
attachment is attempted. Attachment repair targets that child.

## Work Board active-card admission

Card starts and Script starts with card and role selectors verify Work Board
admission before minting. A capped project returns `project_active_card_limit`
when its Work Board slots are full. Machine capacity has a separate result.
Previews inspect admission without reserving.

A missing or unverifiable Work Board admission response, including a transport
or application failure while the cap is Off, returns
`project_active_card_admission_unavailable` with `retryable: true`. Retry the
same start later. It has minted no admission token and created no child.

When a launch may have reached the host, Spawn Gate keeps the reservation and
reconciles the existing attempt. The original token keeps its normal expiry.
A repeated start does not mint or dispatch another child for that attempt.

An Off project has no Work Board reservation to reconcile through its settings.
After an ambiguous Off launch, inspect the bound parent's children on the host.
If Spawn Gate can verify the exact child, its recovery pass attaches that child
to the card. If the owner no longer wants that verified child, archive that
exact child so recovery can retire the local hold. Preserve the existing
attempt while investigating. Finding no child, waiting for token expiry, or
restarting either plugin does not establish that the host refused the launch.
If the host supplies neither a verifiable child nor proof of no-start, the
local hold remains and a later start of that card is blocked. Do not remove the
ledger row to recover capacity; doing so removes the duplicate-start fence.

Install the Work Board peer first with its cap guard still holding, then the
compatible Spawn Gate build. Complete both disposable installed smoke checks
and verify the older in-flight dispatches have drained before the owner can
enable the cap. Turn the cap Off before disabling, downgrading or rolling
back either plugin.

### Work Board staffing v2

The strength table stores one family per strength and provider. A project
cell overrides the matching host cell. Clearing the cell inherits the host
value. Project writes from `spawn_gate_strength_write` require the live
Work Board manager of the linked tracker. The settings path follows the
owner-app convention. Each effective change is audited.

Work Board proposes a strength and requested effort. Live discovery resolves
the model and the nearest supported effort at or below the requested one, or
`none` for a model that supports only that effort. Receipt fields keep the
model, provider and policy tier actually chosen. The explicit emergency tuple
uses the existing policy checks.

The authenticated v2 capability and readiness reads describe installed
handlers and choices. They do not authorize a start. Enable v2 dispatch only
after installing both peers, checking the archive reader, reconciling all
v1 work, and clearing or migrating any legacy catalog under an approved
transition. V1 outcome lookup remains available.

`report --events` includes `selectionEvents` with the candidate score states,
selected route or hold reason, and evidence time. A continuing staffing v2
`quota_unavailable` hold queues one report to the requesting parent after
180 seconds (three 60-second Tokenomos refresh intervals), keyed to the
attempt across rechecks and restarts. A lost send response retains its
durable claim to avoid a second report. A held start spends no token.
