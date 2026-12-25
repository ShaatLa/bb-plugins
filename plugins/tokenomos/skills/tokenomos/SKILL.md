---
name: tokenomos
description: Read token usage and API-equivalent cost of BB threads (spend by provider and model, savings estimates, provider limit pace and heavy-model share) with the tokenomos CLI, explain the long-running session alert and read its journal, and call the costs.sum, costs.threads, limits.get, limits.room.v2, limits.preferred.v1 and limits.forecast.v1 RPCs from other plugins.
---

# Tokenomos

Tokenomos counts tokens and API-equivalent spend across BB threads: what the same tokens would cost at API list prices. It is not a bill. Use money figures to compare threads, models and periods, not to report what the user paid.

## When to use it

- The user asks what a period cost, which model used their limit, or what compaction or local models saved: run `bb tokenomos summary`.
- You coordinate work across providers, or the user asks whether a limit will last or whether heavy models are overused: run `bb tokenomos limits`. To pick the provider for new work now, run `bb tokenomos preferred`.
- Numbers look wrong or stale, or you need to know which source covers a thread: run `bb tokenomos status`.
- The user got a long-running session notification, or asks which sessions ran too long or why one was or was not signaled: run `bb tokenomos alerts`.
- Another plugin needs the cost of some threads: call `costs.sum` or `costs.threads`.

## CLI

```sh
bb tokenomos wake-cost <threadId> [--json]
bb tokenomos status [--json]
bb tokenomos summary [--range day|week|month|3m] [--json]
bb tokenomos limits [--json]
bb tokenomos preferred [--host <id>] [--json]
bb tokenomos alerts [--limit <n>] [--json]
```

`status` (plain output):

- First line: `Backfill: <processed>/<total> threads; complete` or `...; history is loading, numbers are incomplete`. While history loads, totals are lower bounds.
- Then `Disk: <bytes> bytes; degraded threads: <n>`, and `Event loop (last minute): p99 <ms> ms; max <ms> ms` when measured.
- Then one line per source (at most 50): `<id>: <rows> rows; <state>; last ingest <ISO time or never>`.
- `state` is `ok`, `degraded` (a fallback or coverage problem is active), `no-data`, or `error` on the `priceOverrides` line when the saved price table is invalid (fix it in the Tokenomos settings).
- `--json`: `{ backfill: { processedThreads, totalThreads, done, startedAt }, sources: [{ id, lastIngestAt, rows, lastError, state }], degradedThreads, disk: { bytes, pages, freePages, rows }, loop?: { p99Ms, maxMs } }`.

`summary` (default range `week`, plain output):

- First line: `<range>: <money>` with the total.
- `Providers:` then one line per provider: `<key>: <money>; <calls> calls`.
- `Models:` then the same per model. An `other:<provider>` row can be followed by up to three indented member lines. Text reserves space for named and Other rows first, then reports omitted members with an `and N more models` line when space allows; overall text is bounded.
- Money format: `$` and four decimals; `?` when the price is unknown; ` (partial)` and ` ~` suffixes as described below.
- `--json`: `{ providers, models }`. Each is a summary result: `{ range, from, to, buckets: [{ start, series }], totals, previous, cacheReadShare, breakdown: [{ key, label, provider, cost, calls, members?: [{ model, cost, calls }] }], compactionSavings, localSavings }`. In `models`, each provider keeps its three costliest models and further models with at least 1% of its known spend, up to ten. The rest is `other:<provider>`, whose `members` contains all folded models, costs and calls.

`limits` (plain output; not tied to a range or project):

- One line per account: `<label> [<providerId>] <plan>: <status>` (`stale, last known data from <time>` when the source did not answer this time; those numbers are kept up to 24 hours), then one line per limit window: percent used, share of the window elapsed, reset time (UTC), then `exhausted until reset`, `runs out <time>` (the limit is projected to end before its reset) or `~<n>% at reset`, then the window's API-equivalent spend, the heavy-model share of that cost, heavy calls of all calls, and `$ per 1%`.
- Last line: the heavy model families (setting `heavyModels`, default `fable, opus, sol, astra, argon`) and the target for their share of the cost (setting `heavyTargetPercent`, default 50; `no target set` when it is 0).
- `--json`: `{ heavyModels, heavyTarget /* fraction, null when off */, accounts: [{ providerId, label, plan, status, message, observedAt, stale?, windows: [{ id, label, kind, model, usedPercent, resetsAt, startsAt, elapsedShare, forecastPercent, runsOutAt, usage: { heavy: { usd, calls }, other: { usd, calls }, heavyShare, usdPerPercent, partial, recentUsdPerHour? } | null }] }] }`. `recentUsdPerHour` is the spend per hour over the last seven days (whole hours), set for windows of a week or longer. With a reading of the previous window, the forecast is that window's pace blended with the burn since the reset (the previous pace weighs as 2 days of observed time); without one, it uses this spend only when it is the account's alone and complete, otherwise the window's own average. Times are epoch ms; a window at 0% with `resetsAt: null` has reset and not started again (the source leaves it out until the next request); `usage` is null when the window length is unknown; `heavyShare` is null for a window scoped to a heavy model (Claude's Fable week).
- Reading it: a window that runs out before its reset needs load moved to another provider; a heavy share above the target means routine work should move to medium and light models (Sonnet, Terra, Haiku, Luna, Flash). The window spend is provider-wide and includes usage outside BB.

`preferred` (plain output): `Preferred: <providerId> (<route>, score <n>)` or `Preferred: none, no provider has confirmed room now.`, then one line per provider in rank order with its state (`ready, score <n>, valid until <time>`, `exhausted, room again <time>` or `unknown (<reasonCode>)`). `--json` is the `limits.preferred.v1` answer.

Cost shape everywhere: `{ usd: number | null, tokens: { freshIn, cacheRead, cacheWrite, output }, estimated: boolean, partial: boolean }`.

## Long-running session alert

Once a minute Tokenomos sends one notification about a session whose current turn has run too long (setting `alertActiveMinutes`, default 90; owner waits are not counted) or whose context is too large (`alertContextTokens`, default 400000; an active session or one called in the last 15 minutes). `0` turns a criterion off; `alertRecipient` `off` journals without sending. `alertTarget` says who is told: `owner` (default, a push notification) or `manager`, the manager set in Work Board for the session's project (a queued message to its session). The owner is told instead when there is no reachable manager, the message is rejected or the long session is the manager's. It takes no action on the session. One session gives one notification while it holds any reason; later reasons are only journaled.

`alerts` (plain output, newest first, `--limit` 1–1000, default 20): `<time> UTC  <threadId>  <title>: turn running <min> min (limit <min>)` or `context <tokens> tokens (limit <tokens>)`, then `; push <pending|sent|failed|off>` (`message` in place of `push` for a manager), for `sent` and `unconfirmed` `to <owner|manager>`, and for `sent` whether this reason was in the notification. `unconfirmed` is a manager message whose outcome is unknown; it is not sent again. `No alerts yet.` when empty. `--json`: an array of `{ at, threadId, title, criterion: "duration"|"context", value, threshold, inPush, episodeId, delivery, recipient, sentTitle, sentBody, error, deliveredAt }`.

## Public RPCs (plugin id `tokenomos`)

Other plugins must use only these six: Tokenomos refuses a plugin caller on any other method with code `forbidden`, and the refusal names them.

- `limits.get` input `{ hostId?: string }` → `{ version: 1, now, accounts: [{ accountId, providerId, label, plan, host, source, sources, status, message, observedAt, stale, windows: [{ key, id, label, kind, model, usedPercent, resetsAt, startsAt, lengthMs, elapsedShare, forecastPercent, pace, runsOutAt, room, forecast: { method, reason, usdPerHour, usdPerPercent }, asOf, stale, seenAt }] }] }`: provider limit windows with pace (`forecastPercent / 100`) and forecast for routing work. `room` is null when the pace is unknown or the reading is stale, never true without evidence; `forecast.reason` says why a forecast is missing. Field semantics are in the plugin README.
- For quota-aware selection, add explicit `hostId` and `roomFor: [{providerId, modelId, familyKey?, route: "direct" | "pooled"}]`. Read the exact echoed query from `roomScores`, use a known score only before `validUntil`, and treat unknown as missing evidence. The score compares remaining quota to remaining window time. Account Pooler still picks pooled accounts. See the quota room contract in the README.
- `limits.room.v2` input `{ hostId, candidates: [{ providerId, modelId, familyKey? }] }` (1 to 32 distinct) → `{ version: 2, hostId, results }`, one per candidate in order: `{ providerId, modelId, familyKey?, route: "direct"|"pooled"|"unknown", state: "ready" (score, observedAt, validUntil) | "exhausted" (observedAt, validUntil, retryAt) | "unknown" (reasonCode) }`. Prefer it for choosing among exact models: `ready` is room on a confirmed route, `exhausted` is every ready or computed-exhausted subscription confirmed used up (`retryAt` is null when the earliest recovery cannot be verified), `unknown` is missing evidence (never treat it as exhausted). Times are epoch ms; use a result only before `validUntil`. A `familyKey` that contradicts the family the model id names is rejected. Account Pooler still picks the account. See the README section `limits.room.v2`.
- `limits.preferred.v1` input `{}` or `{ hostId }` (default: this machine) → `{ version: 1, hostId, now, preferred, providers }`: every provider the host sees, judged as a whole by `limits.room.v2`'s rules on its provider-wide windows, each `{ providerId, route, state, ... }` without `modelId`. Ranked: `ready` by `score` descending (the most quota a reset would waste first), then `exhausted` by `retryAt`, then `unknown`. `preferred` is the first `ready` result or null. Use `limits.room.v2` instead when you must choose among exact models.
- `limits.forecast.v1` input `{}` or `{ hostId }` (default: this machine) → `{ version: 1, hostId, now }` plus either `{ state: "known", forecastPercent, measuredAt, subscriptions: [{ accountId, providerId, label, size, forecastPercent, resetsAt }], shares, usualShares }` or `{ state: "unknown", reasonCode, accounts: [{ accountId, label }] }`. `forecastPercent` is the percent of all the machine's weekly subscription quota used by each window's reset at the current pace, weighted by plan size; five-hour and model windows do not enter. `reasonCode`: `no_subscriptions`, `collection_failed`, `not_fresh`, `too_early`, `plan_size_unknown` (set the setting `planMultipliers`, by plan or provider id). `shares` is `{ state: "known", period, projects: [{ projectId, percent }], outsidePercent, partial }` over the last seven days of recorded spend (approximate), or `{ state: "unknown", reasonCode: "no_spend"|"backfill_running" }`. `usualShares` has the same shape over the 28 days before those seven (from the first recorded hour when history is shorter; `period.to` excluded), the share each project usually takes; its `reasonCode` can also be `no_history`. Never treat unknown as a low number.

The two cost RPCs are tagged `usage` and accept 1 to 2000 thread IDs (2000 spans in the time-window form); one call dedupes shared threads and descendants, so send a whole set (an epic) in one call rather than summing per-item results.

- `costs.sum` input `{ threadIds: string[], includeDescendants: boolean }` → `{ priceVersion, cost: Cost, threadCount, updatedAt }`. `cost` is the deduplicated sum.
- `costs.sum` also accepts `{ spans: { threadId, from, to: number | null }[], includeDescendants }` to count only calls made while each thread was inside its time windows (epoch ms; `to: null` means now). Overlapping spans are merged, a descendant uses the union of its roots' spans, and `threadCount` counts threads with at least one counted call. Hours cut by a span edge are exact for the last 30 days and whole-hour estimates (`estimated: true`) before that.
- Both `costs.sum` forms take `breakdown: true` to add `threads: { threadId, title, model, cost }[]` (one row per counted thread, descendants included, summing to `cost`; `model` is the thread's top model by usd) and `models: { provider, model, cost, calls }[]`, both sorted by usd descending.
- `costs.threads` same input → `{ priceVersion, threads: [{ threadId, own: Cost, total: Cost, descendantCount, updatedAt }] }`. `total` includes descendants when `includeDescendants` is true.

Unknown thread IDs are skipped and make the result `partial`.

Call them fail-soft through the SDK, with a timeout, and hide the cost on any error:

```ts
const sum = await sdk.plugins.callRpc({
  pluginId: "tokenomos",
  method: "costs.sum",
  input: { threadIds, includeDescendants: true },
  outputSchema, // your own zod schema for the result
  signal: AbortSignal.timeout(3000),
}).catch(() => null);
// null: plugin missing, timeout or error. Hide the figure; never show 0.
```

Work Board calls `costs.sum` for a task's Cost section. Agent Hub calls `costs.threads` with `includeDescendants` for the cost label of the open chat: the session itself plus its sub-sessions.

The other methods (`summary`, `limits`, `topThreads`, `compactions`, `projects`, `status`, `watchlist`, `wakeCost`, `prices`, `setPriceOverride`, `prune`, `config.*`) belong to the Tokenomos page and CLI, change without notice, and refuse plugin callers. For a period's spend from another plugin, call `costs.sum` with `spans` and `breakdown: true`; an agent runs `bb tokenomos summary --json`.

## What "partial" and "estimated" mean

- `partial: true`: something is missing from the number. Causes: unknown model or tier, unknown thread IDs, gaps recovered from BB events, a degraded thread, or compaction effects that could not be priced. Treat the figure as a lower bound.
- `estimated: true`: the number contains an estimate. Causes: unverified prices (Gemini), totals from the BB-events fallback, or any saving figure. The UI shows it as `~`.
- `usd: null`: the price is unknown. The token counts are still valid.
- Local models cost 0 in spend. Their savings (`localSavings`) are a separate estimate priced against the reference model.
- Antigravity has no usage source in this repository, so its threads show no data until its plugin exposes `usage.list`.
- Tokenomos stores token counts, IDs, timestamps, model names and thread titles. It never stores message text.

## Before waking an idle thread

Before sending work to a thread idle longer than its cache TTL, run `bb tokenomos wake-cost <threadId> --json`. If `cacheLikelyExpired` is true and `coldCostUsd` exceeds $0.50, a fresh child thread is cheaper: start one if you may start threads, otherwise give the user the cold cost and let them choose. Unknown context or cost is not zero. An assumed TTL and its expiry prediction are estimates. An unknown thread id fails with `not_found` and names the fix; `contextTokens: null` means the thread exists but its context is unknown.

## Delivery economics

Run `bb tokenomos delivery-economics --project TRACKER_ID --from ISO --to ISO --json` for an elapsed period and its predecessor. `TRACKER_ID` is the Work Board tracker, not the linked bb project. Other plugins can call public `delivery.economics.v1` with `{ projectId, from, to }`. The answer includes card and PR costs, role statistics, quality, project spend and coordination. Respect coverage, `partial`, `estimated` and null amounts. Manager intervals take precedence over card sessions and coordination. Work Board omits cards that never left Backlog or Todo; other session spend on them is coordination. Older Work Board versions without manager history retain the previous allocation.

`cardTime.shares` (`work`, `ownerWait`, `pause`, `other`; fractions of a closed task's cycle, equal task weights, `samples` tasks) and `cards[].timeSplit` (the same parts in ms) never overlap. `other` is time with no recorded cause, CI waits and unrecorded work included; do not call it idle. `prs` and `prSummary` give the merged PRs' open-to-merge time, size, CI build time (machine wait included), machine wait and reruns. `null` is unknown, not zero; `ciPartial` and `partial` mean the value may be incomplete.

Each period also has `losses` and `models` (both `null`/empty for a period before the first recorded hour; `delivery-export` puts them in `manifest.json`). `losses.canceled` is the whole-life cost of tasks canceled in the period. `losses.failed` is what card sessions in `error` now, which failed in the period, spent on their last card, without what the canceled amount already holds; it is `null` when bb did not return thread states. `usd: null` is unknown, not zero. `models` compares executor, code review, plan review and critic: `sessions`, median cost and work time, and for the executor the share of reviewed Done tasks whose first code review approved. A conclusion needs 10 sessions (executor: also 10 reviewed tasks); below that the values are `null` and you say there is not enough data. Never quote a model's price without its session count and quality, and say that harder cards more often go to stronger models.

Use `delivery-economics` for built-in card, PR, role and quality aggregates. Use `delivery-export` for custom cohorts, joins and comparisons:

```sh
bb tokenomos delivery-export --project TRACKER_ID --from 2026-01-01T00:00:00Z --to 2026-01-08T00:00:00Z --out /absolute/export
node --experimental-strip-types /absolute/export/example.ts
```

Run both on the Tokenomos host with Node 22. The directory must be new and its parent must exist. `manifest.json` is written last; if it is absent, use a fresh path. The example prints only the summary of cards with three recorded code verdicts. For another question, write and run a local script using `types.d.ts`, and return only its summary with the manifest coverage and cost flags.

Join cards to sessions by `key`/`cardKey`, PRs by `cardKeys`, and spend to sessions by `threadId` and overlapping spans. Use `managers.jsonl` to allocate manager intervals before card sessions; a null start means its start is unknown and a null thread identifies an unknown manager. Session spans and spend are clipped to the window; raw events are counted once per matching role and overlapping spans of the same session and role are merged before calculating each hourly overlap. Hourly fractions are estimates. Card economics is whole-card cost for the report cohort, not window spend; null economics means the card is relevant but outside that cohort. Spend includes unmatched coordination. The export contains no message, plan or comment text. Check coverage, unknown prices and estimated flags before comparing results.
