# Spawn Gate

Persistent per-project launch workflows for new agent sessions. The core
`message.dispatch` hook enforces a one-use admission before any provider runs.
Install entry, package directory and plugin ID: **spawn-gate**. The CLI remains `bb agent-spawn-gate`.

## Upgrade from agent-spawn-gate

Existing `spawn-gate` installations keep their project settings and activity
history. Automatic import from the old `agent-spawn-gate` plugin ID has ended.
If you still use only that ID, pause launches, record the old project settings,
and retain the old installation and its data for offline recovery. Disable the
old plugin before enabling `spawn-gate`, then recreate the project settings
and validate them with a dry run before resuming launches.

## Settings

Open **Settings → Installed plugins → Spawn Gate**. Select a project in
the dropdown. Every project offers the same settings:

- **Enable spawn gate:** require admission for new agent and CLI starts.
  Disabled by default for every project.
- **Launch method:** Script, Card or Instruction.
- **Brief template file:** clone-relative template path, shown in Card mode.
- **Builder repository:** optional HTTPS or SSH Git remote, shown in Script mode.
  Leave it blank to use the project's Git remote. Use the BB server's existing
  Git authentication.
- **Builder branch:** optional Git branch name in the selected repository.
  Leave it blank to use that remote's default branch.
- **Execution machine:** optional machine ID or name for child sessions.
  Leave it blank to keep normal placement.
- **Launch script:** repository-relative path, shown in Script mode.
- **Launch instruction file:** clone-relative path in Instruction mode when
  Project Instructions is enabled.
- **Launch instructions:** typed text for Instruction mode in other projects.
- **Admission lifetime:** 1–60 minutes to use a newly minted token. It does not
  limit the session's duration.

Valid edits save automatically, in order, without disabling or remounting the
controls. Invalid fields remain editable until corrected. Errors are shown in
place. Settings persist in plugin KV storage independently per project.
New projects appear when the settings page loads, without reloading the plugin.
The UI uses bb's SettingsSection layout and official version-pinned controls;
there is no custom stylesheet.

The selected workflow and mint procedure are contributed to agents when their
provider sessions are next constructed. Existing sessions are not hot-rewritten.
Refusals also show how to use the selected workflow. In Script mode, start
executes the configured builder from the selected source. In Instruction mode,
read the current text with `bb agent-spawn-gate instructions` before minting.

## Shared project process source

When Project Instructions is enabled for the project, Spawn Gate resolves its
server-local process clone through `source.get`. In Script mode, set `script`
relative to that clone. In Instruction mode, set `instructionFile` relative to
the clone. For example:

```sh
bb agent-spawn-gate config set instructionFile docs/launch.md --project proj_example
bb agent-spawn-gate instructions --project proj_example
```

Spawn Gate uses the exact commit verified by Project Instructions. Start
(including dry-run) and mint request on-demand sync. With Project Instructions
`allowSync` enabled, it can fast-forward a clean clone that is behind origin.
Stop the clone's external updater before enabling `allowSync`. While it is off,
keep the existing updater running. The gate refuses stale, missing, wrong-branch,
dirty or unverifiable enabled clones. The `instructions` command reads only. To
refresh a stale Instruction source on demand when `allowSync` is enabled, run
`bb project-instructions source --project proj_example --sync` before reading it.
A disabled or unconfigured project continues using its existing `remote` and
`branch` or its typed `instruction`.

## Settings RPC

UI and CLI share the same schema-validated RPC and storage. Run
`bb plugin rpc inspect spawn-gate` for the RPC descriptions and schemas.
Use one field per call for agent settings changes. The whole-object RPCs below
remain available for existing clients. Settings changes apply to all future
starts in the selected project.

```sh
bb plugin rpc call spawn-gate settings.read --json
bb plugin rpc call spawn-gate settings.write --input-file settings.json --json
```

`settings.read` takes null and returns `{projects:[{id,name,values}]}`.
`settings.write` takes `{projectId,values}`, where values is a partial object
with `enabled`, `method` (`script|instruction|card`), `instruction`, `templateFile`, `script`,
`remote`, `branch`, `machine`,
`ttlMinutes` and `modelTiers` (the whole map). It returns the saved project's complete values. Writes are
serialized to preserve simultaneous project updates.

Example settings.json (use an existing bb project ID):

```json
{"projectId":"proj_example","values":{"enabled":false,"method":"script","script":"tools/spawn.py"}}
```

For one project or field:

```sh
bb agent-spawn-gate config get --project proj_example
bb agent-spawn-gate config get enabled --project proj_example
bb agent-spawn-gate config set ttlMinutes 15 --project proj_example
bb agent-spawn-gate config set remote git@git.example.test:owner/builders.git --project proj_example
bb agent-spawn-gate config set branch tools/builders --project proj_example
bb agent-spawn-gate config set machine host_example --project proj_example
```

RPC `config.get` takes `{projectId,key?}`. RPC `config.set` takes
`{projectId,key,value}`. Calls with a key return just that field, e.g.
`{"ttlMinutes":15}`. A get without a key returns that project's settings.
The CLI accepts `true` or `false` for `enabled`, and an integer from 1 to 60
for `ttlMinutes`. If omitted, `--project` defaults to the CLI context.
Set `remote` to an empty string (`''` in the shell) to restore the project's Git remote.
Set `branch` to an empty string to restore the remote's default branch.
Set `machine` to an empty string to restore normal placement.

## Model tiers

Name tiers, not model IDs. Map each tier to its current model once per
project, and change only that setting when models change:

```sh
bb agent-spawn-gate config set modelTiers.sol codex/model-example --project proj_example
bb agent-spawn-gate config get modelTiers --project proj_example
bb agent-spawn-gate config set modelTiers.sol '' --project proj_example
```

The model must be listed by `bb provider models <providerId>` on the bb server.
The default empty map turns the rule off. With tiers configured, Spawn Gate
resolves a builder's `spawn.tier` to the current model and refuses every
other provider and model pair. It checks `start` before minting. With
enforcement on, it also checks every non-exempt agent or CLI start before its
admission is used, including `mint` followed by `bb thread spawn`. Human window
starts are exempt. A project with enforcement off checks only `start`.
Agents see the tier names, never model IDs. See
[START-CONTRACT.md](START-CONTRACT.md#model-tiers) for the fields and codes.

## Work Board Recap approval

Projects can turn on `requireRecapApproval` in Work Board. Spawn Gate checks
the current card before minting an admission for `executor`, `designer`, and
`qa`. It applies the same check in dry runs and with `--plan-part`. Work Board
determines which cards are exempt. A blocked start names the card and the Recap
revision when one exists.

In Script mode this applies when the builder receives both `--card` and
`--role` before any argument terminator. Builders with different selectors,
implicit roles, or different role keys keep their own behavior. An unreachable
Work Board blocks these card starts when Spawn Gate cannot verify the policy.
Confirmed off and older Work Board versions that report the setting as unknown
keep the existing behavior. See [the start contract](START-CONTRACT.md#work-board-recap-approval).

## Work Board session roles

When a start names a Work Board card and role, Spawn Gate verifies that the
role key is active in the linked Work Board project's `sessionRoles` catalog.
It attaches a successfully started child with that exact key. Card mode uses
its validated arguments. Script mode reads explicit `--card` and `--role`
before any argument terminator. Projects with custom launch roles must add
them to the catalog before adopting role-bearing starts.

Find sessions by their attachment role, including roles retired from the
catalog:

```sh
bb agent-spawn-gate sessions --card EXA-1 --role lead
```

For `lead`, the result includes only the current assignment. Check that
session's availability separately. An empty lookup exits nonzero and names
the card and role. Older Work Board versions that lack the catalog keep
legacy launches and require an upgrade for this lookup.

Confirmed starts still return their child ID if the attachment could not be
confirmed. Use that ID to check or correct the existing child's attachment
in Work Board. See the [start contract](START-CONTRACT.md#work-board-session-roles).

## Card mode

Card mode replaces a project builder script. Spawn Gate itself builds the
launch from a Work Board card, the project's model tiers and one Markdown
template in the Project Instructions clone. The template's JSON front matter
holds the project's rules (title, role file, worktree roles, allowed tiers,
above-default tiers, provider limits, task patterns, required card sections
and quota limits), and its body is the brief with fixed placeholders.

```sh
bb agent-spawn-gate config set templateFile .bb/brief.md --project proj_example
bb agent-spawn-gate config set method card --project proj_example
bb agent-spawn-gate start --dry-run -- --card EXA-1 --role reviewer --tier standard --effort medium --task "Review the change"
```

See [START-CONTRACT.md](START-CONTRACT.md#card-mode) for the arguments,
placeholders, rules and refusal codes, and [examples/card/brief.md](examples/card/brief.md)
for a template. Set `roles.<role>.grants` and use the body-only
`{roleGrants}` placeholder to include grant text for just the launching role.
Use `report --project <id> --events` to find successful previews and launches
whose opted-in template omitted the grants block.

Session titles stay short. In the title, `{task}` is the first line of `--task`
without a leading repeat of the launch's own card key and role (`Lead EXA-1:`,
`EXA-1:`, `EXA-1 lead -`). A remainder of up to 48 characters is kept as
written. A longer one is cut to whole words that fit in 47 characters and ends
with `…`, so the `{task}` part never exceeds 48. The exception is a first word
longer than 47 characters: it is cut inside the word at 47 characters before
the `…`. Trailing spaces and `, ; : — – -` are removed before the `…`, and if
nothing else is left the part is just `…`. For card `EXA-1` and role `lead`,
`--task "Lead EXA-1: Check the plan"` gives the title
`EXA-1 lead · Mid medium: Check the plan`. Other keys and roles, and mentions
later in the line, are kept. If nothing is left and the title template ends in
`: {task}`, the trailing colon is dropped. The full `--task` still goes into
the brief. See
[START-CONTRACT.md](START-CONTRACT.md#short-title-task).

Use `--plan-part "Build > Checks"` to select a section of the current
approved Work Board plan. Spawn Gate validates it and pins the version in the
child's brief. A project can opt its executor role into the experiment:

```sh
bb agent-spawn-gate config set planPartExperimentRole executor --project proj_example
bb agent-spawn-gate report --project proj_example --events
```

Pass the flag on every launch in the comparison. A validates the selector
and keeps the existing brief. B includes the pinned reference and the
`--task` routing text. The report groups real starts and refusals by arm
and whether the flag was supplied. Set the role to `''` to turn assignment off.

Work Board staffing launches in Card mode join the same experiment. A staffed
launch without `--plan-part` is assigned too and records
`planPartRequested: false`. Group B keeps the staffed launch's explicit
boundary and consumers, and replaces only the main task text. Each staffing
attempt writes at most one event, when its child is confirmed or when a
refusal is confirmed to have started nothing. Replays, holds and unknown
outcomes write none. Staffed events carry `launchKind: "staffed"`, and group B
adds `inlineBriefBytes`. Compare staffed groups on those events alone, and
mark the start of a run by the UTC time you install this version: events
before that time belong to the earlier direct-launch pilot. When a window
starts or ends inside a UTC day, filter the events from `report --events
--json` by `timestamp` over the exact half-open interval, and check the totals
by `arm` and `planPartRequested`. Raw events live 30 days, so export them
after the 14 days end and within 30 days of the run's start. Round that
deadline down to the start of the first UTC day of the query when the boundary
days must be complete.

## Start command and RPC

```sh
bb agent-spawn-gate start --project <projectId> --parent-thread <threadId> -- <builder args...>
bb agent-spawn-gate start --project <projectId> --parent-thread <threadId> --dry-run -- <builder args...>
```

Project and parent default to the invoking CLI context. Pass each selector once.
Put Spawn Gate flags before the first `--` and builder arguments after it:

```sh
bb agent-spawn-gate start --project proj_example --parent-thread thr_example --dry-run -- --card EXA-1
```

A misplaced `--dry-run` among builder options is rejected. A later real start
fetches and runs the builder again. The plugin owns a clean checkout under its
data directory. It fetches the selected Git branch, runs the configured JSON
builder there, validates its output, mints the exact brief and starts the child
via bb SDK. No stale
checkout fallback; no automatic spawn retry. This command requires
Script or Card mode. Instruction mode keeps the mint workflow below.

RPC `start` input: `{projectId,parentThreadId,args:string[],dryRun?,machine?,requiresHeavyLease?}`.
The CLI and RPC return the same JSON. Dry-run runs the builder without minting
or spawning. See [START-CONTRACT.md](START-CONTRACT.md) for builder stdin/stdout,
allowed spawn fields and result shapes. The [Work Board builder example](examples/work-board/README.md)
uses the current Work Board manager and verifies the registered plugin owner
before launch. The `spawn_gate_owner` tool checks the same manager assignment
before an audited update.
Builders run on the bb server machine;
absolute path arguments must be accessible there. The plugin puts the server's
bb CLI on builder PATH and sets its absolute BB_CLI. Python builders use the
server PATH's python3; both resolved paths are recorded in plugin logs. Child environment paths
refer to the selected execution host. A non-personal host workspace without
hostId uses the parent session's host, then the project default source host.
Missing host routing fails before minting; dry-run shows the resolved hostId. Each subprocess has a 60-second timeout
and a combined 1 MiB stdout/stderr limit. Starts serialize per project.

The builder is trusted repository code: it must only build the brief and spawn
parameters. It must not mint or spawn children itself.

### Execution machine

Pass `--machine <id-or-name>` before `--` to select a machine for one
launch. It takes precedence over the project's `machine` setting. Opted-in
results include `hostId`, including in dry-run. Capacity and queuing are
handled by bb on that machine.

For project checkout and managed worktree launches, set up a project source
checkout on that machine. For reuse, select a ready environment in the same
project and on the selected machine. An explicit unmanaged path must exist on
that machine. Install the provider CLI and sign in there, or enable supported
pooled credentials. The builder must supply `spawn.providerId`.

Declare heavy work with `--requires-heavy-lease` or
`requiresHeavyLease: true` in the builder output. Spawn Gate refuses an
opted-in start when Slots cannot provide heavy leases on that machine.
The child acquires its own lease.

The builder still runs on the bb server, which must be able to read its input
files. The selected execution host is available to the builder as
`BB_SPAWN_HOST_ID`.

For RPC callers, `start.v2` returns a success or a confirmed pre-mint
refusal with `reasonCode`, `retryable`, and `message`. Bound retries, and
reconcile ambiguous RPC errors before trying again. Fall back to legacy
`start` only on `unknown_method`. See the code list in START-CONTRACT.md.

## Weekly provider pace

When Tokenomos can supply a fresh, matching reading, Spawn Gate uses its
weekly pace, forecast and room. A fresh reading with unknown pace or room
keeps those values unknown. Unavailable readings use the Account Pooler
or provider usage calculation below. Spawn Gate still checks the launch
host, model and Pooler account eligibility before using a reading.

`report --events` includes `paceReadings` for successful starts with readings.
Each entry identifies the provider and whether its reading came from
`tokenomos`, `account-pool` or `provider`.

A role-aware Script builder supplies `providerPolicy` in its v1 output. The
policy lists the providers eligible for the requested role and, optionally, an
explicit reason supplied by the caller. Spawn Gate enforces the list, reads the
weekly windows from the providers' usage RPCs on the target host, and records
each provider's pace and source in the admitted brief and `start` result.
Antigravity uses the weekly pool for the candidate's model.

Pace is the share used divided by the share of the window elapsed at the
measurement. Before 4% of a weekly window has elapsed, usage is too coarse to
report or enforce a numeric pace. During that period, a fresh reading establishes
room only when more than 96% of quota remains. When a Work Board role has multiple
eligible providers and the
preferred provider reaches the threshold, Spawn Gate selects the first alternative
in role order with confirmed room (pace below 1.0 and quota remaining). If no
alternative qualifies, start refuses before minting. Other Script builders can
opt into this behavior. Without the opt-in, start refuses when an eligible
alternative has room and suggests that provider. A caller-supplied reason can
override a pace refusal. Unknown, stale, expired or exhausted readings cannot
establish room. The same check runs during dry-run.

When Account Pooler routes Codex or Claude Code, Spawn Gate uses the lowest
measured weekly pace among available accounts with room, or the lowest known
pace among the remaining available accounts. It excludes unavailable accounts
and accounts whose quota for the requested model is exhausted. This describes
available pool capacity. Account Pooler chooses the session's actual account.

The default threshold is 1.25. Read or change the native setting:

```sh
bb plugin config spawn-gate
bb plugin config spawn-gate set paceThreshold 1.4
bb plugin config spawn-gate unset paceThreshold
```

See [START-CONTRACT.md](START-CONTRACT.md) for an example builder payload.
Builders without `providerPolicy` and the legacy `mint` RPC lack role
eligibility data and keep their existing behavior.

## Activity report

Open **Spawn Gate** in the bb sidebar to filter activity by project and period,
view refusal reasons, and edit the selected project’s launch settings.

```sh
bb agent-spawn-gate report --project proj_example --from 2025-01-01 --to 2025-01-07
```

RPC `report` takes `{projectId?,from?,to?,events?}`. Both return JSON. Dates are
inclusive UTC dates. The default window is seven days ending at `--to`
(today if omitted). Omit the
project to report all projects. Each row counts successful Script-mode
`start` calls, successful dry-runs, blocked admission dispatches and
refusals by operation and reason. A successful start means bb accepted the
spawn request. Legacy `mint` calls do not enter the start totals.
A rejected spawn can appear in both the start and dispatch counts.

The report includes `coverageStartedAt`. Counts start on first load of a
version with metrics. Counters persist across reloads and contain only dates,
project IDs, operations, reason codes and counts. Builder-defined refusals
appear as `builder:<reasonCode>`. See [START-CONTRACT.md](START-CONTRACT.md).

Pass `--events` or RPC `events: true` to also list individual refusals in the
same window, newest first. Events include timestamp, project, operation,
reason, parent thread, card, builder source commit and a structured stderr
diagnostic when available. The optional `fallbacks` list records successful
pace fallback starts with the originally selected and realized provider,
measured pace and threshold. The optional `overrides` list records successful
over-pace pinned launches and their caller-supplied reasons. Events and totals
have no automatic expiry.
Earlier counts are preserved without reconstructing missing events.

## Mint RPC

After following the configured workflow, call:

```sh
bb plugin rpc call spawn-gate mint --input-file request.json --json
```

Input: `{projectId,parentThreadId,brief}`. The parent must belong to the project.
Provide a nonempty plain task brief, for example:

```json
{"projectId":"proj_example","parentThreadId":"thr_example","brief":"Review the proposed change."}
```

A brief containing an `agent-admission ` line is rejected. Remove the line before minting. Minting also works
while enforcement is disabled, allowing rollout checks before enabling it.

Output: `{token,expiresAt,prompt}`, with expiresAt in epoch milliseconds.
The returned prompt inserts `agent-admission v1 token=<64 hex characters>` as
its second line. Submit it verbatim:

```sh
bb thread spawn --project proj_example --parent-thread thr_example --prompt-file prompt.txt
```

Mint again if the project, parent or brief changes, or the admission expires
or was used. Admissions are cryptographically random, project/parent/brief scoped,
time-limited and single-use. SQLite stores token and brief hashes. Exact
prompt binding, expiry and token consumption are checked transactionally.
Consumed admissions and settings survive reloads. Each admitted session's
follow-up messages remain unrestricted.

## Policy and limits

For an enabled project, all new agent and CLI starts require admission,
including CLI starts without a parent. bb currently attributes agent shell
starts as user/no-sender, so CLI origin cannot receive the human exemption.
Human top-level starts from bb windows are exempt. Existing provider sessions
are grandfathered using their `thread/started` event.

The hook rejects dispatch before provider execution across providers. Thread
creation itself is unhooked: a rejected start can leave an idle row to archive.

The host gives the hook 10 seconds, so it reads only local state and never the
process source, Git, Project Instructions or a provider. `start` and the public
`mint` still verify the source afresh and save the result; the hook uses the
check they last saved (`card_admission_enrollment_v1`), never compares the
template setting and never writes it. A token is handled in this order:

| Local state | Hook answer |
| --- | --- |
| The token has a card proof | Strict check of the token, expiry, project, parent, full brief, exact attempt and proof, whatever the saved policy says now (a confirmed Off or a template change does not relax it). A proof that does not match refuses with `card_admission_required`; an expired or wrong token gets its usual refusal. Nothing is spent on a refusal. |
| No proof, saved Off | The ordinary admission check, including after a template change. |
| No proof, saved On | `card_admission_required`, token not spent. |
| No proof, no saved check, policy needs one | `card_policy_unverified`, token not spent. |
| No proof, no saved check, policy needs none | The ordinary admission check. |

A pending thread's first `start-turn` is a new session and reads no history.
Any other thread is checked for `thread/started` first, before its token line is
looked at, and a thread that already started proceeds. That local read is
cancelled after one second. Either failure refuses the message, so the sender
can send it again, and each has its own stable code in the refusal and in the
dispatch diagnostics: `history_timeout` when the read did not answer within the
second, `history_unavailable` when the read failed at once. The sender sees only
the code and a fixed sentence, never the underlying error. A token line that
belongs to another attempt is never spent or bound by an existing thread.
An admission opens a new session, so an existing thread whose history shows no
`thread/started` never reaches the token either: it is refused with
`existing_thread_not_started`, the token stays unspent, and an in-flight attempt
keeps its own child.

Tokens prove admission for the exact brief, not execution of a trusted script.
An RPC-capable agent can mint directly. Strong script attestation needs a
protected credential or trusted caller identity from core. A caller able to
forge core UI-origin metadata can also impersonate an exempt window start.
The plugin must be installed and enabled; safe mode unloads third-party gates.

## Development

```sh
npm ci
npm run typecheck
npm test
bb plugin build .
bb plugin reload spawn-gate
```

Tests cover provider rejection, human exemptions, token binding/expiry/replay,
reload persistence, per-project workflows and settings, and autosave ordering
without replacing focused controls. See UPSTREAM.md for vendored UI provenance.

### Staffing profiles

Spawn Gate owns the host catalog and optional project overrides used by Work
Board staffing. The catalog starts empty. Use the Spawn Gate settings to edit
one entry or `bb agent-spawn-gate profiles list --project <id>` to inspect the
effective entries. The current manager of the linked Work Board tracker can
write project entries through `spawn_gate_profile_write` with the current
catalog revision. Spawn Gate confirms that authority on each write against
enabled Work Board 0.169.0 or later. Host catalog manager authority is
configured separately in Spawn Gate plugin settings. See
[the staffing contract](START-CONTRACT.md#work-board-staffing-v1) for authority
checks, model-change notices, rollback and staffing receipts.

### Activity retention

At startup and once a day, Spawn Gate removes raw report events older than
30 days and keeps daily totals for the current UTC day and the previous 179
days. The plan-part experiment summary uses those daily totals.
`report --events` includes the individual events still within raw retention.
`coverageStartedAt` is the original start of metric collection.

The per-attempt group and one-time event key of a staffed launch are kept, so
a replay after cleanup cannot add its event again.

The same pass removes expired tokens and their token metadata. Thread
admissions, their experiment arms, and launch and staffing replay records
are preserved. The server logs each successful pass with its cutoffs and
deletion counts. The local SQLite row in `gate_retention_status` records the
last successful pass. SQLite can reuse freed pages within the existing file.

For Script review builders that opt into author fallback, the author's provider
is considered only after other providers lack confirmed readiness. Unknown
quota is not confirmation. A pin to the author requires a reason; the selection
log and brief record the choice. Card mode retains its own routing rules.
