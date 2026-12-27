# Machine Slots

Advisory resource pools for heavy jobs on the BB server machine. Requires BB
0.49.0+ and SDK 0.6.132+. Slots coordinates agents; it never kills processes or reads environment values or command lines. Its optional load watch reads only own-user process IDs, start times, CPU time and working directories (cwd), never environment or command lines. It samples every 30 seconds and is a checkout-level heuristic: local host only, short-lived processes can be missed, and containers are not covered. Measured cost is ~0.03% of one core in-process and ~0.6% including `ps`/`lsof` children on a busy 18-core machine; see `bb slots status --json` diagnostics.
Manager commands (`prioritize`, `revoke`, `grant`, `capacity`) are not access-checked in v1, but only the manager or owner runs them; other agents must ask the manager. Threads on other hosts are refused.

## Sidebar (0.4.0)

Version 0.5.7 makes the `local-model` pool check only free memory (CPU load and the streak no longer delay it) and keeps a finished `local-model` lease with its thread for 90 s, so back-to-back turns re-acquire it without a gate wait.

Version 0.5.6 refuses estimates above `maxEstimateMinutes` (default 720, 12 h) with a refusal that names the unit fix, and caps how far a stored estimate extends a lease.

Version 0.5.5 merges queued notifications into the last queued row, so a thread holds one queued plugin notice.

Version 0.5.4 tightens agent rules: each agent tool has its own description; refusals name the fix; `release` without an ID is refused when the thread has several leases or requests (pass the ID or `--all`); inside a thread, `--thread` must be the caller's own; manager commands are documented as manager-only.

Version 0.5.3 starts every message Slots sends into a thread with a `[bb message from plugin:slots]` header line, so the agent does not read it as the owner's, and drops the "Machine Slots" name from the message title.

Version 0.5.2 makes configuration granular: `bb slots config get <key>` and the `slots_config` tool with a key read one setting, and `set`/`unset` return only the changed key as `{key, value, default, max?, set}`. `show` without a key and `settingsWrite` still return the whole view.

Version 0.5.1 sends no "Slot granted" message when the grant goes to a waiting `acquire` (slots-run, plugin RPC), and no "Slot released" message to the thread whose own last `done` freed the lease; plain requests still get grant messages.
Version 0.5.0 cuts steady-state work: state.json is written and `slots.changed` published only when state changes; queued `acquire` polls read-only status and renews its use every max(30 s, TTL/3); the sidebar coalesces events, polls every 30 s only as a fallback, and Settings saves numbers on blur or Enter; status returns the newest 15 events; SDK calls have a 10 s deadline.
Version 0.4.8 counts gate readings up to 10% early, so sampler jitter no longer doubles the wait after a grant.
Version 0.4.7 fixes the sidebar status failing while a plain request’s lease is held.
Version 0.4.6 releases a granted lease when `release` gets its request ID.
Version 0.4.5 steers only urgent notices (expiry warning, revoke, expiry, release by someone else, load without a slot) into a running turn; grants, transfers and manager notices wait for the turn to end. A thread no longer gets a message about its own release.
Version 0.4.4 shows the notification state as a monospace chip, such as `Slot released`, and omits end reasons that repeat it.

Version 0.4.2 counts each thread’s storage directory as its work area.
Idle heavy-lease notices require family load plus unknown load below 0.15 core.

Version 0.4.1 adds family coverage and browser activity to the optional load watch; 0.4.0 added the optional load watch, idle heavy-lease notices and observer filters for both events. Configure policy, cores threshold, window and idle notice in Settings.

Version 0.3.1 removes legacy settings migration; missing `config.json` means all defaults.

Version 0.3.0 adds a grouped settings editor with bounded numeric controls,
machine-default resets, live readings and an observer thread picker with event switches.

Version 0.2.5 keeps dashboard values compact, leaving default and maximum
explanations in the settings labels. Clamp warnings remain visible.

Version 0.2.4 derives load and heavy-capacity defaults and limits from the machine
and warns when saved limits need clamping.

Version 0.2.3 makes the skill and examples project-neutral and documents machine tuning.

Version 0.2.2 uses BB’s built-in `ArrowReloadHorizontal` refresh icon (fallback
`RotateCcw`), retaining the busy indicator and reduced-motion support.

Version 0.2.1 corrects singular/plural slot and check counts, labels zero-capacity
pools as unconfigured, and adds refresh busy feedback.

The read-only sidebar follows CI Dashboard's cards and disclosures: machine readiness,
threshold meters, pool usage, lease progress and expiry warnings, queue wait reasons,
and collapsed human-readable recent activity. Thread titles open their BB threads;
raw host IDs stay out of the page. Status refreshes on `slots.changed`, with a
10-second visible-page poll as fallback, a manual refresh button and last-good data
on errors. `StatusView.localHostName` is an optional display name resolved through
`bb.sdk.hosts.get`; unavailable names fall back to “This machine”. Request activity
shows estimates while the matching request or lease remains in the snapshot.

The page speaks to people, not to Slots: since 0.16.4 it uses no internal terms.
- The Heavy work card shows each machine's share of the last 24 hours' heavy runs. The breakdown by reason is in `bb slots placement`.
- Recent activity shows up to 15 lines picked from the status's retained events (at most 50). Each heavy run gets one line: its thread, its machine and, when it stayed on this machine, why in everyday words. Warnings that need attention get one line each. Bookkeeping events stay in `bb slots log`.
- A heavy job on this machine says why it runs here: one line, or one line per run when its runs had different reasons.

Version 0.2.0 also adds a configurable observer event filter and
`bb slots observer` for manager session handover.

## Commands

Plain output summarizes gate readings, requests, pools and audit events in short
lines. Commands other than `wrapper` support `--json`. Caller identity defaults to the CLI context's
BB_THREAD_ID. Holder commands accept `--thread <id>` only for callers outside a thread; inside a thread any other ID is refused, so an agent cannot act on another thread's slots.

```sh
sh -c "$(bb slots wrapper)" slots-run --est 20m --job "..." -- <command> [args...]
bb slots acquire --direct --pool heavy --job "full test suite" --est 35m
sh -c "$(bb slots wrapper)" slots-run --pool service --job "preview server" --est 12h -- <server command>
bb slots heartbeat --use <use-id>
bb slots done <use-id>
bb slots request --pool heavy --job "full test suite" --est 35m --wait --timeout 30m
bb slots request --pool local-model --device M1 --job "summarize logs" --est 5m --wait
bb slots gate
bb slots local-model-readiness --host <server-host-id> --device <device|local> [--json]
bb slots heartbeat
bb slots config [show | set <key> <value> | unset <key>] [--json]
bb slots observer [--self | --thread <id> | --clear] [--events warn,expire,revoke,gate-hold,unleased-load,idle-lease,clock-resync,placement-digest] [--json]
bb slots observer route <event> <thread|none> [--json]
bb slots release [lease-or-request] [--all]
bb slots status
bb slots status --mine [--json]                            # only your thread's requests, leases and uses, see "Your own wait"
bb slots transfer --to <child-thread> [--lease <id>]
bb slots port
bb slots prioritize <request> --priority high
bb slots revoke <lease> --reason "job canceled"
bb slots grant <request>
bb slots capacity --pool heavy 4
bb slots log --since 2h --limit 100 --json
bb slots placement --since 2026-12-01T09:00:00Z --until 2026-12-01T21:00:00Z [--project proj_example] [--json]
bb slots placement --summary --since 168h [--project proj_example] [--json]
bb slots explain use-123 [--json]
bb slots cpu [--host host_example] [--since 1h] [--until <iso>] [--summary] [--json]   # per-minute whole-machine CPU, see "CPU series of each machine"
bb slots mirror recover --host host_example (--key <key> | --worktree [<path>]) [--dry-run] [--json]   # save files left only in a work mirror, see "Recovering an unreturned mirror"
bb slots mirror recover --host host_example --dry-run   # list the old unreturned markers on that machine and which block runs
bb slots clock release --host <host-id> --reason "VM checked by hand"
```

**Your own wait.** `bb slots status --mine` (or the `slots_status` tool with `{mine: true}`) answers "am I queued or
granted, where, and what holds me" from one snapshot without the full status:

```
Yours at 2026-12-01T12:00:00.000Z
queued req-7 · heavy · this Mac · 2 of 5 · 4/4 held · waited 3m · reason unknown
leased lease-3 (req-4) · heavy · Build box · owner and holder · expires 2026-12-01T12:30:00.000Z
```

It lists the calling thread's requests, leases and uses on every machine: the request, lease and own use IDs, whether the
thread owns the lease and holds it now (they differ after a transfer), a use's mirror wait, and for a queued request its
place in that pool's queue, the slots held and open (extra away slots included) and the stored reason. The position does
not promise the grant order, and the reason covers only the queue's machine, also for a run that may go to another one;
`reason unknown` (`blocked: null` in JSON) means nothing stored explains the wait, not that the run can start. An empty
answer means only that there were no records at that time. At most 10 items are listed (`shown 10 of N`; `total` and
`more` in JSON). It needs a BB thread context, shows no other thread (another `--thread` or `threadId` is refused) and no
job text, and changes nothing. Right after a Slots start it waits up to 10 s, then answers `Slots is still starting`.

Request returns immediately unless `--wait` is present. Waiting polls every 3s,
keeps the queued request on timeout (exit 75); disconnect withdraws it. Rerun the same command to keep its position. `acquire` timeouts likewise keep the queue position for one use TTL; rerun the same command. Default timeout
is 30m; maximum 60m (BB's CLI headers timeout is 65m). Tools return immediately;
grant messages wake idle threads. Tool names are `slots_request`, `slots_release`,
`slots_heartbeat`, `slots_gate`, `slots_status`, `slots_transfer`, `slots_port`,
`slots_config`, `slots_observer`, `slots_prioritize`, `slots_revoke`, `slots_grant`, `slots_setCapacity`, `slots_log`.
The native tools are enabled alongside the bundled `slots` skill.

`gate` samples freshly and exits 1 when the reading fails; it prints readings
and thresholds. While a machine's latest reading is over its load limit or under
its free-memory minimum, `bb slots status` shows `New heavy runs closed:` with the
value and the limit under its heavy pool. While the owner is away and the away
load limit differs, each failing load check has its own line instead (`Normal load
check fails:`, `Away load check fails:`). A holder can launch additional wrapper commands without another gate check; the lease was gated when granted. Two consecutive passing samples
spaced 15s apart are required for automatic grants; every grant resets the
streak. Manual grant bypasses queue order and streak, but checks a fresh sample
and capacity. There is no force option. The `local-model` pool runs on the GPU,
so it checks only free memory in the latest reading (no CPU load, no streak) and
is granted at request time when that passes. When the last use of a
`local-model` lease is done, the lease stays with its thread for 90 s; an
`acquire` from that thread takes it back without a gate check, otherwise it is
released quietly as `unclaimed`. Heavy leases free at the last `done`. Short
heavy runs skip the streak (see Short runs go first below).

**Other machines.** The `remoteHosts` setting lists other bb machines by host id
with their heavy capacity: `bb slots config set remoteHosts host_example=4`
(comma-separated; `bb slots capacity --host <id-or-name> --pool heavy N` edits
one entry). Use host ids, not display names, which can change. A thread whose
environment runs on a listed machine may use Slots, and its heavy leases take
that machine's capacity, granted at once: Slots samples only the server Mac, so
capacity is the only limit elsewhere. Threads on unlisted machines are refused.
`local-model` always uses the server host, where its devices are registered.
`status` reports `leaseHosts` (`{hostId: {pools, name, tools}}`, capacity 0 included),
the read-only check of which machines take leases.

**Placement.** `slots-run` uses the project's `placement` setting (`auto` by
default), preferring this machine, then connected configured machines with room.
Set it with `bb slots config set placement local --project proj_example`.
Set the native `preferHost` setting to a configured host ID to try it first for portable heavy runs.
For a heavy run, pass `--local --local-reason <reason>` with one of these values:

- `canvas-replay` for an unchanged replay that requires a local lease.
- `same-machine-timing` for timings that must be measured on the same machine.
- `owner-preview` for a product-preview preflight served on this Mac via localhost.

With a missing or unknown reason, the run uses the project's placement policy. Slots
writes a diagnostic to stderr and records `local-override-ignored` in `bb slots log`.
Use `--anywhere` (or its alias `--spill`) to allow other machines regardless of the
project policy, and `--needs go,docker` to require installed tools. An executable
path or argument that points outside the worktree keeps the run local, even
when a local override reason is rejected.

The acquire CLI accepts `--local-reason` as well. The acquire RPC and agent tool
accept `place: "local"` with `localReason` and return an optional `warning` when they
ignore the override. Pass an empty string as `localReason` to omit the reason for
an override request. Raw acquire with no policy or with `place: "local"` and no
override fields still reserves a slot on the caller's machine. Refresh saved copies of `slots-run` with
`bb slots wrapper`. Legacy requests using `why: "flag"` without `localReason`
receive an update diagnostic before acquiring a slot.

A heavy run is granted only on a machine whose `machineTools` list has every `--needs`
tool. When no machine its placement allows lists them (the named target; this machine
for a run kept here; any configured one for an auto run), it is refused at once
(`invalid-input`, naming the tool, the machine and the setting). A machine that lists
them and is only offline is waited for. If the list changes while the request is
queued, `bb slots status` and the Slots page name the missing tool. Both also
say which machine's heavy jobs a queued local-model request waits for, with the
running count and the limit.

For tests that compare host time with a database in Docker, add
`--check-docker-clock` to allow remote execution only when the whole measured Docker
clock range fits within ±20 ms. A database in the VM compares its `now()` with host
timestamps in both directions, so a VM ahead fails like a VM behind. Skew within the
limit is not zero; keep the limit as small as the probe window allows. The reason
names the direction (`VM ahead of the host` or `VM behind the host`, beyond the limit
or across it). Every check, in range or not, is a `clock-resync` audit event with the
measured range and the run's `useId`. Change the limit in Slots settings or with
`bb slots config set dockerClockSkewLimitMs <milliseconds>`. The check uses the
selected host's local Docker context. The host operator needs to run
`docker pull debian:bookworm-slim` once in that context and provide Perl with
`Time::HiRes`. The probe uses the cached image and reads the clocks before
copying the worktree. If the range exceeds or crosses the limit, or the probe
is unavailable, Slots releases the remote use and runs under a local lease.
It prints the reason and `slots-run: placement=local` even without `--git`.
An accepted local override skips the probe.

**Docker clock resync.** With `dockerClockResync` on (the default; `bb slots config
set dockerClockResync off` turns it off), a measured range out of the limit on a
Colima engine is fixed once before falling back. The whole check runs under the
machine's clock hold: `bb slots clock begin` takes it (one check per machine at a
time), and while it stands no new heavy lease is granted there and no run joins a
lease there. The wrapper reads the VM identity (`colima ssh --profile <p> -- cat
/etc/machine-id`, the profile taken from the Docker context endpoint
`unix://${COLIMA_HOME:-$HOME/.colima}/<p>/docker.sock`), asks `bb slots clock step`,
which allows the step only while every other run on that machine still waits for
its own check, and then runs as root in the VM (`colima ssh -- sudo -n sh -c ...`)
a script that takes `flock` on `/var/lib/bb-slots/clock.lock`, leaves if the
token's `closed.<token>` marker exists, and steps `CLOCK_REALTIME` by the middle of
the measured range with `date -u -s`. It then probes again and runs remotely only
when the new range fits. Only the VM clock and empty files in `/var/lib/bb-slots`
change; the host clock, images, containers and services do not. An engine that is
not Colima, a missing `colima`, a refused step, a failed `sudo -n` or a range that
stays out keeps today's local fallback (`docker-clock`).

If the step's end is unknown (timeout, lost link), the wrapper closes the token:
under the same `flock` it writes and syncs the marker and prints `closed <token>`,
so no late step of that token can land. Markers are never removed. Without a
confirmed close the hold stays `unconfirmed` (also when the run ends during its
step, and across restarts): the machine then takes only `--check-docker-clock`
runs, and the first one closes the old token in the stored VM (profile and
machine id) and confirms it. When that VM is gone, the manager checks by hand and
runs `bb slots clock release`. Every result (`synced`, `still-skewed`, `failed`,
`skipped`, `unconfirmed`, `confirmed`, `released`) is a `clock-resync` audit event
with the skew before and after. The observer event of the same name (on by
default) reports `still-skewed`, `failed`, `unconfirmed` and `released`; the other
results go into the daily digest.

**Placement record.** Every heavy run gets one `place` audit event: each use
(`slots-run`, `bb slots acquire`, `slots_acquire`) when it is granted or joins a
lease, and each lease granted through `request` without a use. It carries
`placement` (`local` or `remote`, relative to the thread's machine), `placeReason`,
the `preferHost` in force, `useId` or the lease, and `avoidable: true` when the
run has no accepted local override, its placement reason could change and the
preferred host had room (connected, tools, open check,
a free slot, no queued local model). Reasons:

| Reason | Meaning |
|---|---|
| `preferred` | ran on the preferred host |
| `direct` | plain `request` or `acquire` without slots-run |
| `flag` | `slots-run --local` |
| `not-git` | not in a git worktree |
| `outside-path` | an argument names an absolute path outside the worktree |
| `setup-failed` | remote setup failed; local retry |
| `docker-clock` | `--check-docker-clock` fallback |
| `held-lease` | joined a lease the thread already held (avoidable only for a plain lease) |
| `needs` | the preferred host lacks a `--needs` tool |
| `project` | the project's `placement` is `local` |
| `prefer-busy` | the preferred host had no room |
| `prefer-offline` | the preferred host is disconnected |
| `no-prefer` | no (known) preferred host |

The wrapper passes its own reasons to `acquire` as `--why`; a local retry also
passes `--retry-of <use>`, and that remote use is left out of every count. Leases
show `placement`, `placeReason` and `preferHost`; uses keep their own reason.
`status` adds `placementDay` for the last 24 hours (`total`, `hosts`, `reasons`,
`byHost`, `avoidable`, `avoidableByHost`), and `bb slots placement` counts any
window from the audit files. To compute this Mac's share of avoidable heavy
runs, use `bb slots placement --summary` (below).

**Summary per machine.** `bb slots placement --summary --since 168h` (RPC
`placement` with `summary: true`) answers in one call where the heavy work of a
window ran and how much of it could have left this Mac. It takes the same
`--since`, `--until` and `--project` as the full report and uses the same counts
and slot time, without the session and path lists:

```json
{"since":0,"until":1,"localHostId":"host_local","total":10,
 "hosts":{"host_local":{"runs":4,"slotMs":240000,"avoidableSlotMs":60000},
          "host_other":{"runs":6,"slotMs":360000,"avoidableSlotMs":0}},
 "local":{"avoidable":1,"runs":4,"share":0.25},
 "measuredIntervals":10,"unmeasuredStarts":0}
```

`runs` counts runs; `slotMs` is measured slot time, and `measuredIntervals` and
`unmeasuredStarts` say how much of the window was measured. `local.share` is
`avoidableByHost[localHostId] / hosts[localHostId]` of the full report: `0.25`
is 1 of 4 local runs. It is `null` with `local.why` `no-local-runs` when this Mac
ran nothing in the window, or `not-measured` when the report has no avoidable
counts. With `--project` the answer adds `project` and `unknownProject` (`runs`,
`slotMs`, `unmeasuredStarts` with no recorded project), which are not in the
project's numbers. The text output shows minutes; `--json` keeps milliseconds.

**One project.** `bb slots placement --project proj_example` (RPC `placement` with
`projectId`) takes an exact BB project ID, never a name or a board key; an ID BB does
not know is an error, and a known project with no runs reports zeros. Every count, cut
and slot-minute figure then covers only that project, in the same window, and the
formula is the same: `avoidableByHost[localHostId] / hosts[localHostId]` of that report.
The server records the project of a run's thread when it accepts the request or use,
and the run keeps it through the queue, a restart, a shared lease and a transfer; each
use of a shared lease has its own, and a local retry has its own. It is never worked
out later from the thread's current project. Runs recorded without a project (before
this field existed, or from a thread with none) stay unknown. The filtered report adds
`project: { id, unknown: { runs, slotMs, unmeasuredStarts } }`: the runs, measured
slot-ms and unmeasured starts with no recorded project in the same window, which are
**not** in the project's own numbers. A lease's time is split among all uses active on
it first, and only then are the project's shares counted, so the project figures plus
`unknown` plus the other projects add up to the unfiltered total, without double
counting. Runs a retry replaced are found in the whole log before the filter and are
in no count. For a full project denominator use a window that starts after the release
and after every earlier request or run has finished, and check that `unknown.runs` is 0
in that report: a caller whose thread has no project can still produce unknown runs after
the release. Known starts without a measured end still limit the time figures.
An ID that BB no longer lists (`projects.list`) is rejected even when retained events
carry it; read such a project's history before it is removed.
`projectId` is also part of each `place` event in `bb slots log --json` when it was
recorded; the text log does not show it.
The
`avoidableByThread` rows break those same run counts down by physical host,
thread ID and placement reason. An absent thread ID is reported as null.
`outsidePaths` groups `outside-path` runs by host, thread, trigger and path
class. The optional `diagnostics` object shows category counts across hosts,
Git-root lookup failures by working-directory class, local reason status,
passive placement observations and wrapper outcomes. Older events may have
unknown values. A `place` event carries only closed path categories. The
wrapper records the class of a detected path in an argument to `sh -c`
without parsing shell syntax. No path, basename, argument text or environment
value is included in these diagnostics. Repository-specific classes require
an identifiable root. Treat these observations as advisory. An executable
path trigger does not verify equivalent tools on another host. Matching
`place-end` events can include the wrapper's outcome, such as `exit:0`,
`cancelled` or `setup-failed`.

A `place-end` with outcome `setup-failed` for a remote use can also carry
`setupStep`, the preparation phase that failed before the command started.
It is one of a closed list, never a path, argument, environment value or
stderr text:

| `setupStep` | Failure |
| --- | --- |
| `git-snapshot` | Git snapshot or the file list |
| `include-stage` | `--include` preparation or merging the file lists |
| `archive` | archiving or encoding on the source machine, or a symlink the other machine could not follow (see below) |
| `upload` | transferring the archive parts |
| `mirror-init` | creating the mirror, opening or taking its lock, a stale lock timing out |
| `mirror-unpack` | resetting Git metadata, decoding, listing and unpacking the archive |
| `dependencies` | `npm ci` or `bun install` in the mirror |
| `mirror-index` | cleaning and indexing the mirror |
| `git-verify` | HEAD and parents, `origin/main`, status, shallow boundary or history check; status differences show up to five paths on stderr |
| `remote-cwd` | creating or entering the command's directory |
| `input-stage` | `--input` preparation, upload or unpacking on the other machine |

| Field | Optional failure detail |
| --- | --- |
| `setupStep` | Preparation phase from the table above. |
| `setupError` | `http-400` through `http-599`, or `transfer-timeout`, `upload-incomplete`, `upload-part-missing`, `upload-stale`, `budget-ended`, `unpack-failed`, `dependency-install`, `mirror-locked`, `mirror-unreturned`, `archive-failed`, or `write-failed`. A `git-verify` failure names the check that differed: `git-head`, `git-main`, `git-shallow`, `git-history` or `git-status`. Unknown errors have no code. |

The field is absent when the phase is unknown: events recorded before it
existed, a marker in the old form, a cancelled wrapper, an unexplained loss of
the terminal, and any outcome other than `setup-failed`. The local retry has its
own `place` and `place-end` events and a `retryOf` naming the remote use.

**Why did this run go there, and how did it end?** `bb slots explain use-123`
(RPC `explain` with `useId`, read only, CLI only) takes the ID of either
attempt and returns both, oldest first: each with `useId`, `host`, `placement`,
`reason`, `start`, `end`, `outcome`, `setupStep`, `setupError` and `retryOf`.
A remote setup failure stays visible next to the local retry that succeeded:

```
use-124 · 2 attempts · searched 2026-12-13T00:00:00.000Z..2026-12-27T09:00:00.000Z
use-123 · remote on host_other (preferred) · 2026-12-26T23:58:00.000Z → 2026-12-26T23:59:00.000Z · setup-failed at upload (transfer-timeout)
use-124 (retry of use-123) · local on host_local (setup-failed) · 2026-12-26T23:59:01.000Z → 2026-12-27T00:01:00.000Z · exit:0
```

Records are joined only by an exact `useId` and `retryOf`, never by lease,
command, thread or time, so parallel uses of one lease stay apart. The whole
retained journal is searched (`searched` gives its bounds); nothing is changed,
started or queued. A value that is not recorded is omitted and `outcome` is
`unknown`; an attempt's `issues` say why: `missing-start`, `no-end`,
`no-outcome`, `conflict` (records of one use disagree; a disputed ending, also
one naming another machine than the start, is `unknown`) and `missing-original` (the replaced use has no retained record). An
unknown result does not mean the run hangs or that it should be repeated. At
most 4 attempts are shown, with `total` and `truncated` when there are more.
Errors are `invalid-input` (not a use ID), `not-found` (no place record of it in
the retained journal) and `read-failed` (the journal could not be read). The
answer carries no command, job, path or thread.

The wrapper sends the code with `bb slots done <use> --outcome setup-failed
--setup-step <code>`. The server accepts only a listed code together with that
outcome and rejects anything else before it changes state. If that call fails,
the wrapper repeats the same `done` once without the flag, so an older Slots
still records the outcome. Update the wrapper and Slots together.

The `time` object reports occupied slot time in milliseconds: `slotMs`,
`slotMsByHost`, `avoidableSlotMs`, `avoidableSlotMsByHost` and
`avoidableByThread` and `avoidableByPath`. Overlapping uses of the same lease split its duration,
so a busy slot contributes only once. An active use is measured up to the
query boundary or current time, whichever is earlier. `measuredIntervals`
and `unmeasuredStarts` describe coverage. Legacy starts without timing data
are excluded from minutes. The original top-level fields still count runs,
and the time totals reflect physical occupancy, including a superseded
attempt if it occupied a slot.

For a breakdown by accepted override reason or executable, read `bb slots log
--json` and select events with `type: "place"`. They can carry `localReason`
and `commandName`. The latter is the basename of the first command token from
a current wrapper. Its maximum length is 64 characters. The first character
must be an ASCII letter, digit or underscore. Later characters may also be
dots or hyphens. When a command starts with `env` or `sh`, that is the name
reported. Arguments, paths and environment are omitted. Missing metadata in old events or calls without
metadata means unknown. The wrapper uses the installed package version as
before, and the command field is internal to the CLI wrapper transport.
Runs with an accepted local reason are excluded from avoidable counts,
slot-minutes and alerts. Use `localReasonByHost[hostId][reason]` in
`bb slots placement --json` to count these local runs by physical host and reason.
A use that joins a lease is counted using its own reason. Remote runs are
excluded from this breakdown. Reports apply the same definition to retained
events without rewriting the audit files. Events that lack the accepted reason,
including events from before 0.27.0, keep their original classification.

Avoidable runs also record their `job` and the preferred host's free slots
(`preferFree`). The observer gets one `placement-digest` a day (on by default),
covering everything since the previous one, also after a pause longer than a day
(read from the audit files, kept 14 days): shares per machine, avoidable runs by reason, the five jobs with most of them, the
preferred host's free slots at those runs and the clock results without a message
of their own (`synced`, `skipped`, `confirmed`); an empty day sends nothing. The
per-run `avoidable-local` event is off by default and can be added to
`observerEvents`.

Add `--git` when a remote command reads Git HEAD, status or diffs against HEAD.

A remote command has no interactive terminal. `GIT_PAGER=cat` and `PAGER=cat` are defaults when those variables are unset. A command that requests a terminal anyway, such as a prompt, editor or its own pager, can still stop; the runner does not end it automatically. On the remote machine, find the stopped process group with `ps` (state `T`) and send SIGKILL to the group, for example `kill -KILL -- -<pgid>`. The group is that of the run's supervisor, which ends with it. The run then returns its files, releases the mirror and closes the lease with a signal-derived exit status.

Canceling a remote run, or losing its runner, ends every process of its command, also background ones and those in groups of their own. A supervisor on that machine, outside the runner's group, lists them before passing the signal on, sends KILL after 3 seconds and holds the mirror until the last one is gone, so the next run of the worktree on that machine waits (`waiting for the work mirror`). While the process table (`ps`) cannot be read, it signals nothing, keeps the mirror and reads again. A process that left the run's group and lost its parent before the cancel cannot be attributed to the run.

While a remote run starts, do not write non-ignored files in the worktree. Keep temporary results in an ignored folder or outside the worktree. If the worktree changes during copying, the wrapper retries twice, then stops before upload. The mirror honors committed `.gitignore`, `.git/info/exclude`, and global excludes. Git verification names the failed check and prints differing status paths to stderr.
The mirror receives a detached checkout with all history reachable from `HEAD`
and the exact source `refs/remotes/origin/main`, when present. Other refs and
remote configuration stay out of the snapshot. A shallow checkout keeps its
reachable shallow boundary and reports the limitation. It carries the local index and
working files, including staged changes, unstaged changes and nonignored
untracked files. This works from a linked worktree and needs no credentials
for origin. The compressed archive travels in parts sized to fit the file API.
An unsupported checkout, a failed copy or a status mismatch triggers a local
retry before the command starts. Git metadata is disposable and stays out of
the returned files. When a `--git` command runs locally, the wrapper writes
`slots-run: placement=local` to stderr and preserves the command's exit status.
Git attributes stored outside the worktree and local filters such as Git LFS
can change status and cause a local retry.

**Files this session cannot read.** An agent sandbox may hide files of the
worktree from a session, for example `*.pem` files: looking at such a path fails
with `EPERM` or `EACCES`, and `git status` passes over a hidden tracked file.
They are not copied, with or without `--git`, and one line on stderr names them:
`slots-run: not copied to <machine>, this session cannot read: <paths>`. A test
that needs one fails there as it would here. In a `--git` copy `git status` shows
what it shows here, except that renames are listed as a deletion and an
addition. A session that can read the files copies them.

The snapshot of a `--git` run also leaves out the Git objects of a hidden
file: every version in the history of `HEAD` and `origin/main` and in the index,
under its path and the names it had before an exact rename, also when a readable
file has the same content (that file is still copied from disk). Commit IDs stay
the same. A command there that needs such an object, for example `git show`,
`git log -p`, a diff over a commit that changed the file, `git clone` or
`git worktree add` of the mirror, fails; so can `git diff` of a changed readable
file that shares such an object. Contents are not compared, so a rename with edits
does not carry the earlier name. A mirror keeps no objects from an earlier run:
its Git metadata is deleted when the run ends, and again before the next one
unpacks.

Every `--git` run lists the paths of that history, without reading any content, so
a file removed since that the session still cannot look at is covered and named
too. A removed file is recognized only while looking at its path still fails. A
macOS sandbox rule, as a Claude session has, answers "no such file" for a removed
file, so there its versions are sent.

**Links in the shipped tree.** Before anything is sent, the wrapper reads the archive it just wrote (the one
it hashes and uploads, `--include` entries too) and refuses a symlink whose target the other machine cannot
use: an absolute target, a target that leaves the tree (links met on the way are followed inside the archive, and
a path that goes on past a regular file stops there, as the file system does), a loop, or a hard link to a path
the archive does not hold. A hard link to a symlink is checked as a symlink of its own, from its own directory.
It names each link and its target on stderr, before the clock check, the upload and the remote terminal, and
ends as `setup-failed` at step `archive`: a plain run retries locally, `--target-host` exits 69 and releases its
use. A link that stays inside the tree, dangling or not, is shipped as before. To keep an untracked link out, add
a rule without a trailing slash (for example `node_modules`) to `.git/info/exclude`, or remove or replace the
link; an ignore rule does not apply to a tracked link. To run without the check, run the underlying command
locally, outside `slots-run`; a bare `--local` without a supported reason may still be placed on a remote host, so it is no way around the check.

How names are compared. The archive is read twice, once for each kind of host it may land on, and a link is refused
when either reading says it cannot be followed. A case-sensitive host (the first reading) looks every name up byte
for byte. A macOS host (APFS, case-insensitive; the second reading) compares a name that is valid UTF-8 after
canonical decomposition and full case folding, except that the Turkic dotless `ı` stays distinct from `I` (so `ß`
and `ẞ` are one name, `ı` and `I` are two); a leading U+FEFF is part of the name. On that reading a link whose path
matches another path only by the folding is refused as ambiguous, because the extraction could not tell them
apart, and a name that two spellings give different kinds (a directory `D` and a file `d`) is treated as a
directory for good, however often the file is listed again, so a file can never hide the directory a link walks
through. Two spellings of one link that read the same target text (`Alias` and `alias`, both to `inside.txt`) are
harmless, since they resolve to the same place, and are not refused; two spellings with different targets, or a
link and a file or directory, are. A hard link whose name matches its own target only by that folding is refused too,
because extracting it removes the original first. The message names the link entry and its target. A path the archive holds twice is refused when one of
the two entries is a link and they differ (a link and then a file of the same name, or two links with different
targets), because the later entry would hide the link; two identical links are one entry. A regular file `file`
together with a link `File -> file` is refused as well: on a case-insensitive host the two names are one, so the
link would replace the file and point at itself, and the destination host is not known before the upload, so the
pair is refused even when the destination is case-sensitive and the two names would be harmless. This is a known limit that fails closed. A name that is not valid UTF-8 cannot exist
on a macOS volume and is compared byte for byte, never decoded, so two different byte sequences are never merged.
The macOS rule was compared with a case-insensitive APFS volume over about 8,500 cased code points with no
difference, but it is a model: a destination with another Unicode table, or a case-folding Linux directory, may
differ at the margins. How deep a chain of links may be. A lookup crosses at most 32 links on a macOS host and 40 on a Linux host before
the host answers ELOOP, and the links in the directories above the tree count as well. Measured with a real `tar`
and `open()` on two macOS machines, a chain of 32 links opens from a real path but fails from a path under a symlinked
directory such as `/tmp` or `/var`, and 33 fails from both. So the check keeps one link in reserve and counts the
starting link: a chain of more than 31 links is refused on the macOS reading and one of more than 39 on the Linux
reading, with `its path crosses more than N links in a row`; a path that comes back to a state it was already in is a
loop, reported as `its target loops`. A destination whose directory path holds two or more symlinks, or whose limit
differs, may still refuse a chain the check accepts.

Shipping contract. Because the destination OS is not known before the upload, the strictest reading of each rule
applies to every destination, including one that would have allowed more: a tree in which a link and another entry
differ only by letter case or Unicode form (for example a file `file` and a link `File -> file`), or two such links
with different targets, is refused; and a chain of links longer than the smaller of the two limits (31) is refused,
although a Linux host alone would take up to 39. Both are known limits that fail closed. The check does not model the
destination volume.

The cost of reading twice is that a link is refused when it would leave the tree on only one
kind of host, even if the actual destination is the other kind: the destination OS is not known before the upload.

**Files from a remote run.** When a remote command ends with a known exit code (including a
non-zero one) the files it created or changed come back into the worktree, ignored directories
included. The other machine keeps only the uploaded files plus `node_modules/` between runs, so
every other file present after the command was written by it, and a rewrite with identical size
and mtime still returns because content hashes decide. The result is checked completely before
anything is written: only plain files and symlinks, relative paths, no duplicates, no entry below
a symlink, sizes as announced; otherwise nothing is applied, a warning is printed and the files
stay on the other machine. A local path that changed during the run (edit, delete, type change, a
new file) is kept and reported. A file the command deleted is moved to the macOS Trash here, only
if it was not changed locally and its content was recorded before the run. Ignored
inputs are only uploaded when selected with `--git --include`. The command creates
its own ignored output directories. `SLOTS_RUN_RETURN_MAX` (default 1 GiB uncompressed) bounds one
return; `SLOTS_RUN_BASELINE_MAX` (default 512 MiB of ignored files) bounds the local record
before the run, above it existing ignored files are kept and reported instead of overwritten.
A run on the other machine holds a kernel lock on its mirror, so two runs from one worktree
queue: parallel remote runs need separate worktrees. A waiting run says so on stderr (again
every 5 minutes) and `bb slots status` shows it as waiting for the mirror. A lost or interrupted
run returns nothing and leaves its result files there (see "Cleanup on the other machine" for
how long and where).
The wrapper retries locally only if copying fails or remote setup proves the
command did not start; ambiguous failures are never retried. Exit codes include
69 for a lost machine, 124 for timeout and 130 for interruption. Limits: output
arrives when the command ends (stdout and stderr merged, last 1 MB), environment variables are not forwarded, absolute paths
into this worktree, git submodules, paths with newlines, ports and dev servers
are not supported, and the job runs as your user on that machine. A lease is
never transferred to a child on another machine; that child leases its own.

**Cleanup on the other machine.** Do not interrupt a remote run while its result returns: an interruption can leave an unreturned marker and files only in the mirror. Recover them with `bb slots mirror recover --host <machine> --worktree <path> --dry-run` (it shows what would happen and changes nothing), then the same command without `--dry-run` (see *Recovering an unreturned mirror* below). Nothing under `~/.bb-slots/recovery` is ever cleaned by Slots: the Slots operator deletes a backup folder once the files are safe.

**Return state.** To see why a return did not finish, read `~/.bb-slots/return-state/<run id>` on the machine where `slots-run` ran (the run id is the `term_…` name in the result folder and the warning). It holds `pid=`, `use=`, `key=` and `host=` of the run and, once the wrapper has exited, `result=`: `complete` (applied, and the marker and the result folder removed), `folder-left` (applied and the marker removed, but the result folder is still there: its removal failed or was interrupted; it expires after 8 days), `marker-left` (applied, the marker could not be removed), `partial` (followed by `kept=`, `skipped=` and `skipped-deletion=` lines, one JSON string per path), `interrupted`, or the step that failed (`not-started`, `no-exit-code`, `remote-home`, `meta-unreadable`, `deadline`, `part-missing`, `over-limit`, `pack-failed`, `no-baseline`, `rejected`). A file without `result=` whose `pid` is gone belongs to a wrapper that was killed. A kept path whose returned content is already in your worktree (same kind, bytes and permission bits, or a deletion that is already done) does not count as kept. A state file older than 8 days is removed when a later remote run creates its own.

A remote run removes only what nobody can still be using,
and never touches anything a live run or an unfinished transfer holds:

- *Mirrors* (`~/.bb-slots/work/<key>`, one per worktree key, plus `<key>-git`). A mirror is removed
  when it is 8 days old by its own modification time (a stale `.hash` or `.manifest` beside a fresh
  mirror does not count). The cleaner first takes the same non-blocking kernel lock as the run and
  the legacy `<key>.lock` directory lock, and keeps both while it checks name, type, age and marker
  again and removes the mirror: an active run, or a legacy lock that cannot be shown stale, is
  skipped without waiting. The removal runs as a child that inherits the kernel lock, so a cleaner
  that is stopped or killed during it leaves the mirror locked until the removal itself ends. A lock
  file or lock directory that is a link is never opened or taken over, and a legacy lock directory is
  taken over only when it is a real directory holding nothing but the marker of a dead run of this
  version, with the kernel lock held and nothing else in it. A lock file that is a pipe or another
  non-regular file is passed by without waiting on it, and the runner refuses it. If the takeover
  cannot finish, the marker is put back. A run creates its mirror only after it holds the locks.
  Metadata left by a cut-short removal is removed under the same locks, by age. When the disk is short, mirrors also go before they are 8 days old, see "Free disk space".
- *Unreturned marker.* Before the command starts the runner writes `<key>.unreturned.<nonce>` beside
  the mirror and stamps it again when the run ends. It means the result has not been confirmed returned. Do not interrupt a remote run while its result returns. The wrapper removes its own marker only when
  every returned upload and deletion was applied, or nothing changed: a kept local version, a
  skipped file, an over-limit result, a failed read, an interruption or a lost connection leaves it.
  A mirror with a marker under 8 days since its last stamp is not removed. The next run of the same
  worktree on that machine looks at the earlier result first. When the result folder holds the files (a
  packed result, with every part), it prints a warning with the result folder and the marker and
  refreshes the mirror. The warning names the earlier run (`use=` from the marker, `use unknown` for
  a marker of an older wrapper, and the run id). When the state file of that run on your machine says
  that its wrapper is still returning the result, or has returned it since, the wrapper prints that
  nothing is lost instead. When the files exist only in the mirror (a result over the limit, a failed
  pack, a run that never wrote its summary), it does not refresh the mirror: the run is refused
  before anything is changed. Automatic placement runs the command locally; an explicit target stops with exit 69. The refusal names the command that recovers them: `bb slots mirror recover --host <machine> --worktree <path> --dry-run`, then without `--dry-run`. A marker that cannot be written fails the setup before the command starts, with the
  usual local retry. The mirror is a cache, not storage: recover what you need from the result
  folder, or from the mirror (see "Results"). A run that ends before it began changing the mirror
  (for example when its transfer budget is over before it reaches the mirror) leaves the mirror and its
  files exactly as it found them; only what a run prepared itself is removed when it ends.
- *Transfers.* Each attempt uploads into its own folder `bb-slots-u-<attempt>` in the transfer
  directory (`SLOTS_RUN_UPLOAD_DIR`, default `/tmp`); the last file written is a control file
  `ready`. The runner refuses an attempt whose control file or a part is missing, or whose oldest
  part is older than the transfer budget, before anything is unpacked, and the wrapper then retries
  locally. The wrapper bounds upload and launch to 2 hours from the start of the transfer, checks
  the deadline before and after each file write and before sending the command, and a wrapper that
  was stopped past it starts no new transfer under the same attempt. The deadline travels to the
  runner as an absolute time, which the runner moves by the time it waits for the mirror locks:
  waiting behind another run does not spend the budget. The runner checks it before that wait,
  after it holds both locks (before its first change there) and once more before it starts the command.
- *Results.* A result is written to `~/.bb-slots/returns/<attempt>` on the other machine. The
  wrapper has 30 minutes from the end of the run to read it (3 minutes per read, never past the
  deadline). The runner stamps the end of the run on its own clock and the wrapper measures the age
  of the result against the same clock, so a wrapper that was stopped just after the run ended gets
  no new window; that cutoff is settled in the same call that asks the machine for its home folder,
  before the first result file is read (a runner that stamps nothing leaves the wrapper's own stamp as the start), checks the deadline before and after every read, and applies nothing from an expired
  or incomplete read. A result counts as complete only when what came back is exactly what the runner
  announced, entry for entry and byte for byte, deletions included (their number and their length are
  in the summary); anything else is refused before the first write and the copies stay. Every wait is one absolute time worked out from a clock sample taken before it starts and tested before the
  command is dispatched, so a wrapper stopped in between never sends or reads late. A read that ends after its limit counts as failed even when it succeeded,
  so a wrapper that was stopped for a while never takes a late result. The deadline also travels to the step that writes into the worktree, which
  checks it once more right before its first change: a wrapper that was stopped between its last
  check and that step writes nothing. After a complete return it removes the unreturned marker and, only
  when that removal is confirmed, the folder; if the marker cannot be removed both stay, the wrapper
  says so, and the next run of that worktree still finds the packed result. Anything that stays is kept 8 days and the wrapper prints its path. An interrupt
  during the command or the return, in any placement, stops reading and applying and leaves
  everything where it is; after a complete apply it skips only the removals. Every return that does
  not complete (a kept local version, a skipped file or deletion, an over-limit or failed pack, a
  failed or late read, a lost connection, an interrupt) prints the result folder and the mirror path.
  The folder holds `ret.meta` (status, counts and the nonce of the run), `ret.<n>` (the changed
  files: a gzip tar, split into parts of 15 MB and encoded as base64, one part per file, numbered
  from 1) and `ret.del` (the paths the command deleted, NUL-separated and encoded as base64; nothing
  is deleted by hand recovery). To recover by hand, decode and unpack the parts in order:
  `i=1; while [ -f ret.$i ]; do base64 -d <ret.$i; i=$((i + 1)); done | tar xzf - -C <folder>`, and read
  the deletions with `base64 -d <ret.del | tr '\0' '\n'`. If the folder is gone, the mirror
  `~/.bb-slots/work/<key>` still holds the command's files while the marker lives (every file that is
  not listed in `<key>.manifest`, or whose content differs from your worktree); copy them out before
  the next run of that worktree on that machine, which refreshes the mirror.
- *Leftovers.* An orphaned transfer folder is removed 48 hours after its newest entry and a result
  folder 8 days after; a set counts as old by its newest member. Old-protocol names go 8 days after
  the newest file of their set; the operating system may remove them from `/tmp` sooner. They are
  exactly `bb-slots-<id>.b64.part.<n>`, `bb-slots-<id>.in.b64` and `bb-slots-<id>.ret.<suffix>`,
  where `<id>` is `term_` and 10 characters of the alphabet the wrapper draws terminal ids from, and
  the suffix is `meta`, `meta.tmp`, `del`, `delraw`, `info`, `list`, `tar`, `tgz`, a number or
  `p.<letters>`, matched as whole names: a trailing newline or an extra suffix makes a name
  unmanaged. Any other name, even one that looks similar, links and anything outside the managed
  folders are never touched. Every component of the path of each fixed folder the cleanup works in
  (the work folder, the returns folder and the transfer directory) must be a real directory, never a
  link, below the places the platform or the owner put there: the home folder and, for the transfer
  directory, `/tmp`, `/var/tmp` and `$TMPDIR` (such as `/tmp` for `/private/tmp`), which may be links
  themselves. A link anywhere else above or at the folder leaves the cleanup alone, and everything is
  done under the resolved path. Before the runner creates or removes anything by a path (the transfer folder, the folder of
  results, the work folder) that path has passed every check, with every component, and the runner
  removes only the transfer folder and the input upload it was handed under a path that passed, and
  the results folder of its own attempt, the latter only when it made it. The wrapper's probe of the
  other machine only reads: it creates nothing, and when `~/.bb-slots`, its results folder, the folder
  of the attempt or the work folder is a link, nothing is read or removed there.
  Every folder is checked on its normalized form: a trailing or doubled slash or a `.` component
  never turns a link into its target, and a relative path or one with `..` is no managed folder.
  The runner also refuses an upload path that is relative or has a `.` or `..` component, and a work
  or results folder that is a link.
- *Measurements.* `slots-run --no-sweep` skips the cleanup of other sessions' mirrors, transfer
  and result folders for that one run; the removal of the run's own temporary parts still happens.
  It does not change other runs and does not replace an exclusive window: another run without the
  flag may still clean. Without the flag, agree an exclusive window for the whole run (preparation to
  return), or touch the mirror you depend on first so it is fresh.
- *Upgrading.* The runner travels with each command, so a wrapper of an older version still starts
  the broad cleanup. Before relying on the guarantees above, update every machine that can start a
  `slots-run` against this host and let running older wrappers finish, return included. The
  protocol covers normal transfers inside the stated limits; it does not promise a live run through
  a stopped host.

**Inference devices.** The local-models plugin registers each other machine
that serves models (for example `M1`, the prefix of `M1/owner/Model-GGUF:QUANT`)
with the `devices` RPC and unregisters it when its server stops answering. Each
device has its own `local-model` capacity (1 by default) and no machine check:
this Mac's readings say nothing about another machine. A `request` or `acquire`
without `device` is granted on the first free registered device, in
registration order, and then on this Mac; the lease reports the device, absent
for this Mac. `--device M1` (`device: "M1"`) waits for that device only and
`--device local` for this Mac, whose capacity stays `localModelCapacity`. `slots-run --pool local-model` always pins
this Mac, because its command runs here. An
unregistered name is refused. Unregistering keeps that device's live leases;
requests pinned to it wait until it returns. Queue order is per device: an
earlier unpinned request can take `M1` while a later `M1`-pinned one waits even
though this Mac is free. `status` lists one local-model entry per device.

**Local-model readiness.** `localModelReadiness` (RPC, for other plugins) and
`bb slots local-model-readiness --host <id> --device <device>` answer, read-only,
whether Slots would grant a new `local-model` lease on exactly that device right
now. The input is `{hostId, device}`, both required and exact: `hostId` is the
BB server host that serves the queue and `device` is a registered name or `local`,
as `acquire` takes it. The answer is the usual envelope with
`{state: "ready", reasonCode: null}` or `{state: "not_ready", reasonCode}`; both
exit 0 in the CLI. Reason codes: `unknown_host` (not the server host, including
a remote machine), `unknown_device`, `manual_grant`, `queued_ahead` (waiting
requests, including ones without a device, would take the slot first),
`capacity`, `gate_closed` and `heavy_drain` (heavy jobs on the model's machine
must finish first). It runs the same grant pass as a real request on a throwaway copy
of the queue, so it books nothing, queues nothing and writes no audit or
notification. It is a hint only: the model's provider still takes the real lease
when it starts, and the answer can change before then. Malformed input is an
error. The RPC is not an agent tool.

The `devices` RPC is not an agent tool or CLI command:

```json
{"devices": [{"name": "M1", "capacity": 1}]}
```

Without `devices` it reads the list; with it, it replaces the registered set
and returns `{devices: [{name, capacity}]}`. Registrations persist across
restarts with no expiry; `{"devices": []}` clears them. A call that changes
nothing writes nothing.

The wrapper runs the command in the foreground and calls done only after it exits.
Signal the process group to cancel; signals to the wrapper PID alone are not
forwarded. If renewal stops, the use can expire while the command still runs;
grandchildren that outlive it are not covered. PID and start-time checks are
approximate and do not exclude PID reuse. A stuck renewal supervisor can leave
an in-flight heartbeat running until it returns. The wrapper supports macOS and
Linux. Acquire timeout exits 75 and keeps the queue position for one use TTL;
retry within that grace period. A queued request whose use expires (its waiter
stopped renewing), or whose timed-out wait is not retried within that grace
period, is dropped with one urgent "Queued request dropped" notice to
the thread and one observer notice (for an expired use the same notice on `expire`,
or on `release` when the observer follows only that; for an unretried wait the usual
"Slot released" on `release`); a `local-model` request notifies only the observer. A holder may reuse its lease for nested, sequential or concurrent wrapper runs without re-gating. Each use must be renewed independently.

A thread has one request or lease per pool (per device for `local-model`). Release without an ID works only
when the thread has exactly one lease or request; with several it is refused and
lists their IDs. `--all` (`all: true`) releases all its leases and cancels all its
queued requests. A request ID cancels only that
request. Transfer verifies the target is the owner's child on the local host;
child release/archive/deletion returns the lease to the owner. A `local-model`
transfer and its return send no message to either thread, and a child holding
a parent's `local-model` lease is never messaged when it is released, expires
or is revoked (waking a local model costs a full turn); the owner gets the
expiry warning and the end notice instead. The observer and audit still record
all of them. After the child reports, the parent releases the lease. Owner end frees
it. Revoke and expiry always free it. Port allocation requires a held lease on this Mac (any pool),
probes IPv4 and IPv6 loopback, and releases when the thread's last lease on this Mac is gone.
Binding after a successful probe can still race another application.

## Settings

The custom Machine Slots settings section opens on one machine selector (This Mac and every
listed machine, with Add machine and Remove machine). Only the settings of the machine on show are
in the page: for This Mac the heavy, local model and server capacities, Load limit and the machine
check's Advanced checks; for another machine its heavy capacity, with-model capacity (with Use
heavy capacity), model device, installed tools and Load limit. The choice is page state and is not
stored. Below it, always visible: Shared limits (Model hold, Memory free minimum and Disk free minimum, which apply to
every machine), Observer and notifications, Leases and a collapsed Advanced section (Load watch,
Docker and remote jobs, Dev-server ports). Layout follows the width of the panel, not of the window. Load watch policy is off or warn; threshold is 1–CPU cores, window 60–900 seconds, and idle lease notice 10–240 minutes. Defaults are machine-derived for cores, 120 seconds for the window and 30 minutes for idle notice. Observer events include Unleased load and Idle heavy lease. Changes apply immediately, on blur or Enter; an invalid value stays in its field with an error under it and is not saved, and a server refusal shows at the field that wrote. Reset
to default unsets the key so machine defaults follow the next start. The observer
picker lists the top-level sessions of every project, grouped by project, with sub-sessions in a
collapsed group; its filter also reads further pages of each project, up to 1000 sessions, and a
thread id is looked up directly. The server rejects sessions on other hosts. Clear disables the observer without changing event preferences.

Only the grouped editor is shown: Machine Slots no longer defines host-rendered
settings descriptors. Configuration lives in atomic `config.json` beside `state.json`,
with only explicitly set keys. Defaults and maxima continue to follow the machine.
`bb plugin config slots` no longer applies to settings Slots manages itself; use `bb slots config` or `slots_config` for those. The native Docker health fields (`dockerHealth*`, including `dockerHealthRemote`), `cpuSampling` and `diskFreeMinGb` are the exception: read them with `bb plugin config slots` and write them with `bb plugin config slots set <key> <value>`.

The frontend RPCs `settingsRead` and `settingsWrite` return values, defaults,
maxima and explicitly set keys. Writes accept a partial `values` object and/or
an `unset` key list. Per-field schemas, machine maxima, cross-field combinations
and observer targets are validated before persistence. Changes publish
`slots.changed` and apply immediately. `config` powers the CLI and agent tool
with get/show/set/unset operations, returning one key when a key is given; the two frontend RPCs are not agent tools.

### Upgrading from 0.2.x

Settings saved in bb’s plugin settings are not carried over. After upgrading,
re-run `bb slots observer --thread <id>` (or `bb slots observer --self` from the
manager) and `bb slots config set <key> <value>` for each setting you had changed.
An absent `config.json` means empty configuration and all machine/default values.
Existing `config.json` overrides from 0.3.0 are preserved.

Configuration uses typed server validation. Settings apply to the BB server machine;
engine `hosts` overrides remain empty. Human units are converted at the boundary.
The load limit defaults to the available CPU core count and cannot exceed it.
Heavy capacity defaults to `max(1, min(floor(cores / 4), floor(totalMemGiB / 16)))`
and is capped at the CPU core count; 0 still disables the pool. For 18 cores and
64 GiB this gives load 18 and four heavy slots. Users may lower either value.
Unset settings follow the current machine on each plugin start. Saved values
(including an explicit 18) stay saved; values above a smaller machine’s maximum
are clamped at use time with warnings in status, without rewriting the saved value.
Unset a setting to resume following the machine. Memory free (20%), timing, TTLs, ports and local-model capacity (1)
remain policy choices rather than machine-derived limits.

| Setting | Default | Range |
| --- | --- | --- |
| heavyCapacity | CPU/memory formula above | 0–CPU cores |
| localModelCapacity | 1 | 0–16 |
| serviceCapacity | 8 | 0–64; 0 turns the `service` pool off and drops its queue |
| memFreeMinPct | 20 | 0–100% |
| diskFreeMinGb | 20 | 0–10000 whole GB (1 GB = 10^9 bytes); 0 turns the disk check off. See "Free disk space" |
| loadMax | CPU cores | >0, at most CPU cores |
| gateSamples | 2 | 1–100 |
| gateIntervalSeconds | 15 | 1–3600 seconds |
| leaseTtlMinutes | 30 | 2–10080 minutes |
| maxEstimateMinutes | 720 | 10–10080 minutes; longer estimates are refused |
| heartbeatIntervalMinutes | 10 | 1–10079 minutes, below TTL |
| observerThreadId | empty | optional thread ID, maximum 200 characters; with `observerProjectId` set it is the fallback |
| observerProjectId | empty | optional bb project ID, maximum 200 characters: the current manager of that project's Work Board tracker is the observer |
| observerEventThreads | empty | `event=thread_id,event=thread_id`: a thread receiving that kind of observer notice instead of the current observer (the tracker's manager, or the fallback); known events only, one thread per event, each a live thread on the server host or a configured machine (any project); empty sends every kind to the observer. Change one kind with `bb slots observer route <event> <thread\|none>`; `config set` writes the whole map and replaces it |
| observerEvents | warn,expire,revoke,gate-hold,unleased-load,idle-lease,clock-resync,placement-digest | comma-separated allowed events; also grant,release,transfer,capacity; empty disables copies |
| portFrom / portTo | 41000 / 41099 | 1–65535, first <= last |
| grantMode | auto | auto / manual |
| watchPolicy | warn | off / warn |
| watchCores | min(3, max(1, cores − 1)) | 1–CPU cores |
| watchWindowSeconds | 120 | 60–900 seconds |
| idleLeaseMinutes | 30 | 10–240 minutes |

The engine's `validateSettings` checks cross-field combinations before use;
correct invalid heartbeat/TTL or port bounds before continuing operations.
`capacity` writes the matching capacity field in `config.json`; there is
no capacity override in state. Lowering capacity preserves live leases. Settings changes
reset gate streaks. TTL is `max(leaseTtlMs, min(estimate, maxEstimate) + 15m)`, renewed by heartbeat,
gate, port, duplicate request, active events and each tick for active holders.
Idle holders receive one wake-up warning at expiry minus heartbeat interval.
Archive/deletion cancels queued work and releases leases. Startup rechecks owners,
holders and queued requesters before scheduling. Stopped idle threads rely on
explicit release or expiry; the SDK exposes no distinct thread-stopped event.

Memory uses macOS `memory_pressure` (fixed argv, 2s timeout) or Linux MemAvailable /
MemTotal. A probe failure closes the gate and logs an error. Only the local host
is sampled: every gateIntervalMs with queued work, otherwise every 60s; ticks run
every 15s. Observer notifications are optional and never fatal on send failure.

Every message it sends into a thread starts with a `[bb message from plugin:slots]` header line and a blank line, so the receiving agent can tell it from the owner's own words.

`observer` shows the current observer ID, title and filter. `--self`, `--thread`
and `--clear` persist the selection in plugin settings; `--events` can accompany
any of them or change only the filter. Unknown names are rejected; whitespace is
ignored. The `slots_observer` tool accepts `self`, `toThreadId`, `clear`, and
`events` (comma-separated); self uses the calling thread. Targets must be live
threads on the local host. Handover notifies the new and previous observer and
is audited. Startup rechecks the observer; archive/deletion clears it automatically.

Per-event recipients: `bb slots observer route <event> <thread|none>` (RPC `observer`
with `event` and `eventThread`; the tool takes the same fields) gives one event kind its
own recipient, so a kind can go to a different manager than the general observer. A kind
without a route goes to the general observer, as before; a kind switched off in
`observerEvents` goes to no observer, routed or not. A thread already named in the event
(holder, owner) gets no second copy, and a route equal to the general observer gives one
message. With no general observer, a routed kind is still delivered and the others are
not. Routes are checked like the observer, and every writer shares one check. When a
recipient's thread is archived or deleted, all its routes are removed in one write and
one audit record names the kinds; startup does the same for every dead recipient before
leases are restored or ended. Every copy sent to an observer recipient writes an
`observer-delivery` record (event, recipient, `via` = `event-setting` or
`general-observer`, `result` = `sent` or `failed`) to the audit log, shown by
`bb slots log`, and the last 50 appear as `deliveries` in `status`. A copy the load watch
suppresses leaves no record. A route change or cleanup saves the setting without
re-evaluating the engine: gate streaks, load-watch episodes and idle timers stay as they
are (the same holds for `observerThreadId` and `observerEvents`).
A copy that waits (behind the holder's own message, or for the recipient's queue lookup)
is written only if its route still names the same recipient right before the write; if the
route changed, nothing is sent and no delivery record is made. A write that changes
`remoteHosts` and a recipient together checks the recipient against the machines that write
leaves configured.

Downgrading: a release without this setting rejects `observerEventThreads` in
`config.json` at start. Before installing an older release, clear it with
`bb slots config unset observerEventThreads`, or run `bb slots observer route <event> none`
for each routed kind. Before installing a release older than 0.51.0, which does not know
`observerProjectId`, also run `bb slots config unset observerProjectId`.

The load watch scans own-user processes every 30 seconds and reads only pid, start time, CPU time and cwd; it never reads environment or command lines. Its cwd heuristic is local-host only, may miss short-lived processes and does not cover containers. Approximate measured cost: ~0.03% of one core in-process, ~0.6% including `ps`/`lsof` children on a busy 18-core machine; inspect `bb slots status --json` diagnostics. A0 request/acquire timeout exits 75 and retains queue position for retry with the same command. The default observer filter copies warnings, expiry and revocation. Grant,
release (including thread end), transfer/return and capacity copies are opt-in; unleased-load, idle-lease, clock-resync and placement-digest are on by default; avoidable-local can also be selected.
Messages already addressed to the observer are never copied again. `gate-hold` carries
only the two disk-space notices. A long wait and a busy machine send no notice; why a
request waits is in `bb slots status` and on the Slots page.

Releases before 0.50.0 also sent a notice about a long-waiting request and about a machine
busy for too long. A saved `config.json` may still name the `queue-wait` event, its route
and the two thresholds: they are skipped on load.

## Persistence and frontend contract

State is JSON at `state.json` beside the SDK plugin database, saved by temporary
file + rename under a single transition queue. Audit effects append to daily
`YYYY-MM-DD.jsonl` files retained for 14 days. Gate readings remain in JSONL but
never displace the 50 non-gate events retained for the sidebar. Historical logs
stream those files, defaulting to 100 events, maximum 1000; `--since` accepts a
duration (`2h`) or ISO timestamp. Persisted state is validated before restore.
Malformed state fails startup instead of silently discarding leases.

`contract.ts` exports `RpcMethods`, `StatusView`, and `SLOTS_CHANGED` =
`slots.changed`. Each successful transition publishes that realtime channel;
the sidebar should refetch `status`. It returns titles, effective host settings,
localHostId and the engine snapshot. Title lookups run in parallel outside the
transition queue and share a bounded 60-second cache invalidated on thread end. Runtime input schemas and `rpcContract`
live in `schemas.ts`; `core/index.ts` remains deterministic and performs no I/O.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Server tests use the SDK fake host, a fake clock and metrics, and temporary
storage. No plugin installation, live three-thread demo or deployment is part
of this phase. The sidebar is covered by SDK frontend harness tests.

A heavy lease also covers the holder’s child threads; open browser-automation sessions in the family count as activity for idle notices. Transfer is the clean way to assign work.

Status views return the newest 15 non-gate audit events, ordered by time and sequence descending. Disk logs and the 50-event state ring are unchanged.


### Recovering an unreturned mirror

`bb slots mirror recover --host <machine> (--key <key> | --worktree [<path>]) [--dry-run] [--json]` saves the files that exist only in a work mirror on another machine, and then removes the unreturned marker. `--host` is a machine id as in `bb slots orphans --host`. With `--worktree` the command finds the keys itself: it runs `git rev-parse --show-toplevel` in the path (default the current directory; a subdirectory works; a relative path is taken from the directory the command was typed in), hashes the top-level folder like the runner does, and recovers whichever of `<key>` and `<key>-git` (a `--git` run) have a marker, each as its own recovery with its own backup folder. `--key` takes one key (16 hexadecimal digits, `-git` after them for a Git snapshot run).

- `--dry-run` with a key or a worktree changes nothing and creates nothing, not even a lock file: it prints the markers, the files only in the mirror (first 200 paths, cut to 80 characters, with counts and bytes; the backup lists them all in full), the files deleted since the baseline, the free space of the backup volume, every check below with its current answer, and the folder it would use.
- `--dry-run` without a key lists every unreturned marker on the machine (at most 200, with the total): its key, age, result folder state (`none`, `packed`, `missing`, `incomplete`, `skipped`, `failed`, `unreadable`) and whether it **blocks runs** from that worktree. A marker blocks runs exactly when the runner would refuse: it is a regular file, it is younger than 8 full days, and its result is not `none` or `packed` with every part present. Without `--dry-run` and without a key or worktree the command refuses.
- Without `--dry-run` the command recomputes everything under the lock of the mirror (it never trusts an earlier dry run) and refuses, changing nothing, unless all of this holds: no run holds the mirror (`busy`, the same kernel and legacy locks the runner takes); nothing indicates that the interrupted run can still write (`writer-possible`); the baseline `<key>.snap` that was written before the command ran exists and is readable (`no-baseline`); there is room for the backup plus 1 GiB (`no-space`); and at most 2 GiB would be saved (`too-large`: recover by hand, below).
- It then saves the files only in the mirror, a copy of every marker of the key and the whole result folder of each marker (`~/.bb-slots/returns/<term>`) into a new private folder `~/.bb-slots/recovery/<key>-<date>-<time>-<random>` (mode 700) on that machine, with `FILES.txt` (every path and size), `DELETED.txt` (files that were in the baseline and are gone; they cannot be copied), and `RECOVERY.txt`. Links are copied as links, modes are kept, and every file is read back and compared by SHA-256 and length, and its source is hashed again, before anything is removed. A `PARTIAL` file stays in the folder until the check ends, so a folder left by a failure or a timeout is recognisable. Only then are the markers of the key removed, each only if it is still the file that was saved. The command prints the backup folder. When it recovers both keys of a worktree and a later step fails, the folder of the earlier key stays in the output; a recovery whose answer was lost says "outcome unconfirmed" and the dry run tells what is left. The mirror, the result folders and every other key are never touched: files never go away, only markers do.
- The copy has a bound of 10 minutes. The markers are removed only when at least 30 seconds of it are left, otherwise the command refuses with `timeout-risk` (the backup is complete; run it again). More than 50 markers of one key are refused before any copy (`too-many-markers`; recover by hand). If the command still times out, or is killed between two removals, it says that the backup folder may be partial (a folder holding a `PARTIAL` file is not complete) and that markers may be partly removed: every marker that is gone has a verified backup. Run the dry run again to see what is left, then the command.
- A machine whose Slots is older than this command answers that it runs an older Slots, and nothing is changed.

*What "no writer is left" means.* The runner starts the command with the mirror lock closed; its supervisor holds the lock, also after a cancel while a process it listed lives. A free lock still does not prove that nothing writes: a run that ended normally, an older wrapper or a killed supervisor can leave a process that does. The check is evidence, not proof: the newest change time (`ctime`, which a user cannot set back, unlike the modification time) of the mirror, its folders, the result folders and the markers is read before the files are listed and hashed, after that, and again 5 seconds later (to the fraction of a second), must be the same every time, and must be at least 120 seconds old, so a write to a file that was already read cannot slip past a long scan; a listing of the processes of this user (`lsof`) must show no open file or working directory in the mirror or a result folder, and a missing, empty, header-only or unparsable answer, or an exit status other than 0 or 1, counts as "cannot tell" and refuses (the listing is read as a stream, so its size is no limit); a run that never stamped its end must have a marker older than 2 hours. **Residual risk:** a descendant of the interrupted run that has left the mirror as its working directory and keeps no file open between writes is caught only by the quiet period. When in doubt, stop the run's processes on that machine first.

*By hand.* When the command refuses with `too-large` or `no-baseline`, on the other machine: confirm that every writer has stopped, copy what you need from `~/.bb-slots/work/<key>` and from `~/.bb-slots/returns/<term>` (the marker's `attempt=` line names the term) into a private folder, compare, and only then remove `~/.bb-slots/work/<key>.unreturned.<nonce>`.

### Free disk space

A machine whose disk is nearly full makes runs fail (no space left, unpacking and uploads fail, databases refuse writes). Slots checks free space on every machine in the same reading as memory and load, and keeps heavy work off a machine that has too little.

- *What is measured.* Free bytes (`bavail * bsize`) of the volume that holds `~/.bb-slots/work`, the same place the mirror cleaner works in; when that folder does not exist yet, `~/.bb-slots`, then the home folder. Other volumes are not looked at. The machine sends the reading with its presence probe (this Mac reads its own). A machine whose host entry is older than this release sends none; that machine is never held and is not asked to free space (a reading that is missing or unreadable counts as unknown and never sets or lifts a hold).
- *Threshold.* `diskFreeMinGb` (default 20, whole GB, 0 = off) applies to every machine; there is no per-machine value. `bb slots config set diskFreeMinGb 30`, `bb plugin config slots set diskFreeMinGb 30` or the Disk free minimum row in the settings page, which also shows the current reading of this Mac: it is a native bb setting (like the Docker clock fields) that all three read and write, and it is never written to `config.json`, so an older build can still read that file.
- *The hold.* A fresh reading below the threshold puts the machine on hold; `gateSamples` fresh readings in a row at or above it lift the hold (a repeated, older or missing reading counts for nothing). While a machine is on hold it takes no new heavy runs: unpinned work goes to another machine or this Mac, a request pinned to it with `--target-host` waits in the queue (no fallback, and it is granted in queue order once the hold is lifted), a new run on a heavy lease already held there waits as it does for a Docker health hold (the wrapper polls up to its deadline, then exits 75), and requests wait with reason `capacity`. Runs already going, the `local-model` and `service` pools and every other machine are not touched. A hold on this Mac stops new local heavy grants the same way. `bb slots status` shows the reading, the threshold and the hold; `bb slots log` the `disk-hold`, `disk-clear` and `disk-reclaim` records (they are kept out of the state ring, so an older release can still read the state). Setting `diskFreeMinGb` to 0 lifts every hold at once, without a notice.
- *Events.* The observer receives two notices of the existing `gate-hold` kind (no new event kind, so stored `observerEvents` lists keep working): Disk space low, once when a machine goes on hold, and Disk space recovered, once when the hold is lifted, even if load or memory still keep the machine closed. Each names the machine (its display name and id, the id alone when it has no name), free GB with one decimal and the threshold. A restart repeats neither.
- *Getting space back.* A held machine that is this Mac or listed in `remoteHosts` (a machine removed from the list is never asked, although its stored hold remains) is asked, from the server and at most once per 10 minutes, to clear the Slots Go cache and remove work mirrors on its own, without any run and without waiting in the queue (host method `reclaimDisk`: the call carries only the minimum in bytes; the host entry itself holds the fixed cleanup, the same Perl `reap` mode the runner ships, so no script or command comes from a caller and no copy of the wrapper is needed on the machine; it prints exactly one line, anything else counts as failed; a machine with an older entry answers "unknown method", recorded once per hold). The host reclaim first clears the Slots Go cache (below) and then, if the disk is still short, takes mirrors, least recently used first whatever their age, only until enough is free; with enough free space it removes nothing. Mirrors can also be removed by hand with `slots-run --reclaim-disk <bytes>`, which never clears the Go cache and writes no journal record. The server also starts the reclaim straight from a fresh low reading, before any state or audit file is written, so it still runs when the volume of those files is the full one. A reading counts only after its `df` exited cleanly, a removal counts only when the mirror is gone (a failed one is reported as failed), and the markers of the current key are kept while the disk is short. A runner that starts also removes old mirrors after it prepared its own, with the threshold the wrapper read from `diskFreeMinGb`; while the Slots Go cache exists it takes no mirror for space (only the 8-day rule applies) and leaves that to the host reclaim; `--no-sweep` skips that.
- *Go build cache.* A remote run sets `GOCACHE` to `~/.bb-slots/work/.gocache`, a cache that belongs to Slots (an inherited value is replaced; a `GOCACHE` set inside the command wins; local runs on this Mac keep theirs). Every run holds a shared lock on it, and so does whatever it leaves running with that lock open. The host reclaim clears the whole cache when the disk is short and nothing holds the lock; a cache that holds another mounted volume is left alone. The `disk-reclaim` record then says so and shows the free space before and after. The next Go build is cold. The Go cache of the user and `GOMODCACHE` are never touched.
- *Which mirrors go early.* In a sweep and in `--reclaim-disk` the ordinary 8-day rule runs first, exactly as before. Then, only when `df` shows less free space than the threshold on the volume of `~/.bb-slots/work`, the remaining mirrors are removed least recently used first (by the modification time every run refreshes), `df` is read again before each removal and the pass stops as soon as enough is free. Every guard of the ordinary removal still holds: a mirror that an active run or a legacy lock holds, the mirror of the current run, and any mirror with an unreturned marker (old or fresh: the files in it may exist nowhere else) are never removed. While the disk is short, a marked mirror is also kept when its age would let it go. Only one such pass runs per work folder at a time (a second one, for example the sweep of a runner during the reclaim of the host entry, leaves the work to the first), and the free space is read once more under the locks of a mirror right before it is deleted. Each removal stays on that volume: a mirror that holds another mounted volume is left whole. When `df` fails or cannot be read, nothing is removed early; the 8-day rule is unaffected. Not covered: other caches (the Go cache of the user, `GOMODCACHE`, npm, Playwright), temporary folders of runs, other volumes.

### Local models and heavy capacity

Configure `deviceHosts` as `device=host_id` entries to link registered model devices to machines. Unmapped devices do not affect heavy capacity. Set `heavyCapacityWithModel` for this Mac and `remoteHostsWithModel` (`host_id=capacity`) for other machines; unset entries follow their ordinary heavy capacity. `bb slots capacity --host <host> --with-model 2` changes one machine's with-model capacity.

A queued model blocks new heavy grants on candidate machines while their device slot is free and existing heavy work drains. Once the model starts, heavy work is capped at the with-model capacity. After `modelHoldMinutes` (default 60) from grant, heavy capacity returns to its ordinary value even if the model is still running. Existing leases are never revoked.

### Short runs go first

A heavy run whose estimate (`--est`) is 5 minutes or less is **short**. It takes one of the machine's ordinary heavy slots, so no more runs go at once than before.

- *Queue order.* `urgent` requests first, then short ones, then the rest; inside each group priority, then age. So a freed slot goes to a waiting short run before a long one that waited longer, a `high` long run included. The machine that has the slot decides what is short: on one with a single heavy slot a run from another machine does not go first for being short.
- *One slot stays for long runs.* Short runs together hold at most capacity − 1 slots of a machine (the capacity in force, the extra away slot included); a further short run waits. With no short run waiting, long runs take every slot. A machine with one heavy slot or none has no short rule.
- *Start.* A new short request starts at once. It needs no good-reading streak and does not reset it, and its load limit is 5/3 of the limit in force (limit 18 gives 30). Free memory must be at least `memFreeMinPct`. This Mac needs a reading from the last 120 s; another machine with no reading for a minute has no check, as for long runs. Disk, Docker and clock holds and a queued local model stop it like any heavy run.
- *No shortcut.* While a running local model lowers a machine's heavy capacity, a short run there starts by the ordinary check and has no cap; it still goes first in the queue. The same ordinary check applies while an `urgent` long run queued ahead waits only for the machine check, and to a manual grant, which also ignores the cap. With `grantMode` `manual` nothing is granted automatically.
- *Underestimates.* A lease counts as short for 5 minutes from its grant, then as long: it no longer counts toward the cap. An understated estimate jumps the queue and delays the others until then, so give the true one.
- *What shows it.* The lease has `short: true`. `bb slots status` marks short leases and queued requests `short` and adds `N short` to the pool line. The page stripes their slots, counts `N long · N short` and badges them. Each `place` event records the declared estimate (`estMs`) and `short`; `bb slots placement` adds `short N (M overran)`, where an overrun run lasted longer than 5 minutes.

### Servers: the `service` pool

A long-lived light server (a preview or dev server waiting for someone to look at it) takes a `service` lease, not a heavy one. The pool exists only on this Mac, the BB server host: a `service` request from a thread on another machine is refused, because its port is reserved here. A thread holds one `service` lease; this Mac holds up to `serviceCapacity` (default 8). There is no machine check: a free slot is granted at once, and a full pool queues by priority. A `service` lease does not count against heavy capacity, does not cover load (heavy CPU work under it still gets `unleased-load`), and gets no idle-lease notice or placement record. It expires like any lease when nobody renews it.

```sh
sh -c "$(bb slots wrapper)" slots-run --pool service --job "preview server" --est 12h -- \
  sh -c 'port=$(bb slots port | cut -d" " -f2) && exec npm run preview -- --port "$port"'
```

The wrapper renews the lease while the server runs and releases it when the server exits; the port goes with the thread's last lease on this Mac. Without the wrapper: `bb slots request --pool service --job "preview server" --est 12h --wait`, then `bb slots port`, then `bb slots release <lease>` when done.

`serviceCapacity` 0 turns the pool off: new `service` requests are refused (`capacity`), queued ones are dropped with a notice, and held leases stay until released, revoked or expired. Before installing a build older than this pool, set it to 0, revoke every `service` lease, and wait until `state.json` holds no `"pool":"service"` (its 50-event audit ring included): an older build cannot read that state.

### Owner away: extra heavy capacity

Every sampler tick (15 s) Slots probes each machine through its host entry: input idle time (`HIDIdleTime`), whether the display is asleep, and media assertions (`pmset -g assertions`). A machine is away after `awayMinutes` (default 10) without keyboard or mouse input, or with its display asleep, and with no media playing: any `coreaudiod` audio context, a "Playing audio" assertion, or any display-sleep assertion except a headless render's "Capturing". A failed or unparsable probe counts as present.

While away, heavy capacity rises to `heavyCapacityAway` on this Mac and `remoteHostsAway` (`host_id=capacity`) on other machines, and the load limit to `loadMaxAway` / `remoteLoadMaxAway`. Only the tick's scheduling pass grants above the ordinary capacity: one slot per machine per tick, on a probe at most 5 s old. A local-model mode wins over away. When the owner returns no new extra slots are granted; running leases continue. Every `used of available` count (panel and `bb slots status`) includes the added slots; while more jobs run than are available because of extra grants, it says so. Unset values add nothing.

Other machines are checked on their probe readings (memory free, load below `remoteLoadMax`, default their core count); without a reading from the last minute (no host entry there, offline, or a failed probe) the machine works as before presence probing: no check and no extra slots, so placement never stops. The panel and `bb slots status` show each machine's mode, e.g. `Away 23 min: 6 slots instead of 4` or `Present: media playing (audio)`.

Remote runs return the command’s exit code; exit 69 indicates bb cannot determine the outcome.

## Orphan sweep: processes of finished `slots-run` uses (report only)


`bb slots window-check --host <id> [--lease <id>] [--json]` refreshes once and checks the frozen result before or during a window. Exit 0 means clean, 1 means blockers, and 2 means refused. Every lease on the machine blocks, including service and local-model leases. A process-bearing registration blocks with its current verdict and reason. `--lease` excludes only the verified caller's own heavy lease and its currently live uses; ended uses remain in scope. Without `--lease`, even the caller's lease blocks. A note identifies a registration with a confirmed missing proof and no observed processes.

Refusals are considered in this order: request errors (`unknown-host`, `capability-missing`, `not-ready`, `lease-needs-caller`, `lease-not-yours`, `lease-wrong-host`, `lease-not-heavy`); `sweep-busy`; `report-stale` or `probe-failed`; `partial`; then `changed-during-check`. A canceled request is refused as `canceled`. Unchecked rows make the result partial. A failed refresh never gives a clean answer, even when the previous report is recent.

This judges current verdicts from a fresh read: unregistered processes and processes that left no group are invisible. `bb slots orphans` without `--refresh` may be old. Also read `bb slots cpu` as a second signal.

Run `bb slots orphans --refresh [--host <id>] [--json]` to read current evidence without changing the registered runs or stopping processes. Without `--refresh`, the report may be old. `at` is the time of the last complete, trusted host stamp, not a guarantee of full coverage; `ageMs` is its age or null when never probed. `lastRefresh` reports partial or failed attempts and unchecked registrations. Candidate `source` is `fresh` for observations from this refresh and `stored` otherwise; pending rows include the use and lease IDs.

Manual refresh waits up to 20 seconds for the machine's probe lock and reports `sweep busy` if it cannot start. A scheduled sweep waits up to 45 seconds and skips the machine for that tick if it cannot acquire the lock. A round starts no new batch after five seconds; remaining work waits for a later tick. The duration of a round itself is not bounded: a slow host, audit, notification or save can extend it. The refresh RPC answers within 60 seconds. Registration never waits for the probe lock. If the machine's registry is full, the wrapper stops the run before execution with exit code 69. `lastRefresh.current` is false when a newer report stamp has superseded that refresh's coverage.



One request to a machine covers up to eight registrations (one process table and one read of the proof files); when the machine cannot answer it whole, for example over the row limit, the same registrations are asked one at a time. The refresh uses a current proof when available, otherwise a cached proof or recorded groups. Unconfirmed group members are counted separately. Unregistered processes, processes without a recorded group, and deleted registrations are not visible; the Slots operator can inspect the evidence.

`slots-run` asks Slots for a one-time registration id for its use (`bb slots run register --use <id>`). A run on another
machine names that machine (`--host`), and Slots accepts it only if it is the machine of the use's lease and a host Slots
leases on. The command then starts through a supervisor (the runner's own `perl` on the remote machine, the wrapper's on this
one) that leads a process group of its own and runs the command as its child, and that first writes a small proof file on the
machine that runs it
(`~/.bb-slots/runs/<id>.json`: uid, leader pid and start time, group id, launcher pid and start time, all start times in UTC;
no cwd, environment or arguments). One use has one registration; asking again returns the same one. Anything that stops the registration (an older Slots, the sweep off, an unsupported or unavailable machine, a
refused or failed call, a proof that cannot be written) leaves the command running exactly as before; it is just never
reported. Placement, the command's exit status and the signals it receives do not depend on a registration. A local command
run from a terminal (stdin is a tty) is not given a group and is not registered. The supervisor passes on the command's exit
status or the signal that ended it. On another machine a cancel is handled as described above, and the proof then also lists the
processes outside the supervisor's group (pid and start time, by group), so that a survivor is reported even when its parent is
gone. On this machine the wrapper's HUP, INT and TERM reach the whole group as before. A registered command never outlives its
wrapper: if the wrapper is killed outright (for example a SIGKILL to its own process group, which does not reach the
command's group) the supervisor notices within about a second, sends TERM to its group and KILL three seconds later. It
signals only the group it leads, and a wrapper that is already gone when the supervisor starts means the command is never
started. The remote machine needs this plugin's host entry (the same one
that serves presence and Docker health); without it the check is `unknown`, never clean.

Checks are per registration, not a periodic sweep of machines. One minute after the use ends (release, expiry) a check
reads that machine's process table through the plugin's host entry (`procSnapshot`, read only: only the proof files of the run
and of other runs still waiting for theirs, each checked on its own, so a malformed or old file costs only its own run and the
number of files on disk never matters; the bound launcher is looked up by pid, even if its proof file is gone). The check starts one
full minute after the later of the use's end and its lease's end (a lease that ends while a probe runs, or a use that ends
during it, postpones the check instead of judging a snapshot that may predate the end). A lease estimate reached
while the use still runs gives one probe-only check. While leftovers or unknowns remain, it repeats after 2, 4, 8, 16, 32,
then 60 minutes, until the group is gone or the evidence expires (7 days, then only an expired-evidence report). The
schedule is saved in `runs.json` next to the state, survives a reload and is deduplicated per registration. The registry is
separate from requests and leases, is not touched by an archived or deleted thread and holds at most 10 000 registrations
per host (the overflow is counted and shown). An unavailable host or an old host entry is `unknown`, never success.
A proof that is missing or malformed after the end is retried at the normal backoff and, after three such checks, leaves the run
`unbound` (never reported as clean); a proof that merely could not be read (permissions, I/O error) is `unknown: proof-unreadable`
and is retried until the evidence expires. Hosts are checked independently: a machine that does not answer holds back only its own
runs (three probes at a time, the rest of its round waits a minute without being counted), and never a check on another machine.
A leader that the process table shows started outside the window between the registration and the end of the use is not the run's
leader, whatever its proof says (`unknown: leader-outside-window`).

`bb slots orphans [--json]` and `bb slots status` show, per host, the registered runs, counters (clean, live, waiting for the launcher,
would stop, unknown, expired, pending; each run is in exactly one of them), the probe time and at most 100 candidate rows (the rest is counted). `would-stop` is only the decision a
later stage would take: the thread is explicitly archived or deleted in BB (idle, a failed lookup or a missing record never
count), the use and lease are no longer accounted, and the launcher is confirmed gone (pid **and** start time) or ten
minutes of continuous archived/deleted confirmation have passed. A shared group, a reused pid, a mixed session, the host's own
process tree, an unconfirmed member or an incomplete snapshot is `unknown`; a peer's group counts as shared only while that peer's recorded leader is still the live process. A probe that is
`unknown` breaks the archived/deleted confirmation, which then starts over. Groups and members counted for `would-stop` are
only those without a conflict. A group a descendant moved into (setsid) is
counted only if it was recorded while its parent was alive. A live thread gets one notice per run. The native setting
`orphanMode` is `report` (default) or `off` (no registrations or checks). Decisions are audited as `orphan` events (host,
thread, bounded identifiers, stage, result; 14 days, `bb slots log`).

What the report can and cannot see. It sees the registered group (that of the run's supervisor), the processes a canceled remote
run listed in its proof, and a descendant that
moved into another group (setsid, setpgrp) only if a check recorded that group while its parent was still alive in the
same process snapshot; it is then reported with the run. A descendant that left the group and was never recorded, a process
reparented to init before any check, and any process without a registration (a manual worktree, spill folders) never
appear, and an empty report does not mean the machine has no stray processes. The proof file is written and read by the
same user, so another process of that user could forge or delete it. It is evidence for a report, not an enforcement
boundary, and nothing here may be used to decide an action without a further, separately reviewed stage.

Clocks. Start times on a machine are compared with times of Slots (the registration, the end of the use). Every probe measures the
host's clock against this one, using the time the host stamped its snapshot between the start and the end of the call: the estimate
and the worst case it could be off by (the longer the call, the larger the worst case) are shown per host in `bb slots orphans` and
in `--json` (`clock: { skewMs, worstMs, trusted }`). If the worst case is more than 3 seconds the host's snapshot is not used: its
checks are `unknown: clock-uncertain` and are retried at the normal backoff, never clean and never `would-stop`. Within the bound,
five seconds of slack in the comparisons covers the one-second resolution of a process start time. This neither changes where
work is placed nor how Docker clocks are judged; it is only a guard on this report.

Retained files. A proof file stays on its machine after the run: this release never deletes files. Slots reads a file for at
most 8 days, so an old one is ignored, but it is not removed, and the folder `~/.bb-slots/runs` grows by one small file per
registered run until someone clears it. Registry pruning only drops Slots' own records (clean after a day, the rest a week after
their evidence expires) and does not clean those files. A later stage that is allowed to remove files has to decide how.

Limits that stay for a later stage that acts. (1) On macOS the session id of `ps` does not tell sessions apart (it is zero or
the same for most processes), so a group that mixes sessions is not detected there; Linux has real session ids. (2) A daemon
that a command starts and that another run shares (a build server, a Docker or language server) may live in the registered
group or be reparented to init; the report cannot tell that someone else is using it, so it only reports it as a candidate, and
anything that signals a process must first prove the process is not shared. (3) A run whose command left the group before any
check recorded it, and any run that was never registered, stay invisible.

This release sends no signal, removes no file and changes no lease or port.

## CPU series of each machine (per minute, read only)

Slots records one line a minute per machine for this Mac and every machine in `remoteHosts`: how busy the **whole machine**
was, from the operating system's CPU counters. It exists so a measurement can show, before and during a run, how much other work
was on the machine. It stores only machine-wide numbers: no process list, command line, working directory, PID, lease, use or
thread, and the host operation `cpuSample` takes no input and returns none of them. It changes no lease, gate or warning.

```sh
bb slots cpu [--host host_example] [--since 1h] [--until 2026-12-01T21:00:00Z] [--limit 10080] [--cursor <c>] [--summary] [--json]
```

Without `--host` every machine is listed. `--since` is a duration or an ISO UTC time (default `1h`), `--until` an ISO UTC time (default
now). At most 10 080 records per machine come back per page; `next` (`--cursor` with `--host`) continues. RPC `cpu` takes the
same fields (`since` and `until` in milliseconds) and is open to any thread. `--summary` prints, per machine, the number of
records, how many are valid, the share valid, and how many records carry each flag; this is what to read after an install:

```sh
bb slots cpu --since 1h --summary --json   # per machine: records, valid, validShare, flags
```

Collection is the native setting `cpuSampling` (`on` by default, or `off`; `bb plugin config slots set cpuSampling off`). `off`
stops sampling and drops no stored record before it is seven days old. Records are kept seven days in
`<data dir>/cpu/<machine id>/<UTC day>.jsonl` (one whole line per record; a line cut short by a crash is skipped on read); older
day files are deleted at start and once a day. Stored lines are read back strictly: a line with an unknown field is skipped
and counted as `skipped`.

### One record

Times are milliseconds, percentages are derived from the absolute numbers.

| Field | Meaning |
|---|---|
| `hostId`, `t`, `jitterMs` | The machine, the UTC minute boundary nearest the start of the window, and how far the window's start was from it. |
| `fromLoMs`, `fromHiMs`, `toLoMs`, `toHiMs` | The window's two ends **as ranges** in the server's UTC: the counters were read somewhere inside each call. |
| `cpus`, `tickMs` | Logical CPUs and the counters' granularity (`getconf CLK_TCK`, 10 ms on both Macs). |
| `busyMs` | Growth of user + nice + system time over all CPUs in the window. |
| `roundingMs` | `2 × cpus × tickMs`: the quantization of `busyMs` (two counters, each truncated at both ends). |
| `unaccountedMs` | Elapsed CPU time (`capacityHighMs`) the counters do not account for; counted as possibly busy in the upper bound. |
| `capacityLowMs`, `capacityHighMs` | `cpus ×` the smallest and the largest true time between the two reads. |
| `busyMaxPct` | `(busyMs + roundingMs + unaccountedMs) / capacityLowMs`, rounded up to 0.01. Use it for "background is at most X%". |
| `busyMinPct` | `(busyMs − roundingMs) / capacityHighMs`, rounded down to 0.01. Use it for "load is at least X%". |
| `busyPct`, `userPct`, `systemPct`, `idlePct`, `load1` | For reading by people: busy share of the middle capacity (user + system + idle is 100), and the one-minute load average. |
| `valid`, `flags` | `valid` is true exactly when `flags` is empty. |

A valid example (neutral values):

```json
{"v":1,"hostId":"host_example","t":1796990400000,"jitterMs":145,"valid":true,"flags":[],"cpus":10,"tickMs":10,
 "fromLoMs":1796990400131,"fromHiMs":1796990400158,"toLoMs":1796990460139,"toHiMs":1796990460162,
 "busyMs":120000,"roundingMs":200,"unaccountedMs":1500,"capacityLowMs":599960,"capacityHighMs":600040,
 "busyMaxPct":20.29,"busyMinPct":19.96,"busyPct":20,"userPct":14,"systemPct":6,"idlePct":80,"load1":1.5}
```

**How the elapsed time is bounded.** The true time between two counter reads is bounded twice: by the machine's own monotonic
clock around its reads (`readStartMs`/`readEndMs` of the host operation) and by the server's monotonic clock around its two calls.
The two ranges must overlap (otherwise the window is `clock-drift`), and the records use their hull, from the lower of the two
lows to the higher of the two highs, so a delayed answer or a slow or fast host clock widens the bounds and can never narrow
the server's own, instead of passing as exactly 60 s. A true 20.2% background in a 59.1 s window therefore never reads below 20.2% in `busyMaxPct`, and a true
19.8% load in a 60.9 s window never reads above 19.8% in `busyMinPct`; dividing by 60 s would have got both wrong. The clocks of
two machines are never compared directly; the machine's own UTC is only checked against the call that fetched it.

**Flags.** A record with any flag is *unknown*, never idle, and carries no measurement; nothing is interpolated.

| Flag | Cause |
|---|---|
| `missed` | The window is certainly longer than 72 s: a minute was not read (sampler or server stalled). The window is not split. |
| `restart` | First read after the server or the sampler started, or after `cpuSampling` was turned on. |
| `counter-reset` | A counter went down (reboot). |
| `clock-skew` | The server's UTC clock stepped by more than 100 ms against its monotonic clock, or the machine's UTC is more than 1 s from the call that fetched it. |
| `clock-drift` | The machine's and the server's monotonic ranges for the window do not overlap. |
| `cpus-changed` | The number of logical CPUs changed in the window. |
| `bad-interval` | A call took over 1 s, or the window is not within 48–72 s (80–120% of a minute). |
| `host-offline` | The read failed or timed out (5 s), or it is the first read after such a failure. |
| `no-host-sampler` | The machine has no verified sampler: an older host entry (install the server first, then the machines), a platform other than macOS, an unknown tick length, counters that are not whole ticks, or counters that account for under 95% of the elapsed time (or more than all of it). |

A minute with no record at all is just as unknown. After a flagged record the next read starts a new window, so the series is
usable again one minute later.

**For a consumer.** The series is the machine's, not a test's: `busyMaxPct` includes everything that ran, including the
measured test itself and any deliberate load. Count every minute that overlaps the run whole (use the window ranges, not `t`),
take your own processes' CPU from their own run (`rusage`), and treat a flagged or missing minute as unknown. Slots does not subtract
anything and gives no "background minus test" figure; per-use CPU is not collected.

### What was checked about the counters (verified on this Mac and on an M1 Max)

Both machines: macOS, arm64, Node 22, `CLK_TCK` 100 (10 ms ticks), `os.cpus()` times are exact multiples of 10 ms and `nice`/`irq` are
always 0. The counters sum to the elapsed CPU time within about 1%: over 10–60 s windows the accounted share was 99.0–99.3% on the
18-CPU Mac and 99.4–99.95% on the 10-CPU M1 Max, idle or under load, and 99.98% with every CPU spinning on the Mac (idle ~0). The
missing share therefore appears with idle time (CPUs in deep idle states), not with load, and busy time was never below the CPU time
that the spinning processes reported for themselves (`rusage`). The upper bound still adds the unaccounted time, because the counters
do not say which state it was in. Only macOS is accepted; another platform gets `no-host-sampler` until its counters are checked
the same way.

### Cost of the sampler

Measured with `cpu-sampler.measure.test.ts` (60 whole steps, one hour of records: the host-side read, the window arithmetic and the
stored line) on this Mac (18 CPUs) and on the M1 Max (10 CPUs): about 0.26–0.28 ms CPU per record, so 16–17 ms an hour, about
0.0005% of one core at one record a minute. The machine-side read alone is 0.02–0.03 ms. `getconf CLK_TCK` runs once per host process.
The RPC to another machine is bb's own transport and is not included.

## Docker health of each machine

Docker health is off by default. The fields below configure the BB server Mac;
other machines are configured by `dockerHealthRemote` (see
"Other machines"). Configure native fields one at a time through
`bb plugin config slots set <key> <value>` (read them with `bb plugin config slots`;
`bb slots config` does not manage them). Start with `dockerHealthMode observe`
and an available Slots observer. In observe mode, `bb slots log --json` records
one `docker-health` sample per minute and reports when a hold would have applied.
Collect at least 24 hours including the usual load peak. Check for missing
samples, check thresholds against normal peak load, and confirm the detector
with a known macOS pressure sample or fixture before the operator selects `hold`.
A mode change starts fresh confirmation. Switching to `observe` or `off`
clears Docker health holds at the next check.

- `dockerHealthEnterPct` and `dockerHealthRecoverPct` default to 70 and 60.
  Two consecutive samples at or above the entry threshold open a file-table
  incident. Two consecutive samples below recovery clear it. If the recovery
  threshold is not below the entry threshold, status and audit show a warning
  and sampling continues with the last valid pair (defaults after reload).
- `dockerHealthSocket` picks the Unix socket for inventory. Use the actual
  Docker Desktop socket at `~/.docker/run/docker.sock` or the explicit Colima
  profile socket at `~/.colima/<profile>/docker.sock`, with the home path expanded.
- `dockerHealthTestPrefix` limits inventory checks to test container names
  starting with this prefix. An empty prefix disables container checks: the
  inventory is then unknown (`disabled`), never a clean list, and it cannot
  clear an active stale-container hold. An old
  container has existed for at least 24 hours. Containers marked with a live
  `bb.slots.lease` or `bb.slots.use` are excluded. For an unlabelled container,
  two consecutive observations without active heavy or service leases or any
  grants between samples are required. Continuous activity can delay detection.
- `dockerHealthManagers` is a comma-separated mapping such as
  `proj_example=thr_example`. Each mapped project uses its current Work Board
  manager, and the mapped thread is the fallback. An incident goes to the managers of
  the affected projects. The configured Slots observer handles incidents without a project
  recipient. `bb slots status --json` exposes the current state in
  `dockerHealth[hostId]`. `bb slots log --json` carries the sample, reasons and
  delivery outcome.

In hold mode, new heavy work avoids the affected host or waits. Existing
leases and heartbeats continue. Managers coordinate any restart once both
Slots work and any Docker work outside Slots have drained. Slots never restarts
Docker or removes containers. Unknown readings neither trigger holds nor clear
existing ones. File-table pressure and stale containers recover independently.

### Other machines

Each machine in `remoteHosts` can be checked through its Slots host entry,
with no lease, SSH command or `slots-run` involved. Set
`dockerHealthRemote` to `host_id=mode:profile[:prefix]` entries, comma-separated,
for example `host_example=observe:default,host_example2=hold:default:ci-`. `mode` is
`off`, `observe` or `hold`; `profile` is the machine's Colima profile, whose Unix
socket `~/.colima/<profile>/docker.sock` is read under that machine's own home
directory (nothing else is accepted); `prefix` replaces `dockerHealthTestPrefix`
for that machine. For example,
`bb plugin config slots set dockerHealthRemote host_example=observe:default`.
A machine in `remoteHosts` without an entry is `off`. Start
with `observe`; the operator turns on `hold` after coordinating with whoever
runs measurements, because a hold keeps new heavy work off that machine. The
thresholds and hysteresis are shared with this Mac.

Every minute, in parallel and at most one request per machine, the host entry
reads the macOS file table and lists old test containers with the first
executable Docker CLI of `/opt/homebrew/bin/docker` and `/usr/local/bin/docker`
(the host daemon's `PATH` is not used). The two signals are independent: a
known empty inventory stays `[]` when the file table is unknown, and a known
file table stays known when Docker is missing. A hold is per machine: two fresh
bad readings hold new heavy work on that machine only, existing leases, uses
and heartbeats continue, and two fresh good readings release it. A hold
requested without an available observer runs as `observe` with the reason in
status and audit, and an active hold survives losing the observer. Removing a
machine from `remoteHosts`, setting its mode to `off` or removing its entry
clears its Docker state, hold and delivery state through one `mode: off` audit
event. A late probe answer never restores cleared state.

`bb slots status --json` lists `dockerHosts`: this Mac and every machine in
`remoteHosts`, each with `requested` and effective `mode`, `holding`, and `files`
and `containers` as `known` (value and time) or `unknown` with a code and the last
known time. A reading older than two intervals is `unknown` with `expired`.
Unknown codes: `cli-missing`, `socket-missing`, `command-failed`, `timeout`,
`unsupported-entry` (the machine runs an older Slots), `unreachable`,
`unsupported-platform`, `invalid-sample`, `expired`, `disabled` and `pending`.
`containers` counts old test containers; `0` is a clean inventory, never
unknown. The panel and `bb slots status` print one line per machine while any
machine uses the feature: first whether Docker health is closing the machine to
new heavy work now, then its check mode. In `bb slots log --json`, each `docker-health`
sample event of a machine (including one where a requested hold ran as observe
because there was no observer) says whether a probe answer was `received`, the
old-container count in `containers` and the reason code of each unknown signal.
The follow-up events that are not samples, such as `off` and a delivery update,
carry no `received`. Notices and their repeat limits are per machine and
recipient.

A signal that was not known within two intervals before a sample starts its
confirmation series over (file table and inventory separately, with the
unlabelled-container memory); an active hold stays until two fresh good readings.

This does not detect pressure inside the Linux VM, and a missing Docker socket
is not a diagnosis of every `setup-failed` run.

This feature measures the macOS system table (`kern.num_files` against
`kern.maxfiles`). A bounded, one-off descriptor count may help attribute a
Docker Desktop incident. Linux file-table exhaustion inside the VM and the VM
process's effective descriptor limit are outside this measurement. The kernel
that emitted the original ENFILE is unconfirmed, so the feature does not
guarantee detection of a recurrence.

### Book heavy slots on specific machines

A scheduler can hold one heavy lease on each explicitly selected host under
its own thread. Run one acquire per configured host ID, each with its own job:

```sh
bb slots acquire --direct --pool heavy --target-host host_example --job "Remote lanes" --est 20m --json
```

RPC and the acquire tool take `targetHostId`. RPC `hostId` remains the
caller's host. The request waits for the selected machine, subject to normal
capacity and health checks. The JSON result names the physical host in
`lease.hostId`; a queued RPC response names it in `request.hostId`. Use the
returned use ID with `bb slots heartbeat --use <id>` and `bb slots done <id>`.
A second acquire for the same host joins its lease and gets another use ID.

Explicit targets are incompatible with placement overrides and wrapper-only
flags. The scheduler runs commands and handles files on each host itself.
Ordinary acquire and `slots-run` retain their existing placement policy.

### Include ignored input files in a Git snapshot

Repeat `--include` to send selected files and directories:

```sh
sh -c "$(bb slots wrapper)" slots-run --git --include .bb/scripts/check.sh \
  --include 'test fixtures/input' --est 5m --job "Fixture check" -- sh .bb/scripts/check.sh
```

Paths are relative to the worktree root, even when called from a subdirectory.
Use the spelling and case of each entry on disk.
Selecting a directory uploads its files recursively, including hidden files.
Overlaps are deduplicated. Includes are limited to 1,000 files and 64 MiB total.
Use a narrow path when you need only one script or fixture.

The wrapper rejects an invalid selection before acquiring a lease. An absolute
path, traversal segment, Git metadata, nested checkout, `node_modules`, symlink
or special file anywhere in the selection rejects the whole selection.
Names matching `.env`, `.env.*`, `credentials.json`, `*.pem`, `*.key` or
a `secrets/` directory are refused case-insensitively, including within a
selected directory. The diagnostic names the path before acquire. A local
grant validates the paths and runs without copying. A remote setup falls back
locally if selected inputs change after validation, including while queued.

Included files keep their normal status in Git. Any remote modifications or
deletions follow the usual result-return rules, including protection for local
changes. A subsequent run that omits an include does not reuse that input.

### Carry read-only inputs from outside the worktree

An argument that names a file outside the worktree keeps a heavy run local. When the file is a
read-only input, the operator can allow `--input <path>` (repeatable, `--git` heavy runs only) to
carry it to the machine that runs the command instead. It is off by default: `bb slots config set
inputTransport on` turns it on, and `inputTransport off` stops new carries (copies already
delivered are still removed). Off, `--input` is ignored with a note on stderr and the earlier
outside-path rule applies.

Rollout and authorization. `bb slots config` keeps the authorization the other Slots settings
already have: the setting is changed the same way as any of them, and this feature adds no new
check there. Turning `inputTransport` on is meant to be coordinated by the manager with the teams
that use it (Anvil first); the setting stays off until then.

```sh
sh -c "$(bb slots wrapper)" slots-run --git --input "$BB_THREAD_STORAGE/slots-inputs/job" \
  --est 5m --job "Check" -- sh "$BB_THREAD_STORAGE/slots-inputs/job/run.sh" "$BB_THREAD_STORAGE/slots-inputs/job/data"
```

- **Sources.** Only the `slots-inputs` folder of your own thread storage and folders
  the operator lists in `inputRoots` (absolute, comma-separated). Each of those must be a dedicated
  staging folder: the setting refuses, and every run refuses again, a shallow or relative folder, a
  link or alias, a hidden or secret-like name, the home or a temporary folder (or a parent of one),
  BB data or the folder of all sessions, and a Git checkout. Your thread storage counts only when the
  Slots server confirms it: `slots-run` reads, with the other settings, the folder BB keeps for the
  calling thread (the BB data folder, `thread-storage`, that thread), and `BB_THREAD_STORAGE` must be
  that same real folder and be named after the thread. A folder merely shaped like
  `thread-storage/<id>` elsewhere is refused (`not-export`), and so is any thread storage the server
  cannot name (a thread on another machine, an unknown thread, no data folder): there is then no
  automatic export folder, only the operator's. The storage may be spelled through a linked ancestor or
  a custom BB data location; a link below the export folder is still refused. Each declared input must be an
  existing plain file or a folder (empty ones too) below that root, at most 1,000 files and 10 MiB together.
- **What is rewritten.** An argument, the executable or the right side of `--option=value` that
  equals a declared input, or names a path inside a declared folder, is replaced by the copy's path
  on the other machine; nothing else is. Environment variables, the working directory and output or
  report options (`--output=`, `--report=`, `-o` and the like, whether or not the file exists yet) are
  never rewritten; an output under a declared folder is refused, and so is an argument or option value
  that names, exactly, a path below a declared folder that does not exist (`output`: nothing to read
  there, so it is a place to write). A declared input named inside a longer
  argument (`sh -c "cat <path>"`, also through `env`, `python3 -c`, `node -e`, a joined list or a flag
  glued to the path) is refused as `shell-string`, never parsed. A declared input the command does not name is not carried.
- **Refusals.** A declared input that cannot be carried is refused before acquire with a named
  reason on stderr, and the run stays local with its arguments unchanged (ordinary `outside-path`):
  `credential` (a secret-like name: `.env*`, `*.pem`, `*.key`, `credentials*`, a name with
  `secret`, `password`, `api key`, `token` and the like), `symlink` (a link or hard link anywhere),
  `not-export` (outside every allowed root), `limit`, `shell-string`, `output`, `unsafe-source` (a
  hidden name, Git metadata, a special file, a missing path, `..`, or a source that changed while it
  was copied). Hidden files are never carried. With `--target-host` a refusal stops the run (exit 69)
  and nothing runs locally. A bad `--input` (no value, no `--git`, not the heavy pool) exits 64. Which
  files were refused is a stderr message for you only; Slots records the closed reason, never a name.
- **Delivery.** The files travel by the `--git` transport into `~/.bb-slots/input-staging/<use>` on
  the machine, outside the mirror, never into the worktree. The original files are never changed.
  **Writes to the copy are not returned**: write results in the worktree. After the command, and
  before anything is cleaned, the runner compares the copy with its manifest (new, changed and
  deleted entries, type or mode changes; more entries than the manifest ever held count as a change). If it changed, stderr says `Input changed on <machine>;
  changes discarded. Write results to the worktree`, `input modified-discarded` is audited and the
  command's exit status is kept. If the comparison cannot finish, stderr says that whether changes were
  lost is unknown, and `check-unknown` is audited. Nothing is retried on another machine once the
  command has started.
- **Removal.** Slots records the copy before its first remote write and removes it when the use
  ends, whatever ended it (done, failure, cancel, expiry, revoke, a stopped thread), and on the next
  start after a crash. A source that fails validation after the grant is refused the same way: a `refused` event with the reason, then the setup-failed local retry (a stop on an explicit remote target). The runner and the command hold a flock on `<use>.lock`; the cleaner deletes
  only while holding it exclusively and only a folder its `owner` file names, never following a
  link. Under that lock it also writes a terminal fence into the lock file, even when no copy exists
  yet, and checks that the lock is still the file at its path: a runner that gets the lock afterwards
  finds the fence and stops (`input-stage`, the usual local retry) before it creates anything, so a
  cleanup that ran before the upload or the runner start is never undone. Fences with no copy beside
  them are swept after a week. So a still-running command (or an orphan of a dead runner) keeps its copy and the record
  stays `cleanup`. The command inherits the lock together with its child processes; a process that
  leaves that tree, such as a detached Docker container or a daemon, does not hold it, so the copy can
  be removed while that process still reads it. Do not rely on a carried input for such work. The reverse
  also holds: a process that inherited the lock and outlives the command (a daemon started by it) keeps
  the lock, so the copy stays `cleanup` or `pending` until that process exits; the cleaner never takes
  the copy from under it. A failed or blocked removal is retried after 1, 5 and 15 minutes; then the record
  stays `pending` (`bb slots status` shows `Input copies not yet removed`, `bb slots log` the
  `cleanup-pending` event with its code) and is retried when the next run is granted on that
  machine, even with transport off, the longest-waiting records first and five at a time, so
  records that stay locked cannot starve the rest. Saved records are read back strictly; an unreadable
  one is dropped. A missing folder counts as removed. The machine must run the
  Slots host entry of this version; an older one answers `unsupported-entry` and the record stays
  pending. The archive uploaded to the machine's temporary folder is removed by the runner right
  after it is unpacked, or by the wrapper on a failed upload; an interrupted run leaves it until the
  cleanup of the other machine removes it (48 hours, see "Cleanup on the other machine").
- **Audit and report.** One `input` event per step with `outcome` `staged` (files and bytes),
  `refused` (the reason), `modified-discarded`, `check-unknown`, `cleaned`, `cleanup-retry` or
  `cleanup-pending`, with use, machine and thread, never a path, name, argument or content.
  `bb slots placement` (and `--json` as `inputTransport`) counts them in the window `[since, until)`.
  The copies still there are those at `until` (exclusive), rebuilt from the retained input events:
  a copy counts from its `staged` event, including one staged before `since`, until its `cleaned`
  event, so a stage after the cutoff does not count and a cleanup after it does not remove a copy
  that was open then. Per machine, `confirmed` is a copy the latest cleanup answer before the cutoff
  proved present; `unknown` is any other open copy (one whose use is still running included), so the
  two never merge. A live record stands in only when its stage event is no longer retained, and its
  answer counts only when it was given before the cutoff. The audit keeps 14 days: for a cutoff older
  than that, `remainingComplete` is `false` (the CLI says so) because copies opened or removed back then
  may be missing. The current spent copies stay in `bb slots status`. With a project filter, only that
  project's events and copies count.

### Run a job on an exact host

```sh
sh -c "$(bb slots wrapper)" slots-run --target-host host_example --git \
  --check-docker-clock --est 20m --job "Remote lanes" -- sh run-tests.sh
```

Use one invocation per job. Slots acquires, renews and ends that job’s own
heavy use. Every successful wrapper grant, targeted or untargeted, writes the
same line to stderr before heartbeat, transport or command execution:

```text
slots-run: grant use use-123 lease lease-456 host host_example
```

A scheduler can capture that line in each process's stderr and associate the
use ID with that process's exit status and expected result files. Give parallel
jobs distinct result paths. The line confirms the grant. Command output and
returned files retain their usual interfaces.

A target cannot be combined with `--anywhere`, `--spill`, `--local` or
`--local-reason`. For a remote target, keep the command and its path arguments
inside the worktree or use a command name resolved through PATH. A command or
argument that names an outside path, such as `/dev/urandom`, is refused before
the command runs. A remote setup failure or unsuccessful `--check-docker-clock`
also stops the run before the command starts, including when clock recovery is
unavailable, disabled, or blocked. A local grant skips the remote clock probe.

A targeted wrapper interrupted by SIGINT or SIGTERM while waiting in acquire
or returning remote files exits 130. The wrapper cancels only its own request
or use. Queue cleanup can finish after the wrapper exits. Unreturned output
stays in the remote work directory for recovery. A later run can refresh that
directory, so copy any needed output before reusing it.
During acquire, the supervisor also cancels a queued request when it detects
that the wrapper was killed. If the supervisor is killed too, or a grant
races with that exit, any abandoned use expires when its heartbeat stops.
The JSON acquire CLI includes `data.renewSeconds` for script callers.


Print `bb slots wrapper` for each run. To check a saved copy, compare its
`wrapper_version='…'` line near the top with the installed Slots version.
Slots refuses an invalid or mismatched version in every pool. A saved copy
without a version is refused for heavy runs. For direct heavy CLI acquires,
pass `--direct`. Other pools can acquire directly without that flag because
only heavy runs can be placed remotely.
Version refusals appear in `bb slots log` once Slots can resolve the caller
thread and its host.

### Long scripts and launch errors

- Put a long script in a file in the worktree and pass its path, or use `sh -c '<script>'`.
- Slots-generated runner errors show only short plain command names or paths; long or unusual command words are omitted. Shell or C library diagnostics for a local command, whether the file exists or is missing, are not redacted by Slots and may show the command word.

## Temporary folders of a run

Each command gets a private `TMPDIR` under `~/.bb-slots/tmp` on the machine where it runs. The wrapper keeps its own scratch in the caller's temporary directory. A command may override `TMPDIR`; Slots leaves `GOTMPDIR`, `TMP` and `TEMP` unchanged. Go uses `TMPDIR` when `GOTMPDIR` is unset. The Go build cache of a remote run is `~/.bb-slots/work/.gocache`, not part of this folder (see "Free disk space"); the Go cache of the user, `GOMODCACHE`, npm and Playwright caches are not affected.

The command inherits file descriptor 7 holding the folder lock. A detached child that retains it keeps the folder until it exits; a daemon that closes inherited descriptors can lose sockets in the folder when the run ends. Completed folders are removed when the lock becomes free. A sweep on later runs removes abandoned folders older than 24 hours, but skips active locks, mounted directories and unmarked roots, and never follows links. On another machine inspect `~/.bb-slots/tmp` there. `--no-sweep` disables the age sweep.

If setup fails, the command runs with its original environment and reports `slots-run: per-run temp folder unavailable (setup failed); using the machine temp folder`.

If a local launcher cannot record its process proof, Slots asks the host to bind the group. If the host call cannot be reached, the warning appears on stderr only; the registration cannot show the reason.

### Go test process names

A Go test binary started by `go test -count=1` inside `slots-run` shows in the process list as `<card key>_<package>.test`, for example `EXA-12_persistence.test`, so Activity Monitor tells which card loads the machine. The card key is the one that starts the calling thread's title (`EXA-12 impl: …`). `ps -o ucomm=` shows only the first 16 characters of the name (15 on Linux).

For this the command gets a small `go` script first in its `PATH`, kept in the per-run `TMPDIR`, so it works from scripts, `make` and `sh -c`. It adds `-exec` to `go test -count=1` and always ends as the real `go`, which sees your own `PATH`. The binary is the same process. Its `os.Args[0]` is now the path of the named link inside Go's work folder, and `os.Executable()` returns that path too.

The name is not given, and the run is as before, when:

- `-count=1` is missing from the command line (also when it is only in `GOFLAGS`): the test result cache stays.
- The command line has its own `-exec` (or `GOFLAGS` has one), is a cross `GOOS`/`GOARCH` run, or has a count flag that could be the value of another flag (`-run -count=1`).
- `go` is called by absolute path, the script rebuilds `PATH` (a login shell), or `go test` is started by another `go` command (`go run`, `go generate`, `go tool`).
- The thread title has no card key, the per-run temp folder is unavailable, `go` is not in `PATH` when the run starts, or the link cannot be made.

Fuzz workers and tests that start themselves again through `os.Args[0]` run under the same name.

### Work Board observer

Set `observerProjectId` to a bb project to use the current manager of its linked Work Board tracker as the observer. `observerThreadId` remains the fallback when the project is unset or Work Board cannot resolve its manager. `bb slots observer --self` and `--clear` change the fallback independently. Docker project manager mappings also follow Work Board, falling back to their mapped threads.

Observer tool visibility refreshes at startup, after a settings change and on the sampler tick; it takes effect when the next provider session is constructed. Admin actions check the current observer again at dispatch.
