# Idle Compact

Compacts idle threads on providers that support compaction when their context reaches
100,000 tokens or 85% of the model's window. It also compacts a thread over its
[limit](#limit-before-the-next-message) (a window share or a token count), or
[after a failure](#after-a-failure), before its next message.

Codex checks after 25 minutes idle and skips timers delayed past 29 minutes. That leaves
a margin before the 30-minute default cache lifetime on newer OpenAI API models. Claude
Code keeps its 50-minute check and 57-minute deadline for the one-hour cache policy. Other
providers use the same 50/57-minute schedule as a fallback. These intervals are scheduling
estimates. Cache retention varies by model and account, and a long turn still counts
towards the provider's cache lifetime.

- Starts a timer when a thread goes idle; going active, failing or being archived cancels it.
- At the timer it compacts a still-idle, non-exempt thread at or above the minimum context
  or at 85% of its window. The limit before the next message does not affect this check.
  It logs a skip if its provider refuses compaction.
- Timers survive a plugin restart: the idle start time is kept in plugin storage.
- Like the former auto-compact plugin, it also compacts any thread (any provider) over its
  limit, by default 80% of the model's window, so its next turn does not run into the
  provider's own limit mid-turn. Keep exempts it too.
  - A thread that fails is compacted before its next message too; see
    [After a failure](#after-a-failure).
  - A thread that goes idle over its limit is compacted just before its next message: the
    `message.dispatch` hook holds the message, the compaction runs, and the message then
    runs on the compacted context. If no message comes, only the scheduled idle
    check can compact it, by its own criteria (the minimum context or 85% of the window). A
    thread archived first is never compacted, so a parent can read a child's final report (`bb thread output`,
    which a compaction empties) and archive it without that cost.
  - The log records the decision at the stop and a compaction dropped by an archive or a
    turn started without passing the hook (Send now). The mark lives in memory: after a
    plugin restart such a thread gets only the scheduled idle check.
- The stop that ends a compaction this plugin started runs no checks, so a thread still
  over the limit after compaction waits for a real turn before the next one.
- Settings: on/off and the minimum context in tokens for idle threads, plus the
  [limit before the next message](#limit-before-the-next-message).
- `bb idle-compact status` lists the pending idle checks and the full or failed threads
  waiting for their next message. Its JSON `idleMinutes` field reports the default
  interval. The `pending` timestamps use the schedule for each thread.
- A Compact button in the open thread's header compacts that thread now, on any provider,
  whatever the settings, context size or keep. It is enabled only while the thread is idle
  or failed, since bb compacts nothing else; the stop ending that compaction runs no checks.

## Limit before the next message

One limit decides when a thread that goes idle is compacted before its next message: a unit
and a number. The number of each unit is kept, so switching the unit and back keeps it.

- **% of window** (`percent`, default): at or above `thresholdPercent` of the model's window
  (1–100, default 80).
- **Tokens** (`tokens`): above `thresholdTokens` (default 250,000), and also at 85% of the
  window, for models with a small one. The 85% is fixed. Over both limits, the one that is
  lower in tokens is named.
- **Off** (`off`): nothing compacts before a message, a failed thread's next message included.
  Idle checks still run.

A change applies to the next message of a thread that is already idle. A thread whose context
stays over the limit after compaction is compacted again after its next real turn.

There is one common limit, and a project can have its own unit, number or both. Both are on
the plugin's settings page under **Active threads**, which lists only the projects that have
their own. From the command line, each field is read and changed on its own: without
`--project` it is the common value, with it the project's. `default` removes the stored value,
so a project returns to the common one.

```
bb idle-compact config get [metric|thresholdTokens|thresholdPercent] [--project proj_example]
bb idle-compact config set metric tokens
bb idle-compact config set thresholdTokens 250000 --project proj_example
bb idle-compact config set thresholdPercent default --project proj_example
```

Other plugins use the RPC methods `config.get { projectId?, key? }` and
`config.set { projectId?, key, value }`; a `null` value removes the stored one.

On the first load after an upgrade from 0.11.0 the values of the old plugin settings and the
projects' own values are carried over, and the plugin reloads once so the old fields leave the
settings page. A window share that was off becomes `off` wherever the metric was `percent`.
Before going back to 0.11.0, set such an `off` project override back to `percent`
(`bb idle-compact config set metric percent --project <id>`): 0.11.0 reads any metric other
than `percent` as the token limit, so it could start compacting that project by tokens.

The plugin log names what fired (`260000 tokens > 250000` or `85.2% of the window`), and
so does the `metric` field of a `threshold` entry in the [compaction log](#compaction-log).

## After a failure

After a failure, Idle Compact checks the thread on its next eligible dispatch. It compacts
before that turn when the context has reached the configured minimum and the provider has
been idle for its configured delay. A thread at 85% of its window qualifies at any age and
size. With the limit `off`, nothing is compacted. The next dispatch can be an automatic
retry, a manual retry, or another message.

- The idle age starts at the last confirmed provider turn. Pool 429s and failed compactions
  leave that time intact. The mark survives a plugin restart, and `bb idle-compact status`
  lists it. The plugin checks the age when the message would run, including time spent
  waiting in the queue. It needs a known context reading and age for this path.
- The `message.dispatch` hook compacts the marked thread while it holds the message, and
  answers once bb has accepted the compaction. The message then waits in bb's queue until
  the compaction's turn ends, and runs on the compacted context.
- The hook waits up to 2 s for marking in progress, within its 9.5 s response budget.
  If marking takes longer, the hook logs a warning and lets that message proceed.
- Work Board, Agent Hub, Slots, CI Dashboard, and Process Journal notices leave the mark available when the attempted
  dispatch comes entirely from one of those plugins, carries no retry input, and
  targets a thread in error with a live retry listed in its queue. A due
  row still counts. bb keeps claimed rows out of that listing and protects them from
  supersession during the claim.
- If that queue read fails or takes longer than 1 s, the notice stays visibly queued
  for verification, with a fresh check every 60 s. The wait survives restart and can
  continue as long as the queue is unreadable. A successful read with no booked retry
  takes the ordinary compaction path. A thread that changes state during the read
  gets a fresh check after 1 s. The five-minute hold applies to an in-progress
  compaction. While verification waits, Idle Compact warns at most every five
  minutes. To cancel a queued message, use `bb thread queue delete <threadId> <messageId>`.
- Agent Hub drafts follow ordinary failure-compaction rules. A compaction triggered
  by an eligible draft can supersede an already booked retry. The queue's **Send now**
  action bypasses dispatch hooks.
- A retry is held the same way. bb leaves alone the queued messages the hook is deciding
  about, but a compaction it accepts after the hook has answered supersedes a waiting
  retry. So the hook answers at 9.5 s, inside bb's 10 s limit for a hook, and a compaction
  accepted later than that can drop the retry (accepting one has taken under a second). The
  plugin then re-sends nothing: it logs a warning, and the thread does not resume on its
  own.
- A refused compaction or failed compaction turn releases the message. If the provider
  reports a rate limit, the original mark remains available for a later eligible
  dispatch.
- When a Claude Code failure compaction reports an Account Pooler 429 with a known
  next-available time, an eligible message waits in the queue until that time. The
  plugin keeps the failure mark across reloads. A booked retry gets the next
  compaction attempt even when ordinary messages wake first, and retains its
  place for up to five minutes after the compaction ends so it can run on the
  compacted context. If the retry is
  canceled or has not been claimed within five minutes after the pool reset,
  the next eligible message attempts compaction before sending.
- The compaction hold ends 5 minutes after it began even if the compaction has not ended; the message
  then waits behind that turn as any message does. The plugin never stops its own
  compaction: bb would record a manual stop and pause the thread's queue.
- A completed compaction, a terminal compaction error, keep, archive and delete clear the
  mark. A message sent with Send now bypasses the hook, and the mark stays for the next.
- Claude Code, Codex and Pi can compact; for ACP it depends on the agent. bb refuses the
  others (Antigravity, local models), and the message runs at once.
- A plugin restart during the compact call keeps the message waiting until the compaction
  ends or the 5 minutes pass, and checks the retry then. Only a call that bb accepts later
  than that, after the plugin process restarted, can drop a retry without a warning.

The log lines, in their usual order: `failed; will compact before its next message`,
`compaction after its failure accepted; its retry|message waits until it ends, at most 5
min`, then `its compaction turn ended` or `its compaction turn failed; releasing what waited
on it`. Others: `failed; skipped: …`, `the compact call has not returned after 9.5 s`,
`compaction after its failure refused: …` (warning), `released what waited on its
compaction after 5 min`, and `its held retry … is superseded|gone after its compaction was
accepted` (warning).

## Compact from other plugins

Other plugins call these through `bb.sdk.plugins.callRpc` (plugin `idle-compact`, from 0.4.0):

```
compact { threadId, queue?: boolean } -> { ok: true, queued?: true }
cancelQueuedCompact { threadId } -> { ok: true }
compactState { threadId } -> { queued: boolean, running: boolean }
```

- `compact` compacts the thread now, like the header button, and is logged as `manual`.
  Without `queue` a thread in a turn is refused, as bb refuses it.
- With `queue: true` a thread in a turn gets the compaction at its next stop (idle or
  failed) instead, and the call returns `queued: true`. A repeat call is a no-op, and so is a
  call while a compaction this plugin dispatched is already accepted (`ok` without
  `queued`). The request survives a plugin restart and runs at most once: bb has no
  acceptance the plugin could read back after a restart, so the request is taken off just
  before the compact call (and put back if bb refuses it). A restart in that moment loses
  the request rather than compacting twice.
- After a restart, a compaction the previous instance dispatched that is still running
  keeps the thread's next turn waiting until it stops.
- Until that compaction's own turn ends, a message that would start the thread's next turn
  waits in bb's queue (through the `message.dispatch` hook, shown as "Idle Compact is
  compacting the context first"), so it runs on the compacted context. A steer into the
  running turn is not held. Send now on the waiting message bypasses the wait, as bb
  intends; the compaction then waits for the stop after that turn.
- A refusal other than "not idle" (a provider that cannot compact, for one) drops the
  request and releases the waiting message.
- `cancelQueuedCompact` drops a queued request and releases what waited on it.
- `compactState.running` is true from the dispatch of any compaction this plugin made until
  its turn ends. Poll it; there is no change notification.

## Limitation

bb has no conditional compaction. The server checks that the thread is idle and then
dispatches the compaction a few awaits later without checking again. Anything that
starts a turn in that moment still goes through alongside the compaction:

- A message, queued message or agent message that arrives while a check runs. The
  limit check runs the moment a thread goes idle; the other runs
  at the provider's idle deadline. A restart can shift it within the allowed delay.
- A second compaction after a plugin reload. The reload does not cancel a call the old
  instance already sent, and the new instance can check the same thread and send another
  before the first dispatch lands. The plugin's one-call-per-thread guard holds only
  within one plugin instance.

The same holds for `bb thread compact`. The plugin re-checks the idle period right before
its call, so the window stays at that server-side moment; closing it needs a conditional
dispatch in bb.

## Compaction log

Other plugins can read the compactions this plugin made through the RPC method
`compactions.list` (`bb.sdk.plugins.callRpc`, plugin `idle-compact`). It is read-only;
Idle Compact works the same whether anything reads it.

```
input:  { since?: number /* ms, exclusive */, after?: string /* nextCursor */, limit?: number /* 1–500, default 100 */ }
output: { items: { id, threadId, at, trigger: "idle" | "threshold" | "manual" | "failure", usedTokensBefore: number | null, contextWindow: number | null, metric?: "percent" | "tokens" }[], nextCursor?: string }
```

- An entry means the server accepted the compaction, and is written then (`at`, ms). A
  refused call writes none; an accepted compaction whose turn later fails stays listed, and
  the plugin log has the outcome. Compactions started by anything else are not logged.
- `trigger` is `idle` for the scheduled idle check, `threshold` for compacting a thread over its limit
  before the next message (`metric` says whether the window share or the token number
  fired), `failure` for compacting a failed thread before its next
  message, and `manual` for the header button and other plugins' requests.
  `usedTokensBefore` is null only for `manual` and `failure`, when bb does not know the
  context size. The size after compaction is not known
  here; read it from the thread.
- Items are in log order, which is time order unless the clock moved back. `at` is the
  real acceptance time; `id` is unique and stable across reloads, and a new entry always
  sorts after every entry already readable, so paging with `after` never skips one.
  Within one plugin instance only: a compaction that resolves after a reload is logged by
  the old instance and can land behind the new one's entries.
- Entries whose `at` is more than 30 days old by the current clock are not returned, and
  are deleted, at most 20 per new entry. The log holds one entry per compaction for 30
  days: 10 threads compacting twice an hour around the clock is about 14,400 entries.
  Each read and write lists them all.

## Commands

```
bb idle-compact status [--json]
bb idle-compact keep [thread-id]      # exempt a thread
bb idle-compact release [thread-id]   # undo keep
bb idle-compact config get|set ... [--project <id>]   # see Limit before the next message
```

Keep exempts a thread from every automatic compaction (while idle, before the next message,
after a failure). It does not stop the Compact buttons, `bb thread compact`, or the
provider's own compaction at the window limit. Without an id, both commands act on the
current thread; an unknown id is refused. A keep set from a thread can be released only from
that thread or a terminal (`bb idle-compact release thr_example`).

## Measuring

```
python3 scripts/measure.py --hours 48
```

Reads `~/.claude/projects` transcripts and reports, per context band, idle gaps over 55
minutes, how many woke, the cache written by the first turn after waking, and how many
gaps contained a compaction.

## Development

```
npm install
npm run typecheck
npm test
npm run build
```
