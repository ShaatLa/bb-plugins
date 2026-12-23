---
name: idle-compact
description: "Explain or control Idle Compact: automatic compaction of idle threads on supported providers, of threads over their limit on any provider, and of a failed thread before its next message; exempt a thread that must keep its full context."
---

Idle Compact compacts threads on supported providers after 25 minutes idle for Codex or
50 minutes for other providers when their context reaches the configured minimum
(100,000 tokens by default) or 85% of the window. It skips delayed idle checks after 29 minutes for Codex
and 57 minutes for other providers. These schedules use typical cache lifetimes as
guidance.

One limit decides which threads, on any provider, are compacted before their next message,
as the former auto-compact plugin did: the message waits for the compaction and then runs on
the compacted context. If no message comes, only the idle check can compact the thread, by its own criteria (below). A
thread over its limit that is archived before its next message is never compacted, so a
parent can still read a child's final report with `bb thread output` (a compaction empties
it). A failed compaction is not retried until the context changes.

The limit is a `metric` and a number kept for each unit: `percent` (default, at or above
`thresholdPercent`, 80 by default), `tokens` (above `thresholdTokens`, 250,000 by default,
and also at 85% of the window) or `off` (nothing compacts before a message, after a failure
included). Idle checks do not use it: they compact at the minimum context or at 85% of the
window. There is a common limit, and a project can have its own unit, number or both: see
`config` below. The log and `compactions.list` (`metric`) say which one fired.

After a failure, the next eligible message waits for compaction when the thread has reached
both its provider's idle delay and the configured minimum context size. A thread at 85% of
its window qualifies at any age and size. Age counts from the last confirmed provider
turn. Pool 429s and failed compactions leave that time intact. A message waits up to five
minutes for an in-progress compaction. A retry survives only if bb accepts the compaction
within 9.5 s. A slower acceptance can drop the retry, which Idle Compact logs so it can be
resumed manually.

Work Board, Agent Hub, Slots, CI Dashboard, and Process Journal notices leave the mark available when the attempted
dispatch comes entirely from one of those plugins, carries no retry input, and
targets a thread in error with a live retry listed in its queue.
If bb cannot read the queue, the message stays visibly queued for verification with a
fresh check every 60 s, including after a restart. A successful read with no booked retry
takes the ordinary compaction path. A thread that changes state during the read gets a
fresh check after 1 s. The five-minute deadline applies to an in-progress compaction.
Agent Hub drafts and other notices stay eligible for ordinary compaction, which can
supersede a booked retry. The queue's **Send now** action bypasses dispatch hooks.
When Claude Code's failure compaction reports an Account Pooler 429 with a known reset,
Idle Compact holds ordinary messages so the booked retry can claim the next compaction
attempt after that time and run on the compacted context first. If the retry is canceled or remains unclaimed five minutes
past the reset, the next eligible message attempts compaction. Other rate-limit failures can release the message and leave the mark for a
later eligible dispatch.

The Compact button in the open thread's header compacts that thread now, on any
provider and regardless of the settings or keep; it is enabled only while the thread is
idle or failed. Other plugins (Agent Hub) can also queue a compaction during a turn: it runs
when the thread stops, before its next message. Agents compact a thread with `bb thread
compact` instead.

Commands:
- `bb idle-compact config get [metric|thresholdTokens|thresholdPercent] [--project <id>]` and
  `bb idle-compact config set <key> <value|default> [--project <id>]`: one field per call, the
  common value without `--project`, a project's own with it, for example `bb idle-compact
  config set metric tokens --project proj_example`. `default` removes the stored value, so a
  project returns to the common one. Also on the plugin's settings page under Active threads.
- `bb idle-compact status [--json]`: settings, threads due for compaction and when, full
  and failed threads waiting for their next message, and kept threads.
- `bb idle-compact keep [thread-id]`: exempt the thread from every automatic compaction
  (the idle check, the one over the limit before its next message, and the one
  after a failure). Without an id it marks the current thread. Use it for a thread whose
  exact earlier wording matters more than cost, for example an executor spawned for one
  task: `bb idle-compact keep thr_example`. Keep does not stop the Compact buttons,
  `bb thread compact`, or the provider's own compaction at the window limit.
- `bb idle-compact release [thread-id]`: undo keep, for example `bb idle-compact release
  thr_example`. A keep set from a thread is released only from that thread; from any other
  thread the command is refused. A keep set from a terminal, or before 0.5.2, can be
  released from any thread. If the owner wants a keep released, they run the command in a
  terminal. This guards against accidental releases. It is not access control.

Compaction keeps the provider's summary of the conversation. Durable notes belong in Work
Board cards or thread storage, not only in the conversation.

Each check is logged in `~/.bb/plugins/idle-compact/logs/plugin.log`.
`scripts/measure.py` in the plugin reports idle gaps, wake rates and cache rewrites from
Claude transcripts, to compare before and after.
