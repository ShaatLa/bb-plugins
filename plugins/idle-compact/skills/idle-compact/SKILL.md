---
name: idle-compact
description: "Explain or control Idle Compact: automatic compaction of Claude Code threads idle for 50 minutes, of nearly full threads on any provider, and of a failed thread before its next message; exempt a thread that must keep its full context."
---

Idle Compact compacts a Claude Code thread after 50 minutes idle when its context is
100k tokens or more (the minimum is a plugin setting). It runs while Claude's one-hour
prompt cache is still warm, so the next wake rewrites only the summary instead of the
whole context. A thread found idle longer than 57 minutes (for example after the machine
slept) is left alone, because by then compacting costs as much as waking it.

It also compacts a thread on any provider whose context is at 80% of the model's window
or more (the share is a setting, 70–95% or off), as the former auto-compact plugin did:
just before its next message, which waits for the compaction and then runs on the
compacted context, or after 50 minutes idle if no message comes. A full thread archived before its next message is never compacted, so a parent can
still read a child's final report with `bb thread output` (a compaction empties it). A
failed compaction is not retried until the context changes.

A thread that fails, for any reason and on any provider that can compact, is compacted
when it comes back, before its first message runs: provider-retry's retry, bb's resume
after a restart, `bb thread retry`, or any message. Nothing is compacted at the failure
itself. Only a thread known to be below the minimum (and below the share) is skipped; a
size of 0 or unknown counts as large. The message waits for the compaction, at most 5
minutes; a refused compaction lets it run at once. A retry survives only if bb accepts the
compaction within 9.5 s (it has taken under a second); a slower acceptance can drop the
retry, and the log then has a warning that the thread may not resume on its own. Resume it
by hand then.

Work Board, Agent Hub, and Slots notices leave the mark available when the attempted
dispatch comes entirely from one of those plugins, carries no retry input, and
targets a thread in error with a live retry listed in its queue.
If bb cannot read the queue, the message stays visibly queued for verification with a
fresh check every 60 s, including after a restart. A successful read with no booked retry
takes the ordinary compaction path. A thread that changes state during the read gets a
fresh check after 1 s. The five-minute deadline applies to an in-progress compaction.
Agent Hub drafts and other notices stay eligible for ordinary compaction, which can
supersede a booked retry. The queue's **Send now** action bypasses dispatch hooks.
A rate-limited compaction keeps the mark and releases the message.

The Compact button in the open thread's header compacts that thread now, on any
provider and regardless of the settings or keep; it is enabled only while the thread is
idle or failed. Other plugins (Agent Hub) can also queue a compaction during a turn: it runs
when the thread stops, before its next message. Agents compact a thread with `bb thread
compact` instead.

Commands:
- `bb idle-compact status [--json]`: settings, threads due for compaction and when, full
  and failed threads waiting for their next message, and kept threads.
- `bb idle-compact keep [thread-id]`: exempt the thread from every automatic compaction
  (the 50-minute check, the full-thread compaction before its next message, and the one
  after a failure). Without an id it marks the current thread. Use it for a thread whose
  exact earlier wording matters more than cost, for example an executor spawned for one
  task: `bb idle-compact keep thr_example`. Keep does not stop the Compact buttons,
  `bb thread compact`, or the provider's own compaction at the window limit.
- `bb idle-compact release [thread-id]`: undo keep, for example `bb idle-compact release
  thr_example`. A keep set from a thread is released only from that thread; from any other
  thread the command is refused. A keep set from a terminal, or before 0.5.2, can be
  released from any thread. If the owner wants a keep released, they run the command in a
  terminal. This guards against accidental releases. It is not access control.

Compaction keeps Claude Code's summary of the conversation. Durable notes belong in Work
Board cards or thread storage, not only in the conversation.

Each check is logged in `~/.bb/plugins/idle-compact/logs/plugin.log`.
`scripts/measure.py` in the plugin reports idle gaps, wake rates and cache rewrites from
Claude transcripts, to compare before and after.
