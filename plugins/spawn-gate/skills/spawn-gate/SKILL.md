---
name: spawn-gate
description: Follow Spawn Gate project workflows and mint one-use child-start admissions.
---

When Spawn Gate is enabled, every new agent or CLI session needs an admission
for its project, parent thread and exact task brief. Follow the project's
configured workflow. Human top-level bb windows are exempt. A rejected start
can leave an idle thread to archive.

## Script mode

Use `start` to run the configured builder at the selected branch, validate
its output, mint the admission and start the child. Put Spawn Gate flags before
the first `--` and builder arguments after it. Pass each project and parent
selector once. Omitted selectors use the invoking CLI context.

```sh
bb agent-spawn-gate start --project proj_example --parent-thread thr_example --dry-run -- --card EXA-1
```

`--dry-run` runs the builder without minting or spawning. A later real start
fetches and runs the builder again. The builder must only assemble the brief and
spawn parameters. It must never mint or spawn. Absolute builder input paths
must be readable on the bb server. See START-CONTRACT.md for builder arguments
and output, and RPC `start` with `{projectId,parentThreadId,args,dryRun?}`.

To check only what a launch would run on, add `--summary`:

```sh
bb agent-spawn-gate start --dry-run --summary --json -- --card EXA-1 --role impl
```

It prints `sourceCommit`, `provider`, `model`, `reasoningLevel`, `explicitHostId`,
`environment`, `workspace`, `builderRequiresHeavyLease` and `briefBytes`; `null`
means not set. Read the full form instead for the brief and its provider
selection note (why this provider, whether readiness was confirmed), the title,
permission mode or base branch. Neither form guarantees a later start, and a
start needs no earlier dry run.

For a one-off machine choice, pass `--machine host_example` before `--`.
This overrides the optional per-project `machine` setting. Check `hostId`
in the dry-run or start result. The project source or reused workspace and
the provider must be ready on that machine. The builder and its inputs stay
on the bb server. Pass `--requires-heavy-lease` for a child that will need a
heavy Slots lease.

When a builder supplies eligible providers, automatic selection follows the
host-scoped Tokenomos provider order, with a verified free local Slots device
first where review policy permits. Missing or expired advice falls back to the
eligible order. The brief records the decision. Model quota windows are not
checked. Every explicit provider pin requires a nonblank reason.

For RPC callers, `start.v2` returns a success or a confirmed pre-mint
refusal with `reasonCode`, `retryable`, and `message`. Bound retries, and
reconcile ambiguous RPC errors before trying again. Fall back to legacy
`start` only on `unknown_method`. See the code list in START-CONTRACT.md.

Card mode and Script mode with both `--card` and `--role` refuse archived,
Done or canceled cards before admission. Restore or reopen the card, or choose
another. If Work Board cannot verify the card's status, retry once its access
is restored.

## Launch activity

```sh
bb agent-spawn-gate activity --project proj_example --since 5m --json
```

Read this, not `report`, to learn whether a session start is in progress or was
recently confirmed. `busy` is a queued or running start, or a confirmed one
inside the window. `unknown` means the outcome or the history is unclear; never
treat it as idle. `idle` means the gate saw nothing in a complete window.

With enforcement off, a spawn outside Spawn Gate's start paths (CLI `start`,
RPC `start`, `start.v2`, `tiers.start.v1`) is invisible until its first
dispatch, so `idle` can be read while such a launch is in progress. A `mint` can
surface as `unused_admission` while enforcement is on; an external spawn's first
dispatch can surface as `external_dispatch`. Both read `unknown` and are never
confirmed.

History starts at each plugin activation. The command takes no lock and grants
nothing. `--help` lists every `reason`.

A spawn that threw keeps its project `unknown` (`open_spawn`) until it is
cleared. First check that no session was created in the project after
`oldestOpenSpawnAt`, or that the created one is already running; then run
`bb agent-spawn-gate activity clear --project proj_example`.

## Model tiers

A scalar tier (for example `sol`) names its current model for Script and Card
starts. When at least one scalar tier is configured, the map allows only its
scalar and ordered targets on `start` and, in an enforced project, on non-exempt
agent or CLI starts. List tiers with `bb agent-spawn-gate config get modelTiers
--project proj_example`. A builder emits `spawn.tier` instead of `spawn.model`.

An ordered tier is an array of 1–32 targets; use `tiers.start.v1` for ordered
selection. An ordered-only map does not restrict direct model IDs. See
`START-CONTRACT.md` for discovery, the launch request and destination policy.

## Card mode

In a Card-mode project, name the card, role, tier, effort and task. Spawn Gate
builds the brief from the project's template:

```sh
bb agent-spawn-gate start --dry-run -- --card EXA-1 --role reviewer --tier standard --effort medium --task "Review the change"
```

Optional: `--brief-file /absolute/path`, `--consumers`, `--boundary`,
`--reason` (required for a tier above the role's default), `--environment ID`
or `--new-environment worktree [--base-branch NAME]`, `--permission-mode`.
Never pass `--model` or `--provider`. A refusal names its rule; fix the
arguments or the card, not the template.

Only the project's current manager starts without `--card`, from its own
session: its successor, or a role whose template entry sets
`"cardlessManager": true` (the answer comes back to the manager). There
`--brief-file` adds to `--task` instead of replacing it:
`bb agent-spawn-gate start -- --role manager --tier standard --effort medium --task "Manage the project"`.

Use `--plan-part "Build > Checks"` to select a section of the current
approved Work Board plan. Spawn Gate validates it and pins the version in the
child's brief.

## Instruction mode and existing mint integrations

Read and follow the current launch instructions first:

```sh
bb agent-spawn-gate instructions --project proj_example
```

With a rules source, `script` and `instructionFile` resolve from the project's
verified process clone. Start and mint request a fast-forward if the source
allows sync. Reading `instructions` is read-only. For a stale clone with sync
allowed, run `bb agent-spawn-gate source --project proj_example --sync` before
reading.
Otherwise wait for the updater or ask the project owner to repair the clone.
Save the mint request as `request.json`, using a parent in the target project
and a nonempty task brief without any `agent-admission ` line.

```json
{"projectId":"proj_example","parentThreadId":"thr_example","brief":"Review the proposed change."}
```

```sh
bb plugin rpc call spawn-gate mint --input-file request.json --json
bb thread spawn --project proj_example --parent-thread thr_example --prompt-file prompt.txt
```

Save the returned `prompt` verbatim to `prompt.txt` before running the second
command. Use a prompt once, before `expiresAt`. Mint again if the brief, project,
or parent changes, or the admission expires or was used. A token binds those
inputs. Compliance with the workflow remains the caller's responsibility.

## Project rules and skills

A project's root rules and skills come from Spawn Gate's rules source, on when
`sourceEnabled` is. A session that lacks them: run
`bb agent-spawn-gate check --project proj_example`
for the root status and each skipped skill with its reason. The root is added
only when the clone is on its branch and the file is at most 4,096 characters;
a skill changed in the last 10 seconds waits for a later session.

With both `enabled` and `rolesEnabled` on, sessions started for a Work Board
card also receive the configured `roleFiles.<role>` text from `sourceClonePath`
on `sourceBranch` directly in their instructions (within the 32,768-character
plugin limit shared with own root rules and gate lines). Missing, wrong-branch,
non-regular, or oversized files are not truncated; the session receives the path
and reason instead.

## Settings and reports

Read or change one project field at a time. Use the configured workflow when
launching. A settings write changes project-wide policy for future starts.

```sh
bb agent-spawn-gate config get method --project proj_example
bb agent-spawn-gate config set ttlMinutes 15 --project proj_example
bb agent-spawn-gate report --project proj_example --from 2025-01-01 --to 2025-01-07
```

Choose the report by the question:

- How is the project doing: `report`, with its totals by operation and reason.
- Why did this card's starts fail, and does it repeat: `report --card EXA-1`.
  `card.reasons` is sorted by count, so the first entry is the leading reason.
  `providerDecisions` counts selected and held choices, not confirmed starts.
  `projectTotals` belongs to the whole project; a failure without a card key is
  never counted for a card. A nonempty `incomplete` means the numbers can be
  short (the two `_expired` entries say only that retention may have removed
  rows), and no record is not proof that a start succeeded.
- Anything else: `report --events`, filtered by your own script. It can exceed
  1 MB, so print only the answer.

```sh
bb agent-spawn-gate report --project proj_example --card EXA-1 --from 2025-01-01 --to 2025-01-07
bb agent-spawn-gate report --project proj_example --events | node --experimental-strip-types hours.ts
```

`hours.ts`, failed starts by UTC hour. Node drops the type import; to type-check
the script, replace `SPAWN_GATE` with this plugin's directory.

```ts
import { readFileSync } from "node:fs";
import type { ActivityReport } from "SPAWN_GATE/metrics.ts";

const report = JSON.parse(readFileSync(0, "utf8")) as ActivityReport;
const hours: Record<string, number> = {};
for (const event of report.events ?? []) {
  if (event.operation !== "start") continue;
  const hour = event.timestamp.slice(11, 13);
  hours[hour] = (hours[hour] ?? 0) + 1;
}
console.log(JSON.stringify(hours));
```

Settings keys are `enabled`, `method` (`script`, `instruction` or `card`), `templateFile`, `script`, `remote`, `branch`, `machine`, `instruction`, `instructionFile`, `ttlMinutes`
(1–60, default 10), the rules source keys `sourceEnabled`, `sourceClonePath`, `sourceBranch`,
`sourceRootFile`, `sourceSkillsDir` and `sourceAllowSync`, role instruction keys `rolesEnabled` and `roleFiles.<role>` (empty string to remove), plus `modelTiers.<tier>` (`<providerId>/<modelId>` or a JSON array of targets, empty to remove). A new project defaults to disabled. Config defaults to the
current project if the flag is omitted. Report defaults to all projects and
seven inclusive UTC days ending at `--to` (today if omitted).
An empty `remote` uses the project's Git remote. An explicit `remote` must be
an HTTPS or SSH Git address, for example `git@git.example.test:owner/builders.git`.
The `script` path is relative to that repository. Set `branch` to a short Git
branch name such as `tools/builders`. An empty `branch` uses the remote default.
The start result reports `sourceBranch` and `sourceCommit`.
Use `bb plugin rpc inspect spawn-gate` for RPC shapes and descriptions.
