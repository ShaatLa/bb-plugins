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
- **Launch instruction file:** path inside the rules source, in Instruction mode.
- **Launch instructions:** typed text for Instruction mode without a rules source.
- **Admission lifetime:** 1–60 minutes to use a newly minted token. It does not
  limit the session's duration.

With a rules source, the builder repository and branch are hidden. Without one,
the instruction file is hidden. The page also has the settings of Spawn Gate's
own [rules source](#project-rules-and-skills).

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

## Project rules and skills

A project can have one rules source: a local Git clone with a root file of at
most 4,096 characters and a skills folder. Every new session of the project gets
the root file in its instructions and the valid skills as native skills, also
when the gate is off and for sessions that a person opened.

The source is turned on per project (`sourceEnabled`, off by default):

| Key | Meaning |
| --- | --- |
| `sourceEnabled` | Spawn Gate supplies root rules, skills and launch source itself |
| `sourceClonePath` | Absolute path of a local Git clone |
| `sourceBranch` | The branch the clone must be on; a detached clone at or behind `origin/<branch>` also counts |
| `sourceRootFile` | Root file, relative to the clone |
| `sourceSkillsDir` | Skills folder, relative to the clone; default `.bb/skills` |
| `sourceAllowSync` | Let a launch fast-forward a clean clone that is behind; default `false` |
| `rolesEnabled` | Add configured role files to card session instructions when the gate is on; default `false` |
| `roleFiles` | Map from Work Board role key to clone-relative file path (`roleFiles.<role>` sets one entry, `""` removes it) |
| `roleWrites` | Let the page's **Roles** list edit role texts, and in Script mode add and delete roles; default `false` |
| `rolePushAccount` | `gh` account that fetches and pushes the clone for those writes and opens pull requests; empty uses Git's own credentials and the default `gh` login. With an account, a GitHub SSH `origin` is reached over HTTPS for these calls |

Set them on the Spawn Gate page under **Project settings**, or one at a time with
`bb agent-spawn-gate config set <key> <value> --project <id>`. Turning the source
on needs the clone path, branch and root file, and is refused when a skill name
is also in another enabled project.

```sh
bb agent-spawn-gate check --project proj_example
bb agent-spawn-gate source --project proj_example --sync
```

`check` shows the root status, the skills a new session would get and each
skipped skill with its reason; it works before the source is on. `source` (RPC
`source.get`) shows the launch source: clone, branch, HEAD, the origin tip read
live and a state. With the source off, the state is `disabled` or `not_configured`.

The root is added only when the clone is on the branch and the file is within
the cap; otherwise the session gets one line with the reason and no project
skill. Nothing is cut. A skill that changed in the last 10 seconds waits for a
later session. The name `spawn-gate` is reserved. A
skill name in two enabled projects is offered to neither.

For launches, Spawn Gate uses the exact commit the source verified. In Script
mode `script` is relative to the clone, and in Instruction mode
`instructionFile` is. Start (including dry-run) and mint request on-demand sync.
Stop the clone's other updaters before enabling `sourceAllowSync`: the clone may
have only one writer. The gate refuses stale, missing, wrong-branch, dirty or
unverifiable sources. The `instructions` command reads only. A project without a
source uses its `remote` and `branch` or its typed `instruction`.

### Role files in session instructions

When both `enabled` and `rolesEnabled` are true, a session started for a Work
Board card receives the full text of its configured `roleFiles.<role>` file in
its plugin instructions from the first turn, after the own root rules (if any)
and before Spawn Gate's launch lines. Role files read the local `sourceClonePath`
on `sourceBranch` without a root file or `sourceEnabled` and without network
checks. Two roles may share one file; roles without an entry get nothing extra.

If the branch does not match, the file is missing or not a regular file inside
`sourceClonePath`, or the full instructions would exceed the 32,768-character
plugin limit (measured with `<parent-thread-id>` for the gate lines), Spawn Gate
does not truncate the text: the session receives the path and one line with the
reason. `rolesEnabled` cannot be turned on without `sourceClonePath` and
`sourceBranch`.

### Roles on the page

The **Roles** list on the Spawn Gate page joins what three places know about a
role: its key and label in Work Board's `sessionRoles`, its launch models and
`roleRules` text in the bundled builder's config, and its `roleFiles.<role>`
file.

Every project sees the list. It can be edited only when `roleWrites` and
`rolesEnabled` are on, the clone path and branch are set, and the project
launches in Card mode or with the bundled Work Board builder in Script mode;
otherwise the page says which of these is missing. A read-only page shows the
local file, tracked or not. Card mode edits and restores only the text of roles
that have a `roleFiles` entry: it cannot add or delete a role, or give one its
first file.

- **Save** writes the role's file, commits it alone and pushes it to the branch.
  A role without a file gets `roles/<key>.md`, and its `roleRules` text moves
  there; that earlier text is committed first, so **History** has it. Earlier
  texts of the file can be chosen there and saved again. A file that is also the root rules file (`sourceRootFile`) or the brief
  template (`templateFile`) is not edited here.
- **Add role** adds the key and label to the catalog, gives the role the launch
  models of another role, and creates its file. It is launchable at once.
- **Delete** removes the role from the catalog, the builder config, the setting
  and the clone; a file that another role, the root rules or the brief template
  also uses stays. It is refused while a
  session on an open card holds the role, and the sessions are named. The page
  cannot restore a deleted role.

Where the branch takes direct pushes, a write first fast-forwards a clean clone
to the remote branch, and is refused when the clone has uncommitted or unpushed
changes. When one of the places cannot
be written, the others are put back, and a commit that could not be pushed is
removed. A crash between two writes is not repaired. Other plugins can read the
roles (`roles.list`, `roles.read`, `roles.history`) but not change them. A
session that runs `bb plugin rpc call` is not told apart from the page, so
`roleWrites`, off by default, is what keeps role texts from being written.

#### Branches that accept only pull requests

When `origin` is on GitHub and a ruleset or classic branch protection requires a
pull request or a status check on the branch, **Save** opens a pull request with
the one role file and turns on auto-merge. The rules folder is not written. The
pull request holds the text and its state, which the page shows: checking,
failed (with the check's reason), not merged because the file changed, out of
date, waiting, merged or closed. Another save updates the same pull request;
saving the current text again closes it and deletes its branch. After the merge
the page, or the next launch, fast-forwards the folder. Roles cannot be added or
deleted there, and a role without a file stays read-only.

To enable it:

- Project settings: **Role files** and **Role writes** on, **Folder** and
  **Branch** set, `roleFiles.<role>` for each role to edit, and **Own rules
  source** and **Update from the server** on. **Push account** is optional.
- Repository: on GitHub, **Allow auto-merge** on, and a required check on the
  branch.
- The bb server: `gh` installed and logged in with write access.

Limits:

- The rules are read with `gh` and remembered for a minute. Without a Push
  account a branch whose rules cannot be read counts as taking direct pushes;
  with one the page is read-only and says why. Classic protection is visible
  only to an account with admin rights. An account that may bypass the rules
  still opens a pull request.
- The commits are not signed, so a branch that requires signed commits does not
  merge them.
- The merge commit takes the account's own GitHub merge email. A repository that
  restricts author emails to noreply addresses needs **Keep my email addresses
  private** on for that account.
- A change of other lines of the same file that lands while the check runs is
  combined with the edit by GitHub, unless the branch must be up to date.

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
`ttlMinutes`, the six `source*` keys, `rolesEnabled`, `roleFiles`, `roleWrites`, `rolePushAccount` and `modelTiers` (the whole map). It returns the saved project's complete values. Writes are
serialized to preserve simultaneous project updates.

`source.get` takes `{projectId,sync?}` and returns the project's launch source:
clone, branch, HEAD, origin tip and state. `source.detail` takes
`{projectId}` and returns `{supplier,detail,roles}`: who supplies the rules (`own`
or `none`), for the own source its local state, and the
project's Work Board role catalog and local status of each configured role file.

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

Map a tier to a current `providerId/modelId`, or to an ordered JSON array of
1–32 distinct targets. Change the setting when models change:

```sh
bb agent-spawn-gate config set modelTiers.sol codex/model-example --project proj_example
bb agent-spawn-gate config set modelTiers.top '["codex/model-example-a","claude-code/model-example-b"]' --project proj_example
bb agent-spawn-gate config get modelTiers --project proj_example
bb agent-spawn-gate config set modelTiers.sol '' --project proj_example
```

Each target must be listed by `bb provider models <providerId>` on the bb server.
A scalar tier resolves in Script and Card starts. An ordered tier is selected
through `tiers.start.v1`, which tries ready models in configuration order; its
registry and destination can be different projects. An ordered-only map leaves
direct model starts unrestricted. If at least one tier is scalar, the map is an
allowlist of all its scalar and ordered targets: `start` checks it before minting,
and an enforced project also checks non-exempt agent and CLI starts. Human window
starts are exempt. See [START-CONTRACT.md](START-CONTRACT.md#ordered-model-tiers-and-root-launches)
for discovery, the RPC request, placement and refusals.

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
template in the rules source. The template's JSON front matter
holds the project's rules (title, role file, worktree roles, allowed tiers,
above-default tiers, provider limits and task patterns), and its body is the brief with fixed placeholders.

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
child's brief.

### Starts without a card

Some work has no card yet, such as a session that answers questions from
another tool. The template can permit a role for it:

```json
"roles": {"responder": {"cardlessPlugins": ["example-plugin"]}}
```

The listed plugins can then start that role with `roles.start.v1` (and find it
with `roles.list.v1`), with no card and no parent. The project's model tiers,
the role's template limits and its role file apply. The session works in the
project's checkout, or in its own worktree for a `worktree` role. Add this key
only after installing this version. See
[START-CONTRACT.md](START-CONTRACT.md#starts-without-a-card).

The project's current manager can also start a role without a card, for
example to have a question researched in a separate session. Permit it for an
exact role in the template:

```json
"roles": {"scout": {"cardlessManager": true}}
```

```sh
bb agent-spawn-gate start --project proj_example -- --role scout --tier standard --effort medium --task "Find out why the export is slow"
```

Only that manager can run it, from its own session, and it becomes the parent
and receives the final answer. The role's tiers, provider limits and role file
apply as for a card, and the session takes no place among the active cards. Add
the key only after installing 0.63.0: an older version refuses the whole
template. See
[START-CONTRACT.md](START-CONTRACT.md#starts-by-the-manager-without-a-card).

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

Add `--summary` to a dry run to print only its launch parameters, for example
`bb agent-spawn-gate start --dry-run --summary --json -- --card EXA-1 --role impl`:

```json
{"dryRun":true,"sourceCommit":"<commit>","provider":"example","model":"sample","reasoningLevel":"medium","explicitHostId":null,"environment":"host","workspace":"managed-worktree","builderRequiresHeavyLease":null,"briefBytes":10485}
```

`null` means the result does not set the value. `explicitHostId` is set only when
`--machine` or the project setting chose the machine, and `briefBytes` counts
UTF-8 bytes. Read the full form for the brief, its provider selection note, the
title, permission mode or base branch. A refusal prints as without the flag, and
`--summary` without `--dry-run` is refused before anything runs. RPC results are
unchanged.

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
requires an explicit plugin scope and authorizes the current card Lead or
project manager. Spawn Gate rechecks authority before preview or admission.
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

## Provider selection

For automatic choices, Spawn Gate requests `limits.preferred.v1` from Tokenomos
for the verified launch host. It follows the returned provider order among
eligible models, appending unlisted providers in their original order. A free
verified local Slots device takes priority where review policy permits. If the
advice is unavailable, invalid, timed out or expired, Spawn Gate uses the
original eligible order. The decision and host appear in the launch brief and
dry-run output. Tokenomos advice reserves nothing; Account Pooler chooses the
account. Model and family quota windows are not checked by Spawn Gate.

The host and model checks share an eight-second deadline. A provider that does
not answer in time, including a model list that bb reports as timed out, is not
refused: when no eligible choice is confirmed, the first unanswered one in the
original eligible order starts, without quota advice and with the review author
last. Without a named model it starts on the provider's default. A provider that
answered "not ready" or did not list the model is never selected. A local model
still needs a free Slots device, which keeps its priority. An unpinned start on
a chosen machine also passes a repeated readiness check that gets no answer. A
refusal names the reason for each provider. `tiers.start.v1` tries a model whose
list timed out after the confirmed ones.

Explicit pins require a nonblank reason. `orderedFallback` and legacy Card
`quotaLimits` are accepted as ignored compatibility inputs. Previously stored
`paceThreshold` values have no effect. Historical pace reports remain readable.
See [START-CONTRACT.md](START-CONTRACT.md) for the builder contract.

## Launch activity

```sh
bb agent-spawn-gate activity --project proj_example --since 5m --json
```

One read-only call answers whether a session start is queued, running or recently
confirmed in a project, without reading report history. `--since` takes `<n>s`,
`<n>m` or `<n>h` (default `5m`). The result is one JSON object with `projectId`,
`observedAt`, `since` (the window start), `queued`, `active`,
`lastConfirmedStartAt`, `state` and `reason`. It covers the CLI `start`, RPC
`start`, `start.v2` and `tiers.start.v1`, counted in the destination project.

- `busy`: a start is `queued` or `active`, or a `recent_start` was confirmed
  inside the window. A start is confirmed only when Spawn Gate's own
  `threads.spawn` returns the thread.
- `unknown`: do not treat the project as idle. `history_incomplete`: the plugin
  was activated inside the window. `external_dispatch`: the gate let a first
  dispatch proceed, which the host can still refuse. `open_spawn`: a spawn threw
  or has not returned its thread; `oldestOpenSpawnAt` gives the time of the
  oldest one. It closes when that call returns its thread, also after a plugin
  reload, or when someone clears it (below). `unused_admission`: the gate is
  enabled and a minted admission is unexpired and unused. `observation_failed`:
  activity could not be recorded or read.
- `idle` (`no_activity`): a complete window with none of the above.

Observation limits: history starts at each plugin activation. `mint` alone
confirms nothing, and a separate external spawn is never confirmed. With the
gate off, a spawn outside Spawn Gate's start paths is seen only at its first
dispatch. Dry runs, previews, provider selection and refusals before the spawn
are not starts. `idle` describes the moment of the request: the command locks,
grants and installs nothing.

A thrown spawn stays open until someone clears it:

```sh
bb agent-spawn-gate activity clear --project proj_example
```

Check first that no session was created in the project after
`oldestOpenSpawnAt`, or that the created one is already running. The command
removes the project's open spawns that threw or were cut off by a reload, keeps
those still running in this activation, prints the number removed and their
times, and logs the calling thread.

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

`report --card EXA-1` prints a short summary for one card of `--project`, or of
the current bb project: its failed starts by reason (most frequent first), the
repeated reasons, the selected and held provider decisions, and the project's
totals, including failed starts that have no card key. Dry runs, dispatches and
other cards are not counted for the card. `incomplete` names gaps.
`raw_events_expired` (the window starts more than 30 days ago) and
`totals_expired` (more than 180 days ago) are possible retention gaps: the rows
may be removed, or still be there until the daily pass. `coverage_started_later`
means counting began inside the window, and `details_differ_from_totals` reports
an observed mismatch. No record is not proof of success. It cannot be combined with `--events`.

```sh
bb agent-spawn-gate report --project proj_example --card EXA-1 --from 2025-01-01 --to 2025-01-07 --json
```

The report includes `coverageStartedAt`. Counts start on first load of a
version with metrics. Counters persist across reloads and contain only dates,
project IDs, operations, reason codes and counts. Builder-defined refusals
appear as `builder:<reasonCode>`. See [START-CONTRACT.md](START-CONTRACT.md).

Pass `--events` or RPC `events: true` to also list individual refusals in the
same window, newest first. Events include timestamp, project, operation,
reason, parent thread, card, builder source commit and a structured stderr
diagnostic when available. The historical `fallbacks` list records past
pace fallback starts with the originally selected and realized provider,
measured pace and threshold. The historical `overrides` list records past
over-pace pinned launches and their caller-supplied reasons. Events and totals
have no automatic expiry.
Earlier counts are preserved without reconstructing missing events.

## Brief preview

The **Spawn Gate** page shows what a new session would start with before anything
is launched: the project root rules, the project skills with the reasons of the
skipped ones, the role file that a Card brief names, the brief itself and the lines Spawn Gate adds to the
session's instructions, each with its source and size. Pick a card and a role;
a custom builder also takes its argv, one argument per line. The brief is the one
a dry run builds with the same parent and arguments. A preview mints no
admission, starts nothing and adds nothing to the activity report, and it stays
visible when a later check, such as the active-card limit, would refuse the
launch. RPC `preview` takes `{projectId,args,parentThreadId?}`. `args` is the same
argv as `start` takes, except that in Card mode the preview refuses the
`--brief-file` option. In Script mode the arguments reach the builder unchanged.
bb's own system text and what other plugins add are not shown.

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
are grandfathered when their history has a `turn/started` event after their
first `thread/identity` event, on every provider.

The hook rejects dispatch before provider execution across providers. Thread
creation itself is unhooked: a rejected start can leave an idle row to archive.

The host gives the hook 10 seconds, so it reads only local state and never the
process source, Git or a provider. `start` and the public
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
Any other thread is first checked for a `turn/started` after its first
`thread/identity`, before its token line is looked at, and a thread that already
started proceeds. A rejected start has neither event. A fork copies its source's
turns ahead of its own identity, so a fork created without a prompt that never
ran a turn of its own is refused. The check is up to two local reads, cancelled
together after one second. Either failure refuses the message, so the sender
can send it again, and each has its own stable code in the refusal and in the
dispatch diagnostics: `history_timeout` when the read did not answer within the
second, `history_unavailable` when the read failed at once. The sender sees only
the code and a fixed sentence, never the underlying error. A token line that
belongs to another attempt is never spent or bound by an existing thread.
An admission opens a new session, so an existing thread whose history shows no
turn of its own never reaches the token either: it is refused with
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

### Removed staffing launches

Spawn Gate no longer starts Work Board staffing launches. The staffing methods,
the profile catalog, the strength table, their commands, settings and agent
tools, and the staffing dispatch setting are gone. Ordinary Script, Card,
instruction and scheduled launches are unchanged, and a new start never adopts
or re-dispatches an old staffing record.

What earlier staffing launches and settings wrote stays on disk. Existing
records keep their handling: startup normalization, the periodic recovery scan,
`activeCards.reconcile.v1`, already-issued admissions and the one-time operator
close. None of them starts a launch. See
[the start contract](START-CONTRACT.md#removed-work-board-staffing), which also
gives the install order with Work Board.

### Activity retention

At startup and once a day, Spawn Gate removes raw report events older than
30 days and keeps daily totals for the current UTC day and the previous 179
days.
`report --events` includes the individual events still within raw retention.
`coverageStartedAt` is the original start of metric collection.

The same pass removes expired tokens and their token metadata. Thread
admissions, and launch and staffing replay records
are preserved. The server logs each successful pass with its cutoffs and
deletion counts. The local SQLite row in `gate_retention_status` records the
last successful pass. SQLite can reuse freed pages within the existing file.

For Script review builders that opt into author fallback, the author's provider
is considered only after other providers lack confirmed readiness. Unknown
quota is not confirmation. Every provider pin requires a reason; the selection
log and brief record the choice. Card mode retains its own routing rules.
