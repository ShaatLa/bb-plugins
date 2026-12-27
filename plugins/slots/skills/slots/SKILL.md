---
name: slots
description: "Request local resource leases for full test suites, race-detector or fuzz runs, database or service containers, headless-browser jobs, large builds, or local LLM inference, and a port for a long-lived preview or dev server."
---

Small or focused runs — a single package's unit tests, typecheck, lint, a quick
build — that finish in a minute or two on a few cores do not need a slot.
Request one for work that saturates many cores or lots of memory for several minutes.

Run heavy work through the foreground wrapper:

```sh
sh -c "$(bb slots wrapper)" slots-run --est 20m --job "..." -- <command>
```

By default the project placement setting decides whether portable heavy work may
run on another configured machine. `--anywhere` permits placement there.
`--spill` and `--spill auto` are aliases of `--anywhere`.
Set the native `preferHost` setting to a configured host ID to try it first for portable heavy runs.
For heavy jobs, `--local --local-reason <reason>` keeps the run here with
`canvas-replay` (unchanged replay requiring a local lease) or
`same-machine-timing` (same-machine timing comparison), or `owner-preview`
(localhost product-preview preflight). With a missing or unknown reason, the project
policy applies and Slots logs a diagnostic. Run portable suites, type checks,
and builds with the default policy.
Use `--needs go,docker,chrome,playwright,node,bun` to require installed tools.
A run is refused at once when no machine its placement allows lists them in
`machineTools` (a run kept here or `--target-host`: that one machine): fix the
list or the tools you ask for.
Use `--check-docker-clock` for jobs comparing the remote host's clock with
Docker. The entire measured range must fit within ±20 ms by default (skew within the limit is not zero)
(`bb slots config get dockerClockSkewLimitMs`). The operator prepares
`debian:bookworm-slim` with a one-time `docker pull` in the remote host's
local Docker context. The probe uses Perl `Time::HiRes` and the cached image.
When the range is out and the remote engine is Colima, slots-run steps that
VM's clock once by the measured offset and checks again (`dockerClockResync`,
on by default); only the manager may clear a stuck machine with
`bb slots clock release --host <id> --reason "..."`. A result that stays out of
range or unknown runs the command under a local lease, with the reason and
`slots-run: placement=local` on stderr. An accepted local override skips the check.
Add `--git` for remote commands that read Git HEAD, status or diffs against
HEAD. The mirror gets a detached checkout with the history reachable from HEAD,
the source origin/main when present, the local index and working files. A
shallow source keeps its shallow boundary and prints a warning. If the snapshot cannot
be copied or validated, the wrapper retries locally before starting the command.
For any `--git` command that runs locally, stderr includes
`slots-run: placement=local`.

During remote startup, do not write non-ignored files in the worktree; keep temporary results in an ignored folder or outside it. The wrapper retries a changing snapshot twice, then stops before upload. The mirror honors committed `.gitignore`, `.git/info/exclude`, and global excludes. Git verification names the failed check and prints differing status paths to stderr.

A remote command has no interactive terminal. `GIT_PAGER=cat` and `PAGER=cat` are defaults when unset. A command that requests a terminal anyway (a prompt, editor or its own pager) can still stop, and the runner does not end it automatically. On the remote machine, find the stopped process group with `ps` (state `T`) and send SIGKILL to the group, for example `kill -KILL -- -<pgid>`. The run then returns its files, releases the mirror and closes the lease with a signal-derived exit status. Canceling a remote run ends every process of its command; while one survives, the next run of the worktree on that machine waits for the work mirror and `bb slots orphans` reports it.

Parallel remote runs need separate worktrees: runs from one worktree share one mirror and run one at a time. A waiting run says so on stderr and in `bb slots status`; it is queued, not hung, and the wait is not part of its transfer budget.

A remote run copies the worktree and returns output and exit code, and the files
the command created or changed come back into your worktree (ignored directories
included), so reports, screenshots, coverage and build output need no `--local`.

`bb slots cpu [--host <id>] [--since 1h] [--summary] [--json]` reads, read only, how busy each machine's whole CPU was each minute
(this Mac and the machines in `remoteHosts`; kept 7 days). Use `busyMaxPct` for "background at most X%" and `busyMinPct` for "load
at least X%"; a record with `flags` (or a missing minute) is unknown, not idle. It is the machine's total, so it includes your own
test: count every overlapping minute whole and take your own processes' CPU from their runs. `--summary` shows the share of valid
records and the count per flag. No processes, commands or uses are recorded.

Slots records where each heavy run went and why (`bb slots status`, `bb slots placement`). A run kept on this Mac for an avoidable reason (`--local`, a plain lease, an output path outside the worktree, a held lease) while the preferred host had room is counted in the manager's daily digest, so drop `--local` and keep outputs inside the worktree for portable work.
For an accepted override reason and executable basename, read `place` events
with `bb slots log --json`. Accepted reasons are excluded from avoidable counts,
minutes and alerts. Retained events without a recorded reason keep their
original classification. Count accepted local reasons with
`localReasonByHost[hostId][reason]` in `bb slots placement --json`.
For runs and slot time per machine and this Mac's avoidable share, one call:
`bb slots placement --summary --since 168h` (add `--json`, `--project` or `--until`);
`local.share` is `null` when nothing ran here or it was not measured.
To see why a run went where it went and how it ended, including a remote failure and
its local retry, run `bb slots explain use-123` with either attempt's use ID. An
`unknown` result does not mean the run hangs or should be repeated.
For one project, add `--project <bb-project-id>` (the exact BB project ID, not a name or
board key): every figure then covers only that project, with the same share taken from
that report. `project.unknown` (`runs`, `slotMs`, `unmeasuredStarts`) counts runs with no
recorded project in the same window; they are not in the project's numbers. A run keeps the
project of its thread from when it was accepted, so older events stay unknown. For a full
project denominator use a window that starts after the release and after all earlier
requests and runs ended, and verify that `project.unknown.runs` is 0 in that report (a thread
without a project can still add unknown runs). An ID BB no longer lists is rejected even if
retained events carry it. `projectId` is in the `place` events of `bb slots log --json`.
A file you edited here during the run is kept and reported (`kept your local
version of: ...`), and a file the command deleted goes to the Trash here only if
you did not change it. Results over 1 GiB (`SLOTS_RUN_RETURN_MAX`) stay on the
other machine and the run says where. The other machine keeps only the uploaded
files plus `node_modules/` between runs, so build caches elsewhere are rebuilt.
Files that did not come back stay in `~/.bb-slots/returns/<attempt>` there for 8 days and the
run prints the path (the README, "Cleanup on the other machine", describes the packed parts, the
deletion record and recovery from the mirror before the next run refreshes it). `--no-sweep` skips the cleanup of other sessions' leftovers for one run
(see the README, "Cleanup on the other machine"); it does not replace an exclusive window.
An unreturned marker means the result was not confirmed returned; files may exist only in the mirror. Do not interrupt a remote run while its result returns. If the run reports `an earlier run from this worktree on this machine left files that exist only in the mirror`, recover them with `bb slots mirror recover --host <machine> --worktree <path> --dry-run`, which changes nothing and shows the files only in the mirror and whether the recovery would be refused (a run holds the mirror, or a writer of the interrupted run cannot be ruled out); then run the same command without `--dry-run`: it saves the files, the markers and the result folder into a verified backup under `~/.bb-slots/recovery/` on that machine, prints its path, and only then removes the markers. `bb slots mirror recover --host <machine> --dry-run` without a worktree lists every unreturned marker on the machine and says which ones block runs. Never delete files in the mirror yourself. Automatic placement runs the command locally; an explicit `--target-host` stops with exit 69.

For ignored input files, pass repeatable `--git --include <path>` with paths
relative to the worktree root. A directory sends its regular files recursively,
including hidden files. Select only the files needed by the command. Includes
are limited to 1,000 files and 64 MiB total and cannot contain symlinks,
Git metadata, nested checkouts or `node_modules`. Secret-like paths are refused
before acquire, including `.env`, `.env.*`, `credentials.json`, `*.pem`, `*.key`
and files under `secrets/`. Ignored paths outside that
selection are not uploaded. The command creates its own ignored output directories.
A read-only input outside the worktree (for example a fixture you exported for the run) can be
carried with `--git --input <path>` when the operator turned `inputTransport` on: put it in
`$BB_THREAD_STORAGE/slots-inputs/`, pass the exact path in the command (the script, an argument or
`--opt=<path>`), and write results inside the worktree. Writes to the copy are discarded with a
warning; the copy is removed after the run. A refused input (secret-like or hidden name, symlink,
outside the export folder, over 1,000 files or 10 MiB, a path inside `sh -c`, `python3 -c`, `node -e` or any longer argument, an output option or an exact path below a declared folder that does not exist yet)
runs locally with its arguments unchanged and says why.
Keep jobs local when they depend on environment variables, ports, local services
or git submodules. Arguments with absolute paths outside the worktree
also force local placement. Use raw `acquire` for interactive holds.

`--est` must carry a unit (`45m`, `2h`); a bare number means minutes. Estimates
above `maxEstimateMinutes` (default 12 h) are refused; the lease of a longer job
stays alive through heartbeats, so give the realistic estimate.

A heavy run with `--est` of 5m or less is short: it takes the next free heavy slot
before longer runs (only `urgent` requests go ahead), without waiting for the good
machine checks, while free memory is enough and the load is under 5/3 of the
machine's limit. Short runs together hold at most all slots but one, so a further
one waits. After 5 minutes a run counts as long. An understated estimate jumps the
queue and delays others, so give the true one. `status` marks short leases and
requests `short`, and `placement` counts short runs and how many overran.

Use `--pool local-model` for LLM inference. That pool checks only free memory,
not CPU load, and is granted on the next reading. After its last use is done the
lease stays with the thread for 90 s, so the next turn's acquire gets it back at
once; `bb slots release <id>` frees it earlier. Each inference device that
local-models registers (for example `M1`, the prefix of an `M1/...` model id)
has its own local-model slot. Without `--device` the first free registered
device is granted, then this Mac; `--device M1` pins that device and
`--device local` pins this Mac. The grant prints the device (`local-model M1`,
no name = this Mac): run your model there, or pin the device you need. To only check whether a device would be granted now, without queueing, run `bb slots local-model-readiness --host <server-host-id> --device <name|local>`; it prints `ready` or `not_ready: <reason>` (`queued_ahead`, `capacity`, `gate_closed`, `heavy_drain`, `manual_grant`, `unknown_device`, `unknown_host`) and exits 0 for both. It books nothing and is a hint: the real lease is still taken by `request` or `acquire`. A holder may reuse its lease for
nested, sequential or concurrent runs without another gate check. Signal the
process group to cancel. `bb slots request --wait` timeout exits 75 and keeps
the request queued until canceled or the thread ends; rerun the same command
to keep waiting. `acquire` / `slots-run` timeout exits 75 and keeps its queue
position for one heartbeat interval (10 minutes by default); rerun within that
time. A Slots reload can also return 75 with the same retry window. `slots-run`
prints the reason to stderr. If a queued use stops being renewed (its waiter ended), or you do not
rerun within that time, the request is
dropped and you get a "Queued request dropped" notice: queue again.
For scripts, `bb slots acquire` returns a use ID; renew with `bb slots heartbeat
--use <id>` and finish with `bb slots done <id>`. Manual request, heartbeat and
release remain available.

The wrapper never calls done before its foreground command exits. Renewal loss
may let the use expire while the command still runs. To cancel, signal the
process group; signals to the wrapper PID alone are not forwarded. Grandchildren
that outlive the command are not covered. Process identity checks are approximate
and PID reuse is not excluded. If the renewal supervisor is stuck during cleanup,
an in-flight heartbeat may outlive it until that heartbeat returns.

To check your own wait or lease, run `bb slots status --mine` (tool: `slots_status` with `{mine: true}`; `--json` for
fields), not the full status. Example line: `queued req-7 · heavy · this Mac · 2 of 5 · 4/4 held · waited 3m · reason
unknown`. It shows only your thread: queued or granted, the machine, the queue position, slots held and open, the stored
reason, owner or holder, mirror waits. The position is per pool queue and does not promise the grant order; the reason
covers only that queue's machine, although a portable run may still go elsewhere. A queued run keeps its place: keep its
waiter running and do not start it again.

On an expiry warning, run `bb slots heartbeat` if still working. Release promptly
with `bb slots release <lease-or-request>` (example: `bb slots release lease-12`); a
granted request ID releases its lease. Without an ID, release works only when your
thread has exactly one lease or request; `--all` releases every lease and cancels
every request of your thread. Do not pass `--thread` inside a thread: any ID other
than your own is refused.
Use `bb slots port` for dev servers. A server that stays up for a long time
(a preview waiting for the owner) takes `--pool service`, not a heavy slot:
`sh -c "$(bb slots wrapper)" slots-run --pool service --job "preview server" --est 12h -- <server command>`,
and inside it `bb slots port` prints `Port <n>`. The lease lives while the server
runs and frees the port when it exits. Heavy work under a `service` lease still
needs a heavy slot. `service` exists only on this Mac. Transfer to a QA child with
`bb slots transfer --to <thread> [--lease <id>]`; child release returns the lease.
A `local-model` transfer sends the child no message, and its return sends you
none: release the lease yourself after the child reports.

Manager commands: `prioritize <req> --priority high|urgent|normal`,
`revoke <lease> --reason "..."`, `grant <req>` (no force),
`capacity --pool heavy 4`. Only the manager or owner runs them; other agents must
not, and ask the manager instead. The admin agent tools refuse a caller that is
not the current observer; the `bb slots` CLI does not check who calls it.
Anyone may inspect `status` and `log --since 2h --limit 100`. V1 supports only
the BB server host.

With no Work Board tracker selected (`observerProjectId` unset), a manager session runs `bb slots observer --self` on start. With one selected, the tracker's current manager is the observer, and that command changes only the fallback thread. The manager (observer) session alone gets the admin tools (`slots_setCapacity`, `slots_grant`, `slots_revoke`, `slots_prioritize`, `slots_observer`, `slots_config`); after becoming observer, start a new turn, and if they are still missing, restart the session. The `bb slots` CLI works meanwhile.

The manager can send one kind of notice to a different thread: `bb slots observer route <event> <thread|none>` (setting `observerEventThreads`, `event=thread_id,...`). A kind without a route goes to the observer; `none` removes a route. `bb slots log` shows each copy as `<event> → <thread> (event-setting|general-observer), sent|failed`. Before installing an older Slots release, clear the routes (`bb slots config unset observerEventThreads`, or `observer route <event> none` for each kind): the older release rejects the key at start. Before installing a release older than 0.51.0, which does not know `observerProjectId`, also run `bb slots config unset observerProjectId`.

Configuration: read and change one key at a time. `bb slots config get <key>`
returns that key only; `bb slots config set <key> <value>` and
`bb slots config unset <key>` (reset to the current machine default) return only
the changed key. `bb slots config` without a key lists every value. Every operation
supports `--json`. Other sessions read settings with `slots_configGet` (optional `key`) or `bb slots config get`. The manager's `slots_config` tool accepts `operation` (`get`, `set`,
`unset`, or `show` to list all), plus `key` and `value`; with a key it returns
`{key, value, default, max?, set}`.
Configuration is plugin-owned; `bb plugin config slots` no longer applies to these settings.
The native Docker health fields (`dockerHealth*`, including `dockerHealthRemote`) are the exception:
read them with `bb plugin config slots` and write them with
`bb plugin config slots set <key> <value>`, for example
`bb plugin config slots set dockerHealthRemote host_example=observe:default`.
`bb slots config` and `slots_config` stay for the settings Slots manages itself.
The optional load watch warns heuristically at checkout level when processes
use many cores without a heavy slot; small runs do not need a slot.

A heavy lease also covers the holder’s child threads; open browser-automation sessions in the family count as activity for idle notices. Transfer is the clean way to assign work.

Status views return the newest 15 non-gate audit events, ordered by time and sequence descending. Disk logs and the 50-event state ring are unchanged.


### Local models and heavy capacity

Configure `deviceHosts` as `device=host_id` entries to link registered model devices to machines. Unmapped devices do not affect heavy capacity. Set `heavyCapacityWithModel` for this Mac and `remoteHostsWithModel` (`host_id=capacity`) for other machines; unset entries follow their ordinary heavy capacity. `bb slots capacity --host <host> --with-model 2` changes one machine's with-model capacity.

A queued model blocks new heavy grants on candidate machines while their device slot is free and existing heavy work drains. Once the model starts, heavy work is capped at the with-model capacity. After `modelHoldMinutes` (default 60) from grant, heavy capacity returns to its ordinary value even if the model is still running. Existing leases are never revoked.

### Free disk space

Every machine's probe carries its free disk space (the volume holding `~/.bb-slots/work`). `diskFreeMinGb` (default 20 whole GB, 0 = off; `bb slots config set diskFreeMinGb 30` or `bb plugin config slots set diskFreeMinGb 30`, the same native setting) is the minimum for every machine. A machine below it is on hold: new heavy work skips it (unpinned work goes elsewhere, a `--target-host` request waits in the queue, a new run on a heavy lease held there waits and then exits 75 as for a Docker health hold), while running work, the local-model and service pools and other machines are unaffected. `gateSamples` fresh readings at or above the minimum lift the hold; a missing or unreadable reading never sets or lifts it, and a machine that sends none (older host entry) is never held. `bb slots status` shows the reading, the minimum and the hold.

The observer gets two notices under the existing `gate-hold` event: Disk space low (once, with the machine, free GB and the minimum) and Disk space recovered (once, when the hold lifts). Slots also frees space itself: at most every 10 minutes a held machine is asked to clear the Slots Go cache and then remove work mirrors, least recently used first, until enough is free; a starting remote run removes old mirrors after preparing its own (`--no-sweep` skips that), taking them early only while `df` shows less free space than the minimum and no Slots Go cache exists. One such pass runs per work folder at a time and the free space is read again under the lock of a mirror right before it is removed. Never removed: a mirror an active run or a legacy lock holds, the mirror of the current run, any mirror with an unreturned marker (old or fresh), or one holding another mounted volume. If `df` cannot be read nothing goes early. Other caches and the temporary folders of runs are outside this.

A remote run sets `GOCACHE` to `~/.bb-slots/work/.gocache` (set your own inside the command to use another); the cache is cleared only while the disk is short and no run holds it, the `disk-reclaim` record shows the free space before and after, and the Go cache of the user and `GOMODCACHE` are never touched. `slots-run --reclaim-disk <bytes>` removes mirrors only.

### Orphan sweep


`bb slots window-check --host <id> [--lease <id>] [--json]` refreshes once and checks the frozen result before or during a window. Exit 0 means clean, 1 means blockers, and 2 means refused. Every lease on the machine blocks, including service and local-model leases. A process-bearing registration blocks with its current verdict and reason. `--lease` excludes only the verified caller's own heavy lease and its currently live uses; ended uses remain in scope. Without `--lease`, even the caller's lease blocks. A note identifies a registration with a confirmed missing proof and no observed processes.

Refusals are considered in this order: request errors (`unknown-host`, `capability-missing`, `not-ready`, `lease-needs-caller`, `lease-not-yours`, `lease-wrong-host`, `lease-not-heavy`); `sweep-busy`; `report-stale` or `probe-failed`; `partial`; then `changed-during-check`. A canceled request is refused as `canceled`. Unchecked rows make the result partial. A failed refresh never gives a clean answer, even when the previous report is recent.

This judges current verdicts from a fresh read: unregistered processes and processes that left no group are invisible. `bb slots orphans` without `--refresh` may be old. Also read `bb slots cpu` as a second signal.

`bb slots orphans --refresh [--host <id>] [--json]` probes now without changing registrations. The normal report can be old: `at` is the last complete trusted stamp, `ageMs` is its age, and `lastRefresh` reports incomplete coverage. Rows mark `source` as fresh or stored and include pending use and lease IDs.

Manual refresh waits up to 20 seconds for the machine's probe lock and reports `sweep busy` if it cannot start. A scheduled sweep waits up to 45 seconds and skips the machine for that tick if it cannot acquire the lock. A round starts no new batch after five seconds; remaining work waits for a later tick. The duration of a round itself is not bounded: a slow host, audit, notification or save can extend it. The refresh RPC answers within 60 seconds. Registration never waits for the probe lock. If the machine's registry is full, the wrapper stops the run before execution with exit code 69. `lastRefresh.current` is false when a newer report stamp has superseded that refresh's coverage.



The refresh uses a current proof when available, otherwise a cached proof or recorded groups. Unconfirmed group members are counted separately. Unregistered processes, processes without a recorded group, and deleted registrations are not visible; the Slots operator can inspect the evidence.

`slots-run` registers each use, local or on another machine, and launches the command in its own process group;
`bb slots orphans` shows, per host, what remains after finished runs. It only reports: nothing is stopped or removed. It
sees the run's own group and groups recorded while their parent was alive; an unrecorded escapee and any unregistered process
never appear, and the same-user proof file is evidence, not an enforcement boundary.

### Docker health

`bb slots status --json` lists `dockerHosts`: this Mac and every machine in `remoteHosts`,
each signal (`files`, `containers`) known or explicitly `unknown` with a reason code. While a
machine's Docker health holds, new heavy work (queued, targeted or ordinary) waits or goes to
another machine; leases already granted continue. `unknown` never means healthy, and a reading
older than two minutes is `expired`.

### Owner away: extra heavy capacity

Every sampler tick (15 s) Slots probes each machine through its host entry: input idle time (`HIDIdleTime`), whether the display is asleep, and media assertions (`pmset -g assertions`). A machine is away after `awayMinutes` (default 10) without keyboard or mouse input, or with its display asleep, and with no media playing: any `coreaudiod` audio context, a "Playing audio" assertion, or any display-sleep assertion except a headless render's "Capturing". A failed or unparsable probe counts as present.

While away, heavy capacity rises to `heavyCapacityAway` on this Mac and `remoteHostsAway` (`host_id=capacity`) on other machines, and the load limit to `loadMaxAway` / `remoteLoadMaxAway`. Only the tick's scheduling pass grants above the ordinary capacity: one slot per machine per tick, on a probe at most 5 s old. A local-model mode wins over away. When the owner returns no new extra slots are granted; running leases continue. Every `used of available` count (panel and `bb slots status`) includes the added slots; while more jobs run than are available because of extra grants, it says so. Unset values add nothing.

Other machines are checked on their probe readings (memory free, load below `remoteLoadMax`, default their core count); without a reading from the last minute (no host entry there, offline, or a failed probe) the machine works as before presence probing: no check and no extra slots, so placement never stops. The panel and `bb slots status` show each machine's mode, e.g. `Away 23 min: 6 slots instead of 4` or `Present: media playing (audio)`.

For a scheduler that launches its own work on each machine,
`bb slots acquire --direct --pool heavy --target-host <host-id>` books the exact host
without fallback. A thread may hold one heavy lease per explicitly selected
host. Use a separate job and heartbeat/completion by use ID for each group.
Do not pass placement or wrapper flags with `--target-host`. This form only
books the resource. Use `slots-run` for routine command execution and file
transfer.

When a scheduler needs the wrapper to deliver and run the command on an exact
host, use `slots-run --target-host <host-id> --git`. It owns the use, logs its
use ID, lease ID and host ID in a grant line on stderr, and keeps the normal
result-return format. An explicit target has no placement fallback. An
unsuccessful `--check-docker-clock` stops the targeted job before execution;
a local target skips the remote clock probe.


Print `bb slots wrapper` for each run. To check a saved copy, compare its
`wrapper_version='…'` line near the top with the installed Slots version.
Slots refuses an invalid or mismatched version in every pool. A saved copy
without a version is refused for heavy runs. For direct heavy CLI acquires,
pass `--direct`. Other pools can acquire directly without that flag because
only heavy runs can be placed remotely.

### Long scripts and launch errors

- Put a long script in a file in the worktree and pass its path, or use `sh -c '<script>'`.
- Slots-generated runner errors show only short plain command names or paths; long or unusual command words are omitted. Shell or C library diagnostics for a local command, whether the file exists or is missing, are not redacted by Slots and may show the command word.

Each `slots-run` command gets `TMPDIR` under `~/.bb-slots/tmp` on its execution machine, removed after the command and any child retaining descriptor 7 exits. A later run sweeps abandoned folders older than 24 hours, excluding active locks, mounts and untrusted roots; `--no-sweep` disables the sweep. The command can override `TMPDIR`; `GOTMPDIR`, `TMP`, `TEMP` and shared caches are unchanged. Daemons that close inherited descriptors can lose sockets in the folder. If setup fails, the original environment is used with `slots-run: per-run temp folder unavailable (setup failed); using the machine temp folder`.

With a card key at the start of your thread title, the test binary of `go test -count=1` shows in the process list as `<KEY>_<package>.test` (its `os.Args[0]` is the path of that named link); runs without `-count=1` are unchanged and keep the result cache.
