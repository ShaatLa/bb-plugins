# Pull requests and CI

Read this file when you link or observe a pull request, wait for its CI, record review, QA or merge evidence, move a card to Done, or pause an unfinished card.

## GitHub PR/CI observation (0.9.0)

Read or change one project setting with `bb work-board config get [KEY] --project PREFIX` and `config set KEY VALUE --project PREFIX` (keys `autoArchiveAfterDays`, `git.<field>`; lists take JSON or `a, b`); prefer it to rewriting the whole Git config. Global preferences are native: `bb plugin config work-board [set KEY VALUE]` (`startScreen`, `openThreadsIn`, `badgeWaitingOnOwner`). Configure each tracker project's repositories in plugin settings or `bb work-board git-config --project PREFIX --file CONFIG.json`. Show current configuration with `git-config --project PREFIX --json`. The JSON file replaces the whole configuration, uses defaults for omitted settings, and supports enabled (off initially), repositories (github.com owner/repo), pollMinutes 1–60 (5), lookbackDays 1–365 (30), titleDiscovery (true), requiredChecks (unique check names of the default branch, override for PRs into it only; default empty), postMergeWorkflows (up to 10 unique names or workflow ID strings), postMergeDays 1–90 (7), postMergeBranches (exact deployment base branches, empty or unknown base keeps the usual behavior; local to this tracker). The connector uses GH_TOKEN/GITHUB_TOKEN or existing gh auth on the BB server; credentials are never exported and accounts are never switched automatically. No remote PR mutation or local checkout changes occur.

Explicitly link a PR using `bb work-board pr link KEY --url https://github.com/owner/repo/pull/N --role delivers|design|related [--part k/m]`. Project repository configuration is required first. PR numbers are repository-scoped; never treat a bare #N as unique across repositories. `pr list KEY --json` returns durable links, current-head check/review/merge snapshots, workflow coverage, staleness and errors. `show KEY --json` includes prLinks. `pr unlink KEY --url URL` records an exclusion which survives rediscovery; explicitly relink to clear it. Title-key/environment matches are unconfirmed related suggestions, never automatic delivery evidence. Environment PRs are suggested only for attached tasks whose whole key (including historical aliases) appears in the PR title, head branch or body. PRs naming only other tasks, or no task key, are skipped; link these explicitly when needed. This does not alter manual links or persistent exclusions. Existing evidence --pr can suggest only when the configured repository is unambiguous. Do not infer completion from a PR citation, design link or the set of PRs discovered so far.

`bb work-board pr refresh KEY [--json]` re-reads the card’s existing eligible PR links, including closed and merged PRs, and reports each result. Repeated refreshes of one card wait at least 60 seconds. Use the Git/PR settings button or, as the configured manager, `work_board_sync_project` for a whole tracker. The button calls `syncGit`, which is reachable by RPC clients. Both paths share a ten-minute per-tracker cooldown, and the audit records the caller kind. Periodic background sync is opt-in; PR/CI fields remain read-only observations. One automatic transition exists: when a confirmed `delivers` PR is open or draft, a linked task in one of the project's `earlyStatuses` (default `todo`, `in_progress`) moves to the project's `reviewStatus` (default `in_review`); set `earlyStatuses` to `[]` or `reviewStatus` to null to turn it off. No other status mapping or merge-evidence posting happens. Green checks on a previous head are not current results; required-check availability can be unknown, and green CI does not prove merge readiness. Check details separate required/optional/unknown and failed/pending/skipped/neutral/cancelled. Head checks and provider merge state are separate from test-merge/merge-group policy evaluation. Errors preserve stale last-good state. Existing archived tasks/worker histories remain readable.

Configured post-merge workflows are tracked on the merge SHA/base branch for push and manual runs. A failed direct run can be superseded only by a newer successful run on a verified descendant commit. A cancelled run is pending, not a failed result. A later run of the same workflow/repository/base branch can cover it only after the GitHub compare API proves ancestry. Read coverage.superseded, originalRunId, runId, sha, state and url; the covering run still needs to finish. A diverged/behind commit is not coverage. Stable workflow IDs avoid ambiguous names. This observation does not replace project QA/evidence rules or authorize marking a card done.

Export v8 adds project.json.gitSync and per-record pullRequests, including exclusions and immutable task/PR identifiers; live CI caches and tokens stay local. Legacy imports preserve local links/config when absent. New conflicts need explicit --overwrite; imports make no GitHub request. Only activate v8 after downstream strict format checkers accept the exact schema and sample.

## Waiting for PR CI (0.30.0)

```
bb work-board pr wait --url https://github.com/OWNER/REPO/pull/N [--head <full 40-hex SHA>] [--timeout 45m] [--ignore-context NAME]... [--json]
```

Blocks until every **required** check of the PR head settles and exits with a verdict. It runs on the bb server with the server's `gh` login, so it works from the agent sandbox where `gh` cannot reach GitHub. It polls every 20 s (independent of the 5-minute background sync) and stops at `--timeout` (1–60 min, default 45 min).

- **Which head.** `--head` takes the full SHA (`git rev-parse HEAD`); a short one is refused. Without it the wait judges the PR head at the moment it starts. If the head moves while waiting, the result is superseded (exit 2); if the requested SHA never becomes the head within 2 minutes, exit 3.
- **What is green.** The required set is branch protection plus rulesets of the PR's base branch. Only for a PR into the repository's default branch does a non-empty Git setting `requiredChecks` replace them, the same way for card status and CI messages; a list narrower than the rules gives green while GitHub still blocks. The wait takes the list from trackers that have the repository with Git sync enabled and are linked to your bb project (all of them if none is linked); when their lists differ it reads GitHub's rules. Green means every required check passed (skipped/neutral count, as on GitHub) on that exact head **and** no workflow run for the head is still running. A single summary job such as `CI complete` passing alone is not enough when other checks are required.
- **Draft runs never count.** Actions checks that started before the PR's latest `ready_for_review` event belong to the draft run and are ignored, so a wait started right after `gh pr ready` judges the run `gh pr ready` started, not the finished draft run. Of several runs of one workflow on the head only the newest counts, so a draft-time run its successor cancelled does not make the verdict "cancelled". A PR that is still a draft after 2 minutes gives exit 3.
- **Checks outside CI (0.42.8).** A required check that a project gate posts only after CI is green (for example `example/ready-check`) is never judged when it is passed with `--ignore-context`. The green message names its current state (`missing`, `pending`, `passed`...); `--json` lists them in `ignored`.
- **Complete listing.** Checks come from the head's check runs and commit statuses (all pages), not from `gh run view --json jobs`, which can omit jobs.

| Exit | Verdict | Meaning |
|---|---|---|
| 0 | green | every required check passed on the judged head |
| 1 | red | a required check failed; names are printed (`failed` in `--json`) |
| 2 | cancelled | a required check or run was cancelled, or the head moved (superseded). Terminal for that head: report it, do not re-wait the same SHA |
| 3 | no-verdict | PR DIRTY or closed, still a draft, no run 2 min after the head was first seen/marked ready, the required set is unknown or empty, timeout, or GitHub failed 5 polls in a row |

`--json` prints `{url, repository, number, sha, shaFrom, verdict, exitCode, message, failed, ignored, waitedMs}` when the command returns.

**How to wait without blocking your turn badly.** Output arrives only when the command returns, and CI usually takes 9–12 minutes.
- **Claude:** run it with Bash `run_in_background` and a tool timeout of at least 3600000 ms; act on the completion notification instead of polling.
- **Codex, Antigravity:** no background command wakes the thread, so run it in the foreground within the turn.
- Read the command's own exit code, never a wrapper's (`cmd; echo` reports the `echo`). A plugin reload aborts waits in flight.

### Pausing unfinished work

When you end a turn with your card unfinished and waiting for something (a release, another session, a person, or a background run), pause it: `bb work-board pause EXA-1 --reason "waiting for a release" --for 2h`. The pause ends when a real message (from a person or another session) has started a turn on your thread; a message still waiting in the queue ends nothing (one held by a full active-card limit does put your card in line to resume); a Work Board reminder never does and is dropped while the card is paused. `bb work-board show EXA-1` says whether automatic pause covers this card; if it does, background commands, agents and workflows you start pause it for you. Otherwise, or when unsure, pause it yourself. Use `bb work-board resume EXA-1` to resume (at a full active-card limit it answers that the resume is pending and the card resumes by itself; do not repeat it) and `bb work-board pause log EXA-1` to inspect the history. When you wait for a PR to be merged or for another card, name the event instead of guessing a duration: add `--until-merged <PR URL>` or `--until-done <KEY>` (`--for` stays, as the longest wait). The card then holds no slot and comes back by itself when that happens.

While a card is paused its `activity.state` is `paused` (shown as Paused) instead of `attached` or `queued`; a running thread, a pending owner interaction and a failure still win, and a done or canceled card is never paused. A pause that waits on a predecessor or an owner question carries `targets` in the card metadata, the items it waits on now.

## Waiting for the build of a commit pushed without a PR

```
bb work-board commit watch KEY --sha <full 40-hex SHA> [--repo owner/repo]
bb work-board commit show KEY
bb work-board commit clear KEY
```

After a push to the default branch, register the commit (`git rev-parse HEAD`) and end your turn. Do not poll and do not write "waiting for the build" without registering: nothing else wakes you. Work Board sends the card's active lead one message per result, with the failed checks and the commit link; a rerun or a late run that changes the result gives a new message. The card shows the commit and its build too (`commit show`). It needs the project's Git/PR sync enabled; `--repo` is needed when the project tracks several repositories.

- **What is judged.** With the Git setting `requiredChecks`, those check runs and statuses of this SHA. Checks of the same name from separate runs are all judged; Actions runs of another branch or a tag are not. Without it, every push workflow run of the default branch for this SHA, latest attempt of each, and the message says so. Branch protection and rulesets are not read. A result needs two complete reads at least 2 minutes apart. Skipped and neutral pass; cancelled fails.
- **Deadlines.** A message at 30 minutes when no run exists, and at 2 hours when the build has not finished or its result could not be determined (unknown conclusion, API errors). The second kind is left out when the lead has already taken the no-start message; one still queued, or removed unread, does not count. Work Board keeps reading after them; a deadline passes even when GitHub could not be read in time.
- **One commit per card.** The same SHA and repository change nothing, also after the watch stopped (`commit clear` first to read it again); another one replaces the watch and its undelivered messages. Reading stops after 7 days, on `clear`, and when the card is closed, archived or moved; reopening or restoring the card does not restart it.
- **Recipient.** A message belongs to the card's lead at the moment it is made. If the lead changes before it is sent, it is canceled, and a queued or sent one is never taken back or addressed anew; the new lead reads the card. With no live lead it is written on the card once. A send that the recipient's queue and history do not show is sent again after 5 minutes (30 minutes when they cannot be read), so a rare duplicate is possible.
- **Pause.** The message reaches a paused card's lead and leaves the pause in place.
