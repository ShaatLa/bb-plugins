# Work Board builder

This Script-mode builder takes a task key and role. It assembles a brief from
the Work Board task and plan supplied by Spawn Gate. The server verifies the
manager and registered owner and passes the canonical scope and card snapshot
with its authority context. A server without that context cannot run this
version of the builder. The caller supplies no brief text.

Put the configuration on the BB server at
`$HOME/.bb/spawn-gate/work-board/<projectId>.json`. Keep it outside Git.
Replace the example identifiers and select provider/model pairs available in
your project. The first eligible pair is the initial choice; supported servers
select among candidates with confirmed readiness. For local
builder tests, set `BB_SPAWN_GATE_WORK_BOARD_CONFIG` to a private fixture path.

```json
{
  "environment": "managed-worktree",
  "owners": { "example": "thr_owner" },
  "roles": {
    "impl": [
      { "providerId": "codex", "model": "codex-model" },
      { "providerId": "claude-code", "model": "claude-model" }
    ],
    "docs": [
      { "providerId": "codex", "model": "docs-codex-model", "reasoningLevel": "medium" },
      { "providerId": "claude-code", "model": "docs-claude-model", "reasoningLevel": "medium" }
    ],
    "review": [
      { "providerId": "claude-code", "model": "claude-model" },
      { "providerId": "codex", "model": "codex-model" }
    ],
    "check": [{ "providerId": "codex", "model": "codex-model" }],
    "plan-review": [
      { "providerId": "claude-code", "model": "claude-model" },
      { "providerId": "codex", "model": "codex-model" }
    ]
  }
}
```

BB offers the native `spawn_gate_owner` tool in projects with the configured
builder and a readable owner file. Only the current Work Board manager can
execute it successfully. Work Board must be enabled, version 0.169.0 or later,
with a unique linked tracker and a live manager session in the BB project.
The current manager can set or replace an owner from its session with
`{"operation":"set","plugin":"example","ownerThreadId":"thr_owner"}`.
Remove the entry with `{"operation":"remove","plugin":"example"}`. The plugin
name is the directory basename, and the target thread must be unarchived in
the same project.

Each change appends the UTC time, project, actor, plugin and old and new
owners to `ownerAudit` in the config and appears in `bb plugin logs spawn-gate`.
The command leaves saved legacy fields and roles intact. The audit grows
with each change and has no retention limit. Finish any direct edits before
calling the tool, since a concurrent edit can be overwritten.
Authorization uses BB's native tool context from the trusted host daemon.
Direct filesystem access remains subject to the server's permissions.

Install the compatible Spawn Gate server before publishing a builder source
that requires its verified context. During that interval the previous
builder still checks its local `managerThreadId`, after the new server has
checked current Work Board authority. Keep the legacy field during rollout
and rollback. Hold launches that depend on a newly rotated manager until the
new builder source is available. If rolling back, restore the previous
builder source first and verify the legacy manager field is current before
downgrading the server.

Set `method` to `script` and `script` to
`plugins/spawn-gate/examples/work-board/build.py`. Leave `branch` blank when
using the remote default branch. Keep `enabled` false to try this workflow
without enforcing it on other launch paths.

```sh
bb agent-spawn-gate start --project proj_example --parent-thread thr_example --dry-run -- --card EXA-1 --role impl
```

Specify `--provider ID` after `--` to keep a launch on an eligible provider.
Use `--model ID` with it to require that provider's configured model for the
role. For example:

```sh
bb agent-spawn-gate start --dry-run -- --card EXA-1 --role impl --provider claude-code --model claude-sonnet-example
```

A pinned launch keeps its provider even if another has room. If the pin
reaches the pace threshold, add `--reason "why this provider is needed"` to
approve the override for that request. Keep credentials out of the reason.
It appears in the admitted brief and, for real starts, in `report --events`.

The task must be open and its Work Board project must be linked to the
launch project. The `impl`, `docs`, `check`, and `review` roles require all
predecessors to be Done. A `plan-review` brief lists any open predecessors. Add one line to the description such as
`Scope: plugins/example/`. Trailing whitespace on that line is allowed. For
a plugin owner mapped to exactly one directory, an omitted scope uses that
directory. Only the mapped owner or manager can launch for that scope. An open
epic returns `unsupported_card_type`; use a task key from the epic.

An active Work Board plan exemption stands in for an approved plan for
`impl`, `docs`, `review`, and `check`. A `plan-review` still requires a saved plan.

- `impl` implements the approved plan.
- `docs` edits documentation only, following the card instructions, and hands
  over one commit on fresh `origin/main` without a version bump. It checks the
  plan the way `impl` does and runs in its own worktree. Its models come only
  from the `docs` route in the local config, so a model that is configured only
  for `impl` is refused with `provider_not_allowed`. Configure the route with the
  models your rules allow for documentation work.
- `review` reviews code. The implementation agent must begin its comment with
  `Review range: <full BASE SHA>..<full HEAD SHA>`. Optional notes can follow
  after whitespace. The newest matching agent comment by creation time
  supplies the only range to review and identifies the author's provider.
- `check` runs the checks or captures in the approved plan.
- `plan-review` identifies the caller as the plan author.
  Save the draft, launch the reviewer, and submit the plan to its thread ID.

Every role must message its parent when done or blocked, even if the result
also appears in the final reply. For example,
`bb thread tell thr_parent 'Reviewed the change. No blocking findings.'`.

The default `environment`, `managed-worktree`, gives `impl`, `docs` and `review` a
fresh worktree. The BB project source on the execution machine must point at
the Git checkout for BB to provision it.

Set `"environment": "reuse-parent"` to run every role in the calling thread's
existing BB environment. Dry-run looks up that environment without creating one.
An `impl` child shares the owner's checkout, including its uncommitted changes.
Wait for the child to finish before editing that checkout.

Spawn Gate counts successful starts, dry-runs and builder refusals with
enforcement disabled. In this mode, project instructions must tell agents how
to use the card builder. Direct launches remain outside these metrics.

For review and plan-review, supported Spawn Gate servers place the author's
provider last among configured candidates. A different provider with confirmed
readiness wins; the author is selected only when no other provider has confirmed
readiness and the author does. Unknown quota is not confirmation. A pin to the
author requires `--reason`; the choice and reason appear in the selection log
and brief. Older servers continue to exclude the author.
