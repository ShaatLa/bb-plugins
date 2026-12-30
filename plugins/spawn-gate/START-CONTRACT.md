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

- When `sourceEnabled` is on, start and mint ask the rules source with `sync: true`
  and a 60-second deadline. A clean, behind clone is fast-forwarded only if
  `sourceAllowSync` is enabled. The `instructions`
  command calls the read-only RPC path. A start dry-run may update the shared
  clone when sync is enabled. It still creates no admission or child thread.
- With a fresh shared source, Spawn Gate fetches the reported commit from the
  local clone into its private checkout. The configured `script` resolves inside
  that pinned checkout. The separate Spawn Gate remote and branch apply to
  projects without an enabled shared source.
- On every start, fetch `branch` from the configured builder `remote` at depth 1. A blank `remote` uses the project's Git remote. A blank `branch` uses the selected remote's default branch. Run the repository-relative `script` in a clean plugin-owned checkout at that commit. Fetch, authentication and checkout failures abort. `sourceBranch` and `sourceCommit` identify the fetched builder branch and commit.
- The configured script is repository-relative, must stay within that checkout, and runs with cwd at the checkout root. .py scripts use python3; other scripts must be executable with an appropriate shebang.
- stdin: one JSON object {version:1,projectId,parentThreadId}. The plugin resolves the server-installed bb CLI, adds its directory to builder PATH, sets BB_CLI to its absolute path, and resolves/logs the actual python3 executable for .py builders. It also sets BB_PROJECT_ID and BB_THREAD_ID to these resolved IDs for builder bb read commands. No caller cwd is required.
- Servers supporting review author fallback set `BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK=1`. Only then may a Script builder emit `reviewAuthorFallback` in `providerPolicy`, naming the last eligible provider. Other confirmed-ready providers take priority and the author is placed last: it is selected only when no other eligible provider can be, including when it alone did not answer the readiness check in time. A pin to the author requires a nonempty reason and retains normal pin quota semantics. Selection events and briefs record the choice and reason. Without the capability, builders must retain the previous policy format.
- Servers set `BB_SPAWN_GATE_ORDERED_FALLBACK=1` as a legacy pin-capability signal for external builders. It does not configure automatic selection; `orderedFallback` is accepted but ignored.
- stdout: exactly one JSON object, UTF-8. The combined stdout/stderr limit is 1 MiB. All logs go to stderr. Exit nonzero, invalid JSON, unsupported version, unknown fields or invalid spawn values abort before mint/spawn.
- On nonzero exit, write a JSON object with `reasonCode` and optional `retryable` on the first stderr line, e.g. `{"reasonCode":"missing_brief_field"}`. Codes match `^[a-z][a-z0-9_]{0,39}$`. Use a fixed code per refusal reason and write human-readable details on following lines. For report compatibility, Spawn Gate checks the last nonempty line if the first has no valid code. The report counts valid codes as `builder:<reasonCode>` and uncoded failures as `builder_error`. The caller still receives the failure diagnostic.
- For the refusal journal, the first stderr line may use the same bounded JSON format, even when the builder exits zero. The journal stores only that structured diagnostic. It saves a card reference only when builder arguments contain a valid task key in `--card EXA-1` or `--card=EXA-1`. It discards raw stderr, arguments, stdout and briefs.
- No mint or bb thread spawn inside the builder.

The [Work Board builder example](examples/work-board/README.md) receives a
verified `workBoard` card snapshot and authority v1 binding at the canonical
script path. The binding contains `version`, `projectId`, `requestedCard`,
`cardKey`, `taskId`, `trackerId`, `role`, `parentThreadId`, `plugin`, `scope`,
and `parentAuthority` (lead or manager). Spawn Gate verifies the live parent,
linked tracker, card identity, explicit scope and permission before building,
and rechecks the binding before preview or admission.

`card_parent_role_unverified` is retryable when authority cannot be verified
or changes during preparation. `card_parent_role_forbidden` means the verified
parent is neither the current Lead nor the project manager. Missing or invalid
scope produces `builder:invalid_scope`.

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
- Specify each candidate's model or tier and effort so the gate can verify it.
- Automatic selection uses `limits.preferred.v1` for the verified host, with a
  three-second deadline. It follows the returned order, appends unlisted
  eligible providers, and falls back to the original order when advice is
  unavailable, invalid, timed out or expired. Advice is not a reservation.
- Provider and model checks have an eight-second deadline. No answer in time,
  or a model list with `modelLoadError.code: "timeout"`, is not a refusal: with
  no confirmed candidate, the first unanswered one is selected in the original
  order (review author last). Quota advice does not reorder them. Without a
  model ID, `spawn.model` is omitted. A local candidate still needs an
  identified, free Slots device and keeps its local priority.
- A verified free local Slots device has priority when review policy allows.
  Review authors are considered only after other confirmed-ready providers.
- Set `pinned: true` and a nonblank `reason` for an explicit provider pin.
  The tuple must remain eligible. The old `orderedFallback` field is ignored.
- Provider-wide quota advice does not check the chosen model or family window.
  Account Pooler chooses the account. The brief records the selection decision.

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
- --dry-run --summary (CLI only): {dryRun:true,sourceCommit:string,provider:string|null,model:string|null,reasoningLevel:string|null,explicitHostId:string|null,environment:string|null,workspace:string|null,builderRequiresHeavyLease:boolean|null,briefBytes:number}, taken from the same dry-run result. --summary without --dry-run is refused before any work.
Existing mint input/output remains unchanged: {projectId,parentThreadId,brief} -> {token,expiresAt,prompt}.
Enforcement is not changed by installation or start. Enable each project explicitly after its builder integration is ready.

## Ordered model tiers and root launches

A tier may contain one target string or an ordered JSON array of 1–32 distinct
`providerId/modelId` targets. Set an array with `bb agent-spawn-gate config set
modelTiers.top '["codex/model-example-a","claude-code/model-example-b"]' --project proj_registry`.
Every target is checked against the registry project's provider catalog. Read
it from another plugin with `config.get {"projectId":"proj_registry","key":"modelTiers"}`.
A map containing only arrays leaves direct model starts unrestricted. If at
least one scalar tier exists, the map remains an allowlist and includes all
scalar and array targets. Script and Card launches accept scalar tiers; ordered
tiers require `tiers.start.v1`.

Call `tiers.start.v1` with `{"projectId":"proj_destination","tierProjectId":"proj_registry","tier":"top","title":"Example task","brief":"Review this task.","reasoningLevel":"high","permissionMode":"auto"}`.
The destination supplies the root environment and policy; the registry supplies
only the ordered tier. For a separate worker project, use the originating
tracker's linked project as `tierProjectId`. Both projects must exist. The
RPC refuses destinations with enforcement enabled and when it cannot verify
placement. The rules source independently supplies root files and skills.
The destination allowlist applies when present. The first ready, available model wins (one whose model list timed out is tried after these); only fresh exact-host quota
exhaustion skips a ready model. Unknown quota does not reorder candidates.
No weaker model is substituted. A successful response is
`{"outcome":"success","threadId":"thr_example","hostId":"host_example","providerId":"codex","model":"model-example-a"}`.
A refusal reports `outcome`, `tier`, `reasonCode`, `message`, `retryable`, and
`skipped` entries with provider, model and reason. A single-model tier is also
accepted. Refusal codes are `unknown_project` (either project does not exist),
`governed_destination` (enforcement enabled), `unknown_tier` (the registry has
no such tier), `placement_unavailable` (the root host or workspace cannot be
verified), and `tier_unavailable` (no candidate can run).

## Model tiers

The per-project setting `modelTiers` maps a tier name to a target string or an
ordered array of targets in `<providerId>/<modelId>` form, split at the first `/`. The default `{}` turns the
rule off. Tier names match `^[a-z][a-z0-9-]{0,31}$`; a project has at most 32.

- Change one tier with `bb agent-spawn-gate config set modelTiers.<tier> <providerId>/<modelId>`
  or RPC `config.set {projectId, key:"modelTiers.<tier>", value}`. An empty
  value removes the tier. Read the map with `config get modelTiers`.
- A write is refused unless `providers.models` on the bb server lists the
  model. An empty list, a `modelLoadError` or a failed call also refuses it.
- A builder may emit a scalar `spawn.tier` instead of `spawn.model`, and `tier`
  instead of `model` in a `providerPolicy.eligible` entry. Spawn Gate sets the
  tier's `providerId` and `model` and removes `tier` before spawning. A tier
  with a model, or with a different `providerId`, is `invalid_builder_output`.
  Builder stdin and environment are unchanged; a builder that needs the map
  reads it with `bb agent-spawn-gate config get modelTiers`.

When at least one tier is a scalar, the only allowed pairs are the tiers' current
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

## Work Board session roles

Spawn Gate reads the linked Work Board project's `sessionRoles` catalog for
Card starts and Script starts with both explicit `--card` and `--role` before
the argument terminator. Split and equals forms work in Script mode. The
launch role must be an active key in that catalog, including in dry runs.
Launch policies still apply. An older Work Board that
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
runs. Set `method` to `card`, `templateFile` to a path in the rules source
clone (read at the verified commit, at most 20,000 characters) and
at least one `modelTiers` entry. The result is the same v1 build a Script
builder prints, and the rest of `start` is unchanged: tier resolution,
placement, selection, mint and spawn. `sourceBranch` and `sourceCommit` name the
rules source branch and commit.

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
brief. Without `--card` (a [start by the manager](#starts-by-the-manager-without-a-card)),
its text is added after `--task` and does not replace it.

The template starts with a `---` line, a strict JSON object and another `---`
line; the brief template follows. See [examples/card/brief.md](examples/card/brief.md).

| Front matter key | Meaning |
| --- | --- |
| `version` | `1` |
| `title` | Title template, with the brief placeholders. Whitespace collapses; at most 200 characters. `{task}` is shortened (see Short title task below). |
| `roleFile` | Optional clone-relative path with `{role}`. |
| `parentNotifications` | `auto`, `stuck` (default) or `off`. |
| `roles.<role>` | `worktree` (always a new managed worktree), `tiers` (only these `tier` or `tier:effort` values), `aboveTiers` (need `--reason`). `roles["*"]` gives defaults; a role's own entry replaces them field by field. See also the exact-role `grants` field below. |
| `providers.<providerId>` | `roles` that may start it and a forced `permissionMode`. |
| `roles.<role>.cardlessPlugins` | 1-16 plugin ids that may start the role without a card (see Starts without a card). Exact roles only: `roles["*"]` with it is `invalid_template`. |
| `roles.<role>.cardlessManager` | `true` lets the project's current manager start the role without a card (see [Starts by the manager without a card](#starts-by-the-manager-without-a-card)). Exact roles only: `roles["*"]` with it is `invalid_template`. |
| `taskRoles` | Up to 16 `{pattern, role}`: a case-insensitive JavaScript regular expression on `--task` and the brief file that requires the role. |
| `quotaLimits` | Ignored legacy compatibility input. |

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
live process clone: start reads it only when the rules source reports it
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
`providerPolicy: {eligible:[{providerId, tier}]}`.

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

Card-mode starts with the flag append the reference when the template's output
does not already contain it. Starts without the flag keep the existing brief.

| reasonCode | retryable | When |
| --- | --- | --- |
| `invalid_builder_config` | false | No rules source, no `templateFile` or no model tiers |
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
| `capacity_unavailable` | true | No verified free local-model device is available. |

## Role files in session instructions

When a project has both `enabled` and `rolesEnabled` set to `true`, Spawn Gate
injects the text of `roleFiles[role]` from `sourceClonePath` (verified locally on
`sourceBranch`, regular file inside the folder, no network read) into the
session's plugin instructions on the first turn, between the own root rules (if
`sourceEnabled` is true) and Spawn Gate's launch lines. The role is read from
the active-card ledger entry bound during `message.dispatch`.

The available character budget is `32,768` minus the own root rules text, the
gate lines measured with the `<parent-thread-id>` placeholder, the role header
line, and section separators. If the branch fails, the file is missing or not a
regular file inside the clone, or its text exceeds the remaining budget, the
file is not truncated and the session receives one line with the path and reason.
`preview` shows the exact role block when accepted and `rolesEnabled` is on, or a
note when the gate is off, the launch was refused before accepting the role, or
the file could not be added. `source.detail` returns `roles` alongside
`supplier` and `detail` for every supplier.

The bundled builder can launch any role its config lists under `roles`; a role
it does not list is refused as `builder:unknown_role`. A role without a built-in
opening line is told to do the work its role file describes. The page's
**Roles** list keeps that config, the Work Board catalog and the role files
together; see the README.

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

Set `"requireCardParentRole": true` in the verified Card template front matter to require the actual launch parent to be the current lead on the exact Work Board card, the configured manager of its tracker, or a live top-level session in the same project. This also applies to a configured Script template with an explicit card selector. Pass `--card` and `--role` once each for such a Script launch. A lead can have its own parent. Work Board Schedule and Start now use the same check. A real start refreshes authority before mint; a concurrent edit after that read remains possible.

`card_parent_role_forbidden` is a confirmed, nonretryable refusal. Ask the card's lead to start the child. `card_parent_role_unverified` is retryable. Neither mints an admission or starts the child. An unset flag in verified policy preserves existing behavior.

## Card-bound admissions

In an enrolled project, the public `mint` method refuses with `card_admission_required` in the forbidden diagnostic. Use a verified card start through the card's lead. Existing Work Board Schedule and Start now continue through the shared builder. The parent rule checks the launch parent. Requester authority is a separate policy.

A new agent child needs the one-use token and card proof persisted by the verified launch. Dispatch checks both against the launch ledger, project, parent and exact brief. A previously issued token without proof, or a token whose proof disagrees with the ledger, returns `card_admission_required`. Expiry, revocation and consumption remove the token and its proof together; existing sessions and the host top-level human exception remain available.

Enrollment is persisted after a verified policy read. An unreadable policy never clears enrollment. Enrolled or never-verified configured policy holds new admissions with `card_policy_unverified` on read failure. The diagnostic names the cause and the clone when known. A verified Off record preserves legacy dispatch through a source outage; building a new brief still needs its usual source reads. Before rollback, drain or invalidate outstanding admissions and account for the older version's lack of this check.

When the origin read fails during a launch, the same clean clone, branch and commit may use a successful live verification from the last ten minutes. This verification is held in memory and is not extended by an offline launch. A missing remote branch or a different remote tip is a definitive answer and cannot use the saved verification. Other `source.get` callers continue to receive the live result.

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
| No eligible cloud tuple is ready | provider_not_ready | true |
| No verified free local-model device | capacity_unavailable | true |
| Tier missing from the map; pair not a current tier model; no tier and no model (see Model tiers) | unknown_tier / model_not_current / tier_required | false |
| The launch role is absent from the active Work Board sessionRoles catalog | `session_role_not_in_catalog` | false |
| Spawn Gate could not verify the Work Board sessionRoles catalog | `session_roles_unavailable` | true |
| Script-mode Work Board selectors are ambiguous, the card is missing or it belongs to another tracker | `invalid_arguments`, `card_not_found`, `wrong_project` | false |
| Script-mode Work Board card lookup is unavailable | `board_unavailable` | true |
| Card-mode argument, template, card, role, environment, brief file or quota refusal (see Card mode) | listed in Card mode | `board_unavailable` and `plan_unavailable` true, others false |
| Explicit machine provider state is not ready, including an unavailable providerStates RPC fallback (an unpinned Script start with `providerPolicy` passes a check that gets no answer in eight seconds) | provider_not_ready | true |
| Heavy Slots RPC fails, fails schema validation or returns legacy localHostId only for a different host | slots_status_unavailable | true |
| Valid leaseHosts map has no heavy pool for selected host | heavy_slots_unsupported | false |
| SDK input validation before entry | untagged definite SDK refusal | false |
| Transient or opaque threads.get failure; other unclassified SDK/dependency, Git/bootstrap or process error; caller cancellation; SDK output failure; all failures after entering mint or sending spawn | untagged unknown | no automatic retry |

## Removed Work Board staffing

Spawn Gate no longer starts Work Board staffing launches. These are removed:
the methods `staffing.start.v1`, `staffing.emergency.start.v1`,
`staffing.outcome.v1`, `staffing.capabilities.v2`, `staffing.catalog.v2`,
`staffing.start.v2`, `staffing.emergency.start.v2` and `staffing.outcome.v2`;
the profile and strength methods (`profiles.list.v1`,
`profiles.settings.read`, `profiles.settings.write`, `strength.settings.read`,
`strength.settings.write`); the `profiles` command; the profile and strength
agent tools; and the staffing dispatch and host catalog manager settings. A
caller of a removed method gets the host's unknown method refusal. Spawn Gate
sends Work Board no `staffing.claim.get.v1`, `staffing.claim.get.v2` or
`staffing.capabilities.v2` call.

Ordinary and scheduled starts and `mint` are unchanged. A start uses its own
`ordinary:` or `schedule:` key and its own admission; it never adopts or
re-dispatches a `staffing:` or `staffing-v2:` record.

What earlier staffing launches wrote stays, with its handling unchanged:

- Receipts and admitted tuples stay on disk. Startup
  settles a receipt that a restart interrupted. No new receipt is written.
- The periodic recovery scan and `activeCards.reconcile.v1` still bind a
  confirmed child to its ledger row and recover its receipt to `started`. They
  use the untagged `activeCards.settle.v1` outcomes and `taskThreadsAttach`,
  and never start or retry a launch. An open historical round stays as it is:
  nothing here resumes it or closes it synthetically.
- Receipt recovery still tells the linked project's Work Board manager about a
  model family change using `projectManager.v1`. Manager-dependent launch checks
  use the same RPC and require Work Board 0.256.0 or later.
- Saved profiles, strength cells, audit rows and settings stay for rollback.
  The project `catalogManagerThreadId` stays readable and grants nothing.

Install order: install the Work Board release that stops calling the removed
methods before this Spawn Gate. An older Work Board sweep reads
`staffing.outcome.v1` and `staffing.outcome.v2` for attempts that are claimed,
in progress, unknown, held or started with an unconfirmed attachment, and
starts claimed attempts through `staffing.start.v1`. Against this Spawn Gate
those calls get `unknown_method`, and such attempts can stay open. Disabling
Staffing in Work Board alone does not meet this prerequisite. To roll back,
roll back Spawn Gate first, then Work Board.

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

### One-time operator close of named unknown attempts

`activeCards.operatorClose.v1` ends launch attempts whose outcome stayed `unknown` when the owner approved that exact
close by name. It is not a general path: it has no replay endpoint, timer or retry, and it does nothing until the
operator writes a local grant.

- **The approval.** `activeCards.operatorCloseGrant.v1`, callable only by the authenticated Work Board plugin on the
  manager's verified authority, installs the approval once: the owner `decisionId`, `decisionRevision` and `optionId`,
  the installing `operatorThreadId` and one to three pairs (`taskKey`, `attemptId`, `reservationId`, `childThreadId`,
  `workBoardProjectId`), at most one a Staffing v1 launch. Spawn Gate pins each pair's `taskId`, project, parent, role,
  launch kind and request digest from its own ledger row, which must still be `unknown` with no child, not from the
  caller. The approval can never be replaced, edited, listed or read back: the stored approval is looked up first: an identical install reads back as
  `present` with its pairs whatever the ledger phases are now, also after some or all of the closes, and writes nothing;
  any other install against it is refused (`grant_exists`) and changes nothing. Only a first install runs the ledger checks. Until it is installed every call is refused. The
  IDs of a real approval belong in that install, never in the source, tests or docs.
- **Caller and request.** Only the authenticated Work Board plugin can call it. The request carries `phase` (`verify`
  reads and writes nothing; `close` spends and finishes), the decision, `operatorThreadId` (attested by Work Board),
  the immutable binding (`taskId`, `taskKey`, `workBoardProjectId`, `bbProjectId`, `parentThreadId`, `role`), the pair
  and `facts`. A wrong caller, a decision, pair or binding the approval did not pin, or an invalid shape is refused. Every other
  failure is `{ status: "held", message, retryable }` whose message starts with a stable `reasonCode:`; `retryable: true`
  means a read, the settle or the local finish could not complete, `false` a definite contradiction. A hold comes in two
  kinds, and the message says which. A hold *before the settle is sent* (a refused check, a stale row, a Work Board version
  that is not approved, a failed read) spends and sends nothing and writes nothing that changes the outcome; the same
  request after the cause is gone makes one close. A hold *after the settle was sent* (`settle_pending`, `local_pending`,
  or a `wb_version_*` hold that says the settle was sent) happens with the approval already spent: the decision stays
  `authorized`, the row stays `unknown` and the card stays fenced, and Work Board may already have released the attempt.
  Repeating the same decision (same operator, binding and dispatch marker) continues that one close without spending
  again, and the local close finishes only on Work Board's exact `released` receipt; only a branded `close_refused:`
  answer, acted on with the approved Work Board present, lifts the guard. `closed` is the only answer that says the launch
  was released locally.
- **Dispatch marker and resumer.** `verify` and `closed` answers carry `dispatchAt`, the ledger's dispatch marker of that exact
  attempt, which Work Board orders the child's first sighting against; `close` must send the same value as `expectedDispatchAt`, which the decision pins, and a launch row
  without a marker, or a different value on any path, is a final hold (`dispatch_marker_missing`, `binding_changed`). The
  optional `resumedBy` names the current verified operator resuming an unfinished close; it is never part of the identity, never makes
  an initial claim (without a recorded decision it is a final hold, `resume_without_claim`) and never starts or restarts one (on a refused
  close it is a final hold, `resume_not_allowed`, before any read or write; a resumer's call never lifts the guard) and is appended to the audit only in
  the transaction that finishes the close on Work Board's exact released receipt, never on `verify`, an unfinished close or a
  receipt that does not match.
- **Checks, all read-only, before anything is written.** The launch row is exactly `unknown` with no child and the
  bound task, project, card, parent and role; its own token is not valid; no other admission on the card (by task id, or by card key within the
  same project, like the start fence) is `reserved`, `off`, `dispatching`, `unknown`, `child_confirmed` or `no_start`, none holds a valid token,
  and no `reserve_pending` row may still be awaiting its reserve call. A `reserve_pending` row counts as refused only
  when nothing was written to it (no reservation, token, dispatch, marker or child) and either the unresolved gate refused
  that start before any reserve call and nothing has passed the gate for it since (the gate records and clears this), or an
  earlier process bound it and this process has been open longer than a reserve call lasts. A row the gate let through in this
  activation (a start reused it) may have a reserve call pending whatever its age, so it stays fenced until its reserve
  completes (the row leaves `reserve_pending`) or the process restarts; age and empty columns alone prove nothing.
- **The child is gone.** A direct host read says `thread_not_found`; a listing of that exact thread ID, archived and not
  archived, hidden included and with no parent, project or offset that could hide it, returns nothing and is complete
  (shorter than its limit); a last direct read still says `thread_not_found`. Anything unreadable or incomplete is a
  retryable hold; a child found is a final hold.
- **Spend.** One transaction repeats the checks, compares the row with what was read and inserts the audit record
  (`active_card_operator_close_v1`: decision, revision, option, operator, the whole immutable binding including the
  tracker, child, facts, observed reads, times). That insert spends the approval. A call that loses a concurrent insert
  reads the winner back and is compared like any existing record. Any later call must repeat the same operator,
  decision, child and binding; another request is a final hold (`grant_spent`).
- **Approved Work Board release.** The tagged settle is only meaningful on a Work Board that routes it to its approved path, so the host's own
  plugin inventory (`plugins.list`) must report Work Board enabled with a strict semantic version that is a release at or above `0.185.0`. Any
  pre-release is rejected, whatever its number (`0.185.0-rc.1`, `0.186.0-rc.1`); a later stable release and valid release build metadata pass.
  A fresh close, and a refused close that is sent again, read it twice before its first durable write: once before the host reads and once
  after them, with only synchronous bookkeeping between the last read and the dispatch of the settle. A Work Board that fails the second read
  leaves the storage exactly as it was. An already authorized (ambiguous) close reads it once immediately before each send, and after that
  await it reads the exact launch again (phase, scope, request digest, dispatch marker) and the original Staffing tuple and receipt pins, with
  nothing awaited before the send is counted; a change in the meantime sends nothing and counts nothing. After the settle answers, the
  response-driven writes (the local release, the audit and the recovered Staffing receipt on an exact `released`; recording a branded
  `close_refused:` and lifting the guard) read the inventory once more first. If that read fails or Work Board is no longer approved, nothing
  is written from the answer: the authorized record, its send count and the fence stay, and the same call converges later. This is a
  retryable hold that carries the approved-version reason and says the settle was sent: for an exact `released` answer, that Work Board
  answered with the released receipt and the local close is not finished and needs a replay; for a branded `close_refused:` answer, that it
  is not acted on and no release is claimed. It never says that nothing was sent or spent. (A failure before the send keeps the plain "nothing is
  written or sent" wording.) `verify` reads it once. A finished close is answered
  from its record with no read, no write and no settle. Work Board missing, disabled, unparsable, older or a pre-release is a final hold
  `wb_version_unapproved`; a failed or aborted read is a retryable hold `wb_version_unreadable`. The local approval is a write-once mirror that
  survives a Work Board rollback, so this read, not the mirror, is what keeps a rolled-back Work Board from being sent the tag.
- **Recorded decisions and the refusal time.** A decision read back at the start of a call and the winner of a lost authorize race are checked by
  the same validator: the exact immutable request and binding, the resumer rule, and the dispatch marker the request names against the recorded
  one (and, for an unfinished decision, against the current launch row). A winner on another marker is refused with no write and no settle; an
  exact winner is served like any replay. The refusal time stored for a branded `close_refused:` answer is the moment that answer arrived, taken
  before the inventory read and persisted only if the read succeeds and the guarded refusal applies; a later clock never replaces it.
- **Residual window, by procedure.** The host child-absence check runs before the final Work Board inventory read, and nothing is awaited between
  that read and the send, so a child that becomes visible during that one inventory read is not seen by Spawn Gate. This is covered by
  procedure: the operator's quiet window keeps new launches and messages away from the named cards while the closes run, and Work Board checks the
  exact child's absence again at its own release check and holds the release if the child is visible. The outcome is then a spent, fenced,
  unreleased close that replays, never a false close.
- **Settle.** Spawn Gate calls the existing `activeCards.settle.v1` with `child_stopped` and the historical child, plus the one optional
  field `operatorClose: true`, set only on this close's own callback and legal only for `child_stopped`. The tag carries no authority: Work Board
  authorizes the call from the pinned pair, grant and claim and the authenticated caller. Every ordinary settle and reconcile call omits the
  field and is byte for byte unchanged. Spawn Gate refuses to send the tag with any other outcome. It then
  accepts only a `released` receipt with the same attempt, reservation, task, tracker, project and child. A launch that
  another legitimate path has settled meanwhile is refused as stale (`state_changed`): nothing is called or released and
  that path's result stands. Spawn Gate keeps no parked state that blocks an ordinary resolution after a failure that did not spend the approval.
  Once the approval is spent and until the close finishes, an ordinary bind of that launch to a child is refused, so Work
  Board and Spawn Gate cannot end up released and child-confirmed.
  The guard lifts only on proof that nothing was released and nothing is still pending: Work Board's branded refusal, a
  strictly shaped `held` receipt whose message starts with `close_refused: `. Work Board produces it only after every earlier
  callback of that attempt has finished and none released it, so it speaks for earlier ambiguous calls too, and only for the
  one call of the close that is in flight here (a second call meanwhile sends nothing). That moves the record to `refused`,
  the ordinary path (for example `activeCards.reconcile.v1`) may bind the exact ordinary child again, and the same close, if
  repeated, is a new close attempt, not a replay: `verify` and `close` read every check again (ledger, tokens, card rows, host, tuple and receipt), and only if the evidence is exactly what was read and the record is still refused does the guard come back, in one transaction, before it settles; any failure there sends nothing and writes nothing. An ambiguous (authorized) close is different: it continues as the same call, without new reads. A timeout, an abort, any thrown error (a
  refusal code included), a malformed or unexpected answer, an unbranded `held`, or a receipt for another child or scope
  proves nothing, since an earlier call may still commit: the record stays `authorized`, also across a restart, and only
  the same close (the idempotent settle again) resolves it. No later read of Work Board is treated as proof of "not committed".
- **Release.** In one transaction the row moves from `unknown` to `released` with the child id kept (never cleared) and
  the audit record is closed; the row's `child_at` stays exactly as stored, null included, because the close never invents a
  sighting time: its own time is recorded only as the audit record's `closed_at`. Until then the row stays `unknown` and the card stays fenced; a lost reply is continued
  by repeating the same call, which neither reads the host again nor spends again. A closed pair repeated writes
  nothing and calls nothing.
- **A failed re-check after `verify`.** If the `close` re-check fails, Spawn Gate has written nothing, settled nothing
  and released nothing: the approval is unspent, the row stays `unknown`, the card stays fenced, and the held message
  carries the exact reason. The same request after the cause is gone makes one close and one spend.
- **Final release re-reads the pin.** In the transaction that finishes a close, before any audit, release or Staffing write, the row's
  task, project, card key, parent, role, dispatch marker and request digest are read again and must equal what the audit and the
  approval pinned; a moved row cannot finalize locally even after an exact committed Work Board reply (the record stays
  authorized, the guard stays, the exact retry continues). A close and its closed replay answer the recorded marker.
- **Exact-ID host list.** Only an empty, well-formed answer proves a child absent. A list that holds the child contradicts absence;
  a list that holds an unrelated thread, or an entry without an id, contradicts the request itself: a retryable hold, nothing spent.
- **The start gate during an authorized close.** While a close is authorized (awaiting its settle, ambiguity included) the
  unresolved gate also refuses, before any reserve call, a start of the exact same project and card key whatever its task id, or of
  the same task. Other cards and other projects behave as before. After a definitive refusal or the completion it is lifted.
- **Evidence of a retry after a refusal.** When a new send moves a refused close back to authorized, the host observation, the Work Board
  facts and the Staffing audit of that send replace the record's current evidence in the same transaction, numbered by
  `evidence_seq`; the refused send's evidence is appended to the record's `history` and never overwritten. The refusal's observed time is stored as `refused_at` in the same write as the move to refused, and the history entry carries it as `refusedAt` plus the retry's own time as `archivedAt`; the retry time is never used as the refusal time. The claim identity
  (operator, decision, binding, authorization time) is unchanged, and the terminal record carries the `evidence_seq` of the send
  that succeeded.
- **`verify` stays read-only on shifting evidence.** A fresh or refused `verify` evaluates the row and the Staffing evidence
  before the host reads and again after them, answers positively only if both agree, and answers the validated dispatch
  marker; any shift is a final hold with nothing written.
- **Never.** No role attachment, no `no_start`, no start for a closed child (immediate or
  recovered), no change to another launch or to the settle format.
- **Staffing v1 launch only.** Before the approval is spent, before the settle and again when the row is released, the
  original admitted tuple and the settled receipt (with its binding digest) are read and compared with the digests pinned at authorization. The
  receipt must name this attempt and be `unknown`, or `started` for this child with the admitted fields of the
  tuple. A started receipt is kept byte for byte and audited with its actual attachment state (`keep_started_receipt`);
  only an `unknown` receipt is recovered (`recover_started_receipt`, pending). A missing, partial or unreadable tuple, a missing or foreign receipt, a receipt without its original binding digest (64 lowercase hex, never treated as empty), another status or child, or any
  change stops the close and keeps the fence. Otherwise the existing recovery sets `started` with attachment `pending`
  for the exact original tuple, and the result is checked to read exactly so. The receipt format cannot say who or why,
  so the audit record carries the operator, the decision, the pinned digests and separate labelled times. Work Board
  sends up to three, each `{ at, source }` with a short label of the record it was read from: `attachedAt` (the
  first sighting; the child's exact creation time is not recorded), `finalMessageAt` (the observed completed turn is
  kept) and `detachedMissingAt`. A time nobody recorded is `{ at: null, source: "not-recorded" }`, and so is a missing
  key; it is never a reason to stop, while the tuple and receipt checks still are. Spawn Gate adds its own: an explicit
  `threadCreatedAt` of `{ at: null, source: "not-recorded" }`, the dispatch marker time, labelled as not thread creation,
  `dispatchFailedAt` (the earliest `spawn_error` start event) and the earliest same-parent
  dispatch failure event it recorded for the same project and parent within five minutes after that marker, each with
  the number of such events or `not-recorded`. Those events carry no attempt ID, so they corroborate by project, parent
  and time only, and the second is not proof it was this child. No time is substituted for another or taken from now. The audit holds only these times, a limits note and digests, no raw record content.

## Starts without a card

In a Card-mode project with enforcement on, a plugin named in a role's
`cardlessPlugins` can start that role with no card and no parent. The two RPCs
accept plugin callers only; there is no command for them. Every other start is
checked as before. An installed version that predates this key refuses the
whole template as `invalid_template`, so add it only after the upgrade.

`roles.list.v1`, input `{projectId}`, returns
`{outcome:"success", roles:[{role}]}`: the roles the calling plugin may start
(never `manager`, possibly none). A refusal is
`{outcome:"refused", reasonCode, message, retryable}`. It records nothing.

`roles.start.v1`, input
`{projectId, role, tier, title, brief, reasoningLevel?, permissionMode?}`,
answers as `tiers.start.v1` does:
`{outcome:"success", threadId, hostId, providerId, model}` or
`{outcome:"refused", tier, reasonCode, message, retryable, skipped}`. `tier` is
one of the project's own model tiers, scalar or ordered, and candidates are
chosen as for `tiers.start.v1`. The template's `tiers` and `aboveTiers` apply
(the input has no reason, so an above-default tier is refused), and so do
`providers.<id>.roles` and `permissionMode`, which also supplies the default
mode.

A `worktree` role gets a managed worktree on the default branch; otherwise the
session works in the project's checkout on the host `tiers.start.v1` would use
(a personal workspace for the personal project). The admission is a one-use
token bound to the project and the exact brief, with no parent. The session
receives the project's root rules and its role file from the first turn, also
after compaction; a start that could not deliver either is refused. Each start
and refusal of a known project is counted in `report` as a `start` without
parent or card, and the launch shows in `activity`.

| Reason code | Retryable | Refused because |
| --- | --- | --- |
| `plugin_caller_required` | false | The caller is a session or a command |
| `unknown_project` | false | The project does not exist |
| `wrong_mode` | false | Enforcement is off or the method is not Card |
| `manager_role` | false | `role` is `manager` (start only) |
| `invalid_builder_config`, `invalid_template`, `card_policy_unverified` | `card_policy_unverified` only | The template cannot be read at the verified rules-source commit, or there are no model tiers |
| `role_not_cardless` | false | The role has no `cardlessPlugins` |
| `caller_not_allowed` | false | The calling plugin is not listed |
| `unknown_tier`, `tier_not_allowed`, `reason_required` | false | The project has no such tier, or the role may not use it |
| `placement_unavailable` | true | The project's root execution host cannot be determined (start only) |
| `project_rules_unavailable` | false | The root rules file would not be injected |
| `role_file_unavailable` | false | No `roleFiles.<role>`, role files are off, or the file cannot be injected |
| `tier_unavailable` | see `tiers.start.v1` | No candidate in the tier is available |

## Selection events

`report --events` includes selection decisions and evidence times. Hold reason
codes that earlier staffing launches and quota checks wrote still decode. A held
start spends no token.

## Recipient context sent to Work Board

Work Board can let the recipient of an open queue delivery start a child. For
that, Spawn Gate adds two optional fields to its Work Board requests:

- `parentThreadId` in `activeCards.inspect.v1` (dry run);
- `allowRecipientDelivery: true` in `activeCards.reserve.v1` (live start), next
  to the `parentThreadId` that the request already carries.

Both are sent only for a card start through `bb agent-spawn-gate start` whose
CLI thread context equals the requested parent, when the host reports that
parent in the requested project, not archived, not deleted and not stopping.
The host is read right before each of the two requests, and a failed read omits
the field. The CLI context is supplied by the caller and is not an
authenticated process identity. Every other start sends the previous requests:
missing or different context, the `start` and `start.v2` RPCs, and launches
with `workBoardLaunchId`. Neither field is part of the public start input, the
launch binding or the request digest.

Install a Work Board version that accepts these fields first. An older one
rejects the request, and the start is refused as
`project_active_card_admission_unavailable` without a retry that drops them.
That includes `unknown_method`: a request with recipient fields never uses the
legacy limit fallback.

### Starts by the manager without a card

In Card mode, the linked tracker's current manager can start two kinds of session without `--card`:

- a successor: `bb agent-spawn-gate start --project proj_example -- --role manager --tier standard --effort medium --task "Manage the project"`;
- a role whose template entry sets `cardlessManager`, such as a session that researches a question: `"roles": {"scout": {"cardlessManager": true}}` and `bb agent-spawn-gate start --project proj_example -- --role scout --tier standard --effort medium --task "Find out why the export is slow"`.

Any other role without `--card` is refused as `invalid_arguments`. An installed version older than 0.63.0 refuses a whole template that has `cardlessManager` as `invalid_template`, so add the key only after the upgrade.

The CLI-supplied thread context and the parent must both identify the manager; the context is caller-supplied, not authenticated process identity. RPC starts without that context are refused. Another session, or any session while no manager is set, gets `card_parent_role_forbidden`; missing context or an unreadable manager gets `card_parent_role_unverified`. `--dry-run` before `--` performs the same authority checks without minting or spawning. Work Board launch IDs and `--plan-part` are unavailable on this path. No card is read, attached or reserved, so the session takes no place among the active cards.

The template's front matter supplies role and provider policy and spawn settings: `tiers`, `aboveTiers` (with `--reason`), `providers`, `taskRoles` and `worktree` apply as for a card. Its title, body, role grants and required card sections apply to card-backed starts only. The brief is the `--task` text, then the `--brief-file` text, the role file path and the non-card arguments. `--brief-file` is read the same way as for a card.

A successor gets the fixed title `Project manager` and the template's `parentNotifications`. Assign it as manager in Work Board separately. A `cardlessManager` role gets the title `<role>: <first line of --task>`, always reports its final answer to the manager (`parentNotifications: auto`), and receives the configured `roleFiles.<role>` text in its instructions as a card session does, also after compaction. Supplying a card follows the ordinary card path.
