# Tokenomos

English | [Русский](README.ru.md)

Tokenomos shows how many tokens and API-equivalent costs BB threads consume, and how much compaction and local models have saved.

All amounts are **API-equivalent**: what those same tokens would cost at public API prices. Since you pay differently under a subscription, treat this number as a measure of volume rather than a bill.

## What the page shows

- **Ranges.** Day (today since midnight, compared with yesterday up to the same time), Week (7 days), Month (30 days), 3 months (13 weeks). Boundaries are calendar-aligned and follow the server time zone.
- **Tiles.** "Spending (API equivalent)" with change vs. the previous period; "Tokens" with cache-read share; "Compaction ~" — estimated savings from compaction; "Local models ~" — estimated savings from local models.
- **Chart and table.** Columns by interval with a tooltip for each segment; a "By provider / By model" toggle. In model view, the three highest-spend models and models with at least 1% of their provider’s known spend are shown separately, up to ten per provider. Other contains the remaining models; its disclosure and the summary JSON `members` field list their costs and calls.
- **Breakdown.** Fresh input, cache read, cache write, output, number of calls, and ~$.
- **Top threads.** 50 per page, with a "More" button. Each thread shows its own ~$ and the ~$ including sub-threads; clicking a thread opens it.
- **Compactions in range.** Thread, time, tokens "before → after", source, and ~ net savings.
- **Provider limits.** Shown when a plugin reports limits over `provider-usage.v1` (the Claude Code, Codex and Antigravity providers, Account Pooler). One card per account, for this machine's accounts and shared sources such as Account Pooler (other connected machines' logins are not shown); for each window: percent used, time elapsed, the forecast at reset or when the limit runs out (weekly windows project the last seven days' pace; a run-out is called only when the limit still runs out at a tenth less spend), ~$ per 1% of the limit, and the share of heavy models in the window's API-equivalent cost (compared with the target from the settings, 50% by default), with the share of calls for reference. The window spend is provider-wide and includes usage outside BB, because the subscription counts it. Limits are collected at most once a minute and only while the page or CLI asks.

## Where the numbers come from

| Source | What it provides | When it is used |
| --- | --- | --- |
| **Claude Code** | Transcripts `~/.claude/projects/**/*.jsonl` on the BB server machine, including subagents. | The Claude Code thread for which the file was found. |
| **Codex** | Transcripts `~/.codex/sessions` and `~/.codex/archived_sessions` on the BB server machine, including child threads (e.g., guardian checks). | The root Codex thread for which the file was found. |
| **BB Events** | `thread/tokenUsage/updated`, step counts, context, compactions. | All other providers, remote machines, and threads where the file does not appear within 10 minutes after the first BB event. If the file does not cover three consecutive steps, Tokenomos switches to BB events for that interval. |
| **local-models** | RPC `usage.list` of the local-models plugin — one record per model request. | Local models; cost is 0, and savings are calculated based on the reference model. |
| **Antigravity** | RPC `usage.list` of the antigravity plugin (per model steps from the `agy` stream-json). | A version of the antigravity plugin with `usage.list` is required (branch `feat/antigravity-usage`, not yet released). Without it, Antigravity threads are not accounted for. Usage prior to its installation cannot be recovered. |
| **Idle Compact** | RPC `compactions.list` of the `idle-compact` plugin. | Marks compactions as `idle-compact` and verifies them against BB compactions by thread and time (±2 minutes). |

Update: BB events and transcripts are read at ~5-second intervals for modified threads; `usage.list` and `compactions.list` are polled every 60 seconds; BB rate limits are cached for 60 seconds.

## Limitations and Notations

- **“~”** — indicates an estimate: the price has not been verified, the row was reconstructed from BB events, or the figure is a counterfactual estimate of savings.
- **“(partial)”** — some costs are unaccounted for. Reasons include: an unknown model or pricing tier (cost shown as “?” instead of zero), an unrecognized thread in the request, missing BB events (resulting in reconstructed rows), threads with incomplete coverage, and for compaction savings, counterfactual calls that fell into a different pricing tier due to prompt size and thus lack a monetary estimate.
- **Remote machines** do not have transcripts stored on the server, so their usage is sourced from BB events. This data may be incomplete, and such totals are marked as “(partial)”.
- **Prices.** Anthropic and OpenAI rates are verified against official documentation, as are Gemini 4 Carbon, Neon and Hydrogen; other Gemini rates are not, so their usage is marked with “~”. The price table and its version are visible in Settings.
- **Savings are estimates.** Compaction calculates what the context would have cost without it under the same calls and models, using current prices at the time of viewing. Savings for local models reflect the same token volume priced at the reference model’s rates, rather than actual monetary savings.

## Settings

The "Tokenomos" section in BB settings shows them in groups (General, Provider limits, Long sessions, Savings and prices, Data) in place of bb's flat list. They stay native fields: `bb plugin config tokenomos set <key> <value>` changes one, and so does RPC `config.set { key, value }`, validated by that setting's own rules; `config.get` reads them.

| Setting | Default | Range / Options | Description |
| --- | --- | --- | --- |
| Language | `en` | `en` (English), `ru` (Russian) | Interface language for the page and settings section; numbers, dates, and times are formatted according to the selected language. The labels for the settings themselves in BB are predefined and do not switch: they are always in English. |
| Default chart grouping | `provider` | `provider`, `model` | What the page opens with when the link names no grouping; the toggle above the chart still switches it. |
| Keep raw records, days | 30 | 7–60 | Retention period for line-level records. Hourly aggregates are kept longer. |
| Reference model for cost savings | `claude-sonnet-5-6` | any model in the price table; the picker lists the priced models bb's providers offer, asked afresh each time the settings open; when they cannot be reached, the last list they gave, or a built-in list before the first answer | Model whose prices are used to calculate the savings of local models. |
| Track usage outside BB | off | on / off | Claude Code and Codex sessions in the same directories that are not linked to any BB thread go into a separate "Outside BB" group. Directories are scanned every 5 minutes. These entries are not included in thread totals. |
| Watchlist context threshold | 300000 | 50000–1000000 | Threads with high current context and calls within the last hour. |
| Alert: turn running, minutes | 90 | 0–1440 | A session whose current turn has run this long raises the [alert](#long-running-session-alert). `0` turns this criterion off. |
| Alert: context, tokens | 400000 | 0–2000000 | A session whose current context is at least this large raises the alert. `0` turns this criterion off. |
| Alert recipient | `owner` | `owner`, `off` | The "Notify about long sessions" switch: on is `owner`, off is `off`, which only journals the signals. Who is told when it is on: `alertTarget`. |
| Alert target | `owner` | `owner`, `manager` | "Who to tell": the owner (push notification) or the manager of the long session's project (a queued message to its session). |
| Pool subscriptions of one provider (experimental) | on | on / off | Two or more subscriptions of one provider show as one pool in the limits section and the sidebar widget: what is left in all of them (capacity estimated from the provider's spend per 1% of each window), whether it lasts until the next reset, and which subscription to spend first. Each subscription opens under the pool; in the widget, an unfolded pool shows only its subscriptions. Display only. |
| Plan sizes for the pool | empty | `plan=multiplier` pairs | Plan sizes for providers that do not report one (`plan.multiplier` in provider-usage), such as `pro=20, plus=1`; the plan id is the subscription's plan in lower case. With a size for every subscription of a provider, the pool weighs them by size; otherwise their capacity is estimated from spend. |
| Heavy model target, % | 50 | 0–100 | Ceiling for the heavy-model share of a limit window's API-equivalent cost: above it the share turns orange and the hints name the target. `0` turns the target off; the share is still shown. |
| Heavy model families | `fable, opus, sol, astra, argon` | comma-separated words | A model is heavy when a word of its id is in this list (`claude-opus-5-5`, `gpt-6.2-astra`); all other models count as medium and light. Used by the provider limits section. |
| Custom prices ($/MTok, JSON) | `{}` | JSON object; values are validated against the schema | Override model rates (`input`, `output`, `cacheRead`, `cacheWriteShort`, `cacheWriteLong`, $/MTok). Only changes the rates and applies to the entire history at once. |

Additionally, the settings section shows the status of each source, disk volume, and row count, a **Clear old data** button, and a versioned price table. Background cleanup runs daily at 04:17 according to the BB schedule.

## Long-running session alert

Once a minute Tokenomos checks the unarchived sessions, hidden ones included. A session that works too long or carries too large a context sends one notification with a link to the thread, the reason, the value and the limit: to the owner as a push notification through the Push notifications plugin, or to the project manager (`alertTarget`). Nothing is done to the session.

- **Turn running.** The current turn of an active session has run at least the set minutes. Time the session waits for your answer or approval is not counted (to the precision of one check). It does not depend on usage records, so a turn hanging on a long command is seen.
- **Context.** The current context is at least the set tokens, for a session that is active or had a call in the last 15 minutes. An idle old session with a large context raises nothing.
- **One notification per episode.** An episode lasts while a session holds any reason: the turn still running, or the context not yet compacted or cleared. A reason that starts during a reported episode is journaled and not sent. So a session already reported for its context does not notify again for a long turn until it is compacted.
- **Project manager.** With `alertTarget` `manager`, the manager set in Work Board for the session's project gets a message (in English) that queues behind its current turn. The owner gets the push instead when the project has no manager, the manager is archived or deleted, Work Board cannot be reached, bb rejects the message, or the long session is the manager's.
- **Delivery.** A notification that reaches no channel is retried every minute with the reasons that hold then; if they all end first, the signal stays in the journal as not delivered. A message to the manager whose outcome is unknown is not sent again and stays in the journal as `unconfirmed`.
- **Journal.** Every signal is kept with its reason, the outcome of its delivery and who was told, as long as the hourly aggregates: `bb tokenomos alerts`.

## Integrations with Work Board and Agent Hub

Public contract: RPC `costs.threads`, `costs.sum`, `limits.get`, `limits.room.v2`, `limits.preferred.v1` and `limits.forecast.v1` (below); other methods refuse plugin callers with `forbidden`. Both are optional in either direction: Tokenomos does not require other plugins, and the calling plugin must work without Tokenomos—with a timeout and without displaying the value on error.

Work Board calls `costs.sum` for the Cost section of a task. Agent Hub calls `costs.threads` with `includeDescendants` for the cost label of the open chat: the session itself plus its sub-sessions.

Schemas from `contract.ts`:

```ts
// Shared cost type
Cost = {
  usd: number | null,                         // null: price unknown
  tokens: { freshIn, cacheRead, cacheWrite, output: number },
  estimated: boolean,                         // "~"
  partial: boolean,                           // "(partial)"
}

// costs.threads
input:  { threadIds: string[] /* 1–2000 */, includeDescendants: boolean }
output: { priceVersion: string,
          threads: { threadId: string, own: Cost, total: Cost,
                     descendantCount: int >= 0, updatedAt: number }[] }

// costs.sum
input:  { threadIds: string[] /* 1–2000 */, includeDescendants: boolean, breakdown?: boolean }
     |  { spans: { threadId: string, from: number, to: number | null }[] /* 1–2000 */,
          includeDescendants: boolean, breakdown?: boolean }
output: { priceVersion: string, cost: Cost, threadCount: int >= 0, updatedAt: number,
          // only with breakdown: true, sorted by usd descending:
          threads?: { threadId: string, title: string, model: string, cost: Cost }[],
          models?: { provider: string, model: string, cost: Cost, calls: int >= 0 }[] }
// breakdown: one row per counted thread (descendants separately); the rows sum to cost;
// model is the thread's most expensive model.
// spans: a call counts only if its time falls inside its thread's window (to: null means until now).
// Overlapping windows of one thread are merged, so a call counts once. A descendant counts
// by the union of its roots' windows. threadCount: threads with at least one counted call.
// Whole hours come from hourly totals; an hour cut by a window edge is counted per call
// while raw records are kept (30 days), and later as a whole hour, marked estimated.
```

Both RPCs carry the `usage` tag and are called via `bb.sdk.plugins.callRpc({ pluginId: "tokenomos", method, input, outputSchema, signal })`. Example call with a 3-second timeout:

```ts
const sum = await sdk.plugins.callRpc({
  pluginId: "tokenomos",
  method: "costs.sum",
  input: { threadIds, includeDescendants: true },
  outputSchema: yourCostSumSchema,   // the calling plugin's zod schema
  signal: AbortSignal.timeout(3000),
}).catch(() => null);                 // error or no Tokenomos: hide the total
```

## Provider limits for other plugins: `limits.get`

Public, versioned (`version: 1`): fields are only ever added, and a breaking change gets a new method name. Spawn Gate reads it to route work by provider pace. Input `{ hostId?: string }`: without it, this machine's accounts and shared ones; with it, that machine's accounts and shared ones.

```ts
output: { version: 1, now: number, accounts: {
  accountId: string,              // stable: provider id + provider-issued account key
  providerId: string, label: string, plan: string | null,
  host: { id, name } | null,      // null: shared, or reported by several machines
  source: { pluginId, resourceId } | null,   // the report the fresh windows come from (a provider plugin wins over Account Pooler)
  sources: { pluginId, resourceId }[],       // every provider-usage.v1 resource merged into the account in the latest collection;
                                             // for "account-pool" the resource id is the Account Pooler account id
  status: string, message: string | null,    // provider-usage.v1 status of the latest report
  observedAt: number | null,      // when the source measured the numbers
  stale: boolean,                 // the latest report failed or is missing: last good numbers, up to 24 h old
  windows: {
    key: string,                  // stable within the account and across sources: "weekly:fable", else the label
    id, label, kind, model,       // model: scope as the source names it; null = all models
    usedPercent: number,          // 0..100
    resetsAt, startsAt, lengthMs, elapsedShare,  // epoch ms, ms, 0..1
    forecastPercent: number | null,  // percent used at reset (can exceed 100)
    pace: number | null,          // forecastPercent / 100: compare with a routing threshold
    runsOutAt: number | null,     // when 100% comes before the reset (110% margin); asOf when exhausted
    room: boolean | null,         // false: exhausted or pace >= 1; true: pace < 1; null: pace unknown, or the window or account is stale
    forecast: { method: "previous-window" | "recent-spend" | "window-average" | null,
                reason: "exhausted" | "no-reset" | "too-early" | "no-previous-window" | null,  // set exactly when forecastPercent is null
                usdPerHour: number | null, usdPerPercent: number | null },                   // only for "recent-spend"
    asOf: number,                 // what the derived numbers are computed for: observedAt (seenAt for a stale window)
    stale: boolean, seenAt: number | null,       // left out of the latest report; seenAt: when last reported
  }[] }[] }
```

How the forecast is made:

- **In a window of a week or longer with a reading of the previous window** (`"previous-window"`), all through the window, it is that window's pace blended with the burn since the reset. The pace is the last reading there ÷ the time that reading covered:
  - `rate = (usedPercent + previous pace × 2 days) / (elapsed + 2 days)`;
  - at the reset this is last week's pace; a sustained burst gains weight as the week goes on, with no switch at any threshold.
  Tokenomos keeps the last reading of each window. The previous one counts only when it covers at least half its window and is the window right before this one. After an install or update there is no such reading until Tokenomos has watched a reset; early in the window that gives `reason: "no-previous-window"`.
- **Without that reading, recent spend** (the last week's API-equivalent spend per hour ÷ this window's spend per 1%) is used only when the spend is the account's alone and complete. The conditions:
  - the provider has one account;
  - usage outside bb is counted;
  - the provider's sources are healthy and the backfill is done;
  - the history reaches a week back;
  - everything is priced;
  - at least 3% is used.
  Token history has no account key, so with several accounts of one provider their spend cannot be told apart. Both spends end exactly at `asOf`.
- **Otherwise**, from 5% elapsed or 5% used, it is the window's own average since its start. Windows shorter than a week have only this method.

Treat a reading as unavailable when the account is missing, `status` is not `"ok"`, the account or the applicable window is `stale`, or `observedAt` is older than you accept. A fresh reading with `room: null` is usable; it has no forecast yet. Answers come from a cache refreshed in the background at most once a minute; only the first read after Tokenomos starts waits for the sources, so call it with a timeout (3 s) and fall back on an error.

### Optional quota room scores

Pass an explicit `hostId` and `roomFor: [{providerId, modelId, familyKey?, route}]` to get an additive `roomScores` array with one result per query. Supply at most 32 distinct queries. Use `route: "direct"` for a verified direct start and `"pooled"` for a verified Account Pooler route. Supply the verified model family when the provider publishes family-scoped windows. Omitting `roomFor` preserves the old response and adds no routing calls.

Each entry echoes the host and query, and carries `state`, `score`, `reasonCode`, `observedAt`, `validUntil`, `coverage: {usable, measured, paidKeys}` and `windows`. Known scores are nonnegative. For each subscription, take the minimum across applicable windows of remaining quota fraction divided by remaining time fraction, with a one-minute time floor capped at the window length. For example, 25% of quota with half the window left scores 0.5. The pooled score averages the verified subscription scores equally. A zero score means verified exhaustion of the measured quota. The limiting windows include an opaque `accountId`, window `key`, `usedPercent`, `observedAt`, `resetsAt` and `lengthMs`. The score expires at the earliest applicable reset or 30 minutes from the oldest observation.

Direct evidence must identify one account and match the actual direct observation's host or shared scope. Pooled evidence uses local Account Pooler routing and its enabled, ready accounts, excluding active holds and restrictions that prevent use. A proxy route without the authoritative upstream account inventory has unknown coverage. Subscription identities are deduplicated and all must have fresh, applicable evidence. API keys are counted in coverage without a score. Account Pooler still routes requests and chooses the account.

A call with `roomFor` does not take the cache as it stands when a score is unknown only because a reading is stale or a window it relies on has just reset. It waits, within a 2 s budget for the whole call (route read included), for the collection already running, and asks the one source behind each affected account for a newer reading (`provider-usage.v1.getResource` with `refresh: true`). Such a read is made once per resource and reset, at most once a minute per resource, and a reading that is merely too old is asked again after five minutes. Concurrent calls share one read. Whatever is still unproven when the budget ends is `unknown`, and scores that remain valid are returned as usual; a reset is never taken for free quota. If no collection has finished within the budget (a cold start), the answer has no accounts and every score is `unknown`. Calls without `roomFor` never wait.

Unknown reasons are `routing_unverified`, `no_usable_accounts`, `paid_keys_only`, `account_unverified` and `incomplete_windows`. An unknown result has null score and timestamps and no limiting windows. Coverage counts are null when unavailable. The score is advisory and does not reserve quota or predict which account Pooler will use.

### Quota room for exact candidates: `limits.room.v2`

Public and versioned (`version: 2`). Input, strict: `{ hostId, candidates: [{ providerId, modelId, familyKey? }] }` with 1 to 32 distinct candidates. There is no `route` in the input: Tokenomos resolves it for the host. Output, strict: `{ version: 2, hostId, results }`, one result per candidate in the same order. Each result repeats `providerId`, `modelId`, `familyKey` (when given) and carries `route` and a `state`. `ready` and `exhausted` have `route: "direct"` or `"pooled"` only; `unknown` may also have `"unknown"`:

- `ready`: `score` (finite, above 0), `observedAt`, `validUntil`.
- `exhausted`: `observedAt`, `validUntil`, `retryAt` (the earliest verified moment room can return, or null when it cannot be verified).
- `unknown`: `reasonCode`, one of `route_unverified`, `account_unverified`, `incomplete_windows`, `paid_keys_only`, `no_usable_accounts`, `source_unavailable`.

All times are epoch milliseconds (UTC). Results never carry account ids. A `ready` or `exhausted` result stands only for a confirmed route, the exact candidate key and evidence that is still current (use it before `validUntil`). The state is advisory: it does not reserve quota, and Account Pooler still picks the account.

- **Route.** Claude Code and Codex are confirmed on the requested host only: Tokenomos reads the local Account Pooler (`status.get`, `account.list`) once per call and needs it accepting, in isolate mode (a proxy route is not described by the local list) and routing the provider. Another host, a proxy, a pool that is not accepting or does not route the provider, an unreachable pool or a malformed account list give `route: "unknown"` with `route_unverified`. Other providers are `direct` and need exactly one matching direct source for the host.
- **Which subscriptions count.** The pool's computed `status` decides. Only `"ready"` accounts can hold room; a computed-`"exhausted"` OAuth account that is enabled and not held takes part in the proof of exhaustion but never gives room. Disabled accounts count for nothing. A row is matched to exactly one subscription by Account Pooler resource id, and its evidence is that resource's own report of the account (the report selected for the account can be another source's and lack the candidate's model or family window; `limits.get` v1 keeps preferring it, unchanged). A ready resource with positive evidence of its own makes the pool ready, and an exhausted alias of the same account neither vetoes it nor gives room. API keys alone never prove room. A targeted refresh asks that exact resource. The account behind a pool row is the one whose key Account Pooler's own usage inventory (`provider-usage.v1.listResources`) names for that resource now, matched against the cached account: a resource id signed in again as another account, an inventory that cannot be read, or a key that conflicts with the cached reading gives `unknown` (`account_unverified`), never `ready` or `exhausted`.
- **Evidence history.** Each exact Pooler resource's report is kept on its own, with the windows it has reported: kept for a day and until one window length after the window's reset, and across restarts. A window a resource reported and now leaves out is never room, before or after its reset; it stays unknown until the resource reports an actual window again. History is kept per resource and subscription identity, so a resource signed in again as another account starts clean. A window left out after its reset keeps its old reset boundary only as the reason to ask for a newer reading (the bounded targeted refresh below), never as a measurement. A direct (non-pooled) candidate is measured the same way, by the exact direct resource's own report and history. A newer reading of a resource replaces the held one only when its request was made after the held result came back, so an older good reading never stands over a current failure of that resource, whichever source wins the account's display.
- **Pooler rows.** Account Pooler's `status.get` must carry `parent`: `null` or an `isolate` parent (a missing `parent` or a proxy parent is not isolated), and the rows are validated before a pooled route is claimed, even when no usage has been collected yet. A row's `status` must be one of `ready`, `disabled`, `held`, `exhausted`, `error` (`held` while `heldUntil` is in the future; a `held` row with no hold left gives no room and cannot certify exhaustion), and each of the provider's rows must carry `heldUntil` and `usageRestriction` (null when there is none); a row that does not read this way leaves the route `unverified`.
- **Family.** A model id that names a family of its provider (`sonnet`, `sol`, `hydrogen`, ...) is measured by that family, with or without `familyKey`. A `familyKey` that contradicts it makes the whole call invalid. A model id that names none keeps the caller's family.
- **Score.** A subscription's score is the minimum over its applicable windows (the general ones and the model or family ones) of remaining quota divided by remaining time, as for `roomScores`. The pooled score is the best subscription's, so a weak account does not lower a good one and account order does not matter. The score only orders diagnostics; `ready` means one ready, matched subscription has room.
- **Exhausted.** Every ready or computed-exhausted subscription is matched and has a fresh reading with no room in the applicable windows, and no paid key is usable. A computed-exhausted account whose windows show room, or whose restriction has ended, gives no verdict. The answer holds until the earliest of its readings' expiry and the moment a held or restricted account can become eligible. `retryAt` is the earliest verified recovery: for each account the later of its window resets and its restriction end, and for a held account its release (or release and window reset when it is out of room too). It is `null` when an account that may recover cannot be verified (a reading too old, no match, an error state with no end, or an active restriction whose `resetAt` is null; no restriction at all is different). Anything short of exhaustion is `unknown`: an unmatched row is `account_unverified`, a missing or stale reading is `incomplete_windows`, only paid keys is `paid_keys_only`, no usable account is `no_usable_accounts`, and no collection at all is `source_unavailable`.
- **A reset.** Once a window's `resetsAt` has passed, its old percentage and refusal no longer count. The same bounded refresh as for `roomFor` asks for a newer reading; until it arrives that window is unknown, while a fresh subscription still makes the pool `ready`. An old reading is never carried into the new window.

`limits.get` (version 1) and its `roomFor` / `roomScores` are unchanged: the mean score and the `routing_unverified` reasons stay there. The 2 s budget and refresh rules above apply to `limits.room.v2` as well.

### The provider to prefer now: `limits.preferred.v1`

Public and versioned (`version: 1`). Input, strict: `{}` or `{ hostId }`; without `hostId` it is this machine. There are no candidates: Tokenomos takes every provider with an account reported from that host or shared, and judges each as a whole by `limits.room.v2`'s rules (route, subscriptions, freshness, the 2 s budget and the targeted refresh) applied to its provider-wide windows only. A model or family window (Opus, Fable, Argon) neither rules a provider out nor gives it room; Antigravity's general Gemini bucket counts as provider-wide. A provider with no provider-wide window is `unknown` (`incomplete_windows`).

Output, strict: `{ version: 1, hostId, now, preferred, providers }`. `providers` holds one result per provider, without `modelId`, in rank order:

1. `ready`, by `score` descending: the remaining share of the most limiting window divided by the remaining share of its time, so the provider whose quota a reset would waste the most comes first. Ties go to the later `validUntil`, then the provider id.
2. `exhausted`, by the earliest `retryAt` (null last).
3. `unknown`, by provider id.

`preferred` is the first result when it is `ready`, and null when no provider has confirmed room now. The answer is advisory: it reserves nothing, holds only until the preferred result's `validUntil`, and Account Pooler still picks the account. `bb tokenomos preferred [--host <id>] [--json]` prints the same.

### One weekly forecast and project shares: `limits.forecast.v1`

Public, read-only and versioned (`version: 1`). Input, strict: `{}` or `{ hostId }`; without `hostId` it is this machine. It limits nothing: the caller decides what to do with the numbers.

```ts
output: { version: 1, hostId, now } & (
  | { state: "known", forecastPercent, measuredAt,   // measuredAt: the oldest of the readings used
      subscriptions: { accountId, providerId, label, size, forecastPercent, resetsAt }[],
      shares: { state: "known", period: { from, to }, projects: { projectId, percent }[], outsidePercent, partial }
            | { state: "unknown", reasonCode: "no_spend" | "backfill_running" },
      usualShares: { state: "known", period: { from, to }, projects: { projectId, percent }[], outsidePercent, partial }
                 | { state: "unknown", reasonCode: "no_history" | "no_spend" | "backfill_running" } }
  | { state: "unknown", reasonCode: "no_subscriptions" | "collection_failed" | "not_fresh" | "too_early" | "plan_size_unknown",
      accounts: { accountId, label }[] })
```

- **Windows.** Only the provider-wide seven-day windows of this machine's accounts and shared ones (Antigravity's general Gemini bucket counts as provider-wide). Five-hour windows and model windows (Opus, Fable, Argon) never enter.
- **Per subscription.** `usedPercent + pace × time left to its own reset`, with the pace `limits.get` uses; without one, the window's own average once 5% of the window has passed or 5% is used. The same formula applies at 100% and above, and the result is not capped.
- **Combined.** `Σ(size × forecast) / Σ size`. The size is the plan's multiplier: as the provider reports it, for Claude also from the Account Pooler (Pro is 1, the tier `max_20x` is 20), else from the setting `planMultipliers` by plan id, plan name or provider id (such as `antigravity=1`). The base plans of the providers count as equal.
- **Unknown instead of a partial number.** Every weekly window an account has reported must be fresh: the account is `ok` and not stale, the reading is younger than 30 minutes and its window has not reset since. One window that fails hides the whole number (`not_fresh`, naming the account), including a window that just reset and has no replacement yet. `collection_failed`: a source did not list its accounts, or discovery failed, in the last collection. As for `limits.room.v2`, an old or just-reset reading gets one targeted refresh within a 2 s budget.
- **Shares.** The API-equivalent spend bb recorded for the providers in the forecast over the trailing seven days (whole hours), by project; `outsidePercent` is spend with no project, so projects and `outsidePercent` sum to 100. The split is approximate: token history has no account or machine key. `partial` means a model has no price, usage outside bb is not counted, or a provider's history is incomplete.
- **Usual shares.** `usualShares` splits the same way the spend of the 28 days before the week of `shares`, to compare each project with: its cost over its whole period, not a mean of daily shares. `period.from` is included and `period.to` (the `shares.period.from`) is not. With less than 28 days of history `period.from` is the first hour recorded for these providers. `no_history`: nothing is recorded before that week.

### A failed or reset reading

A source that failed in the last collection stays failed until a reading made after the failure, or a later successful collection, replaces it: its last good numbers stay stale in every method. A window that was left out of a report and has passed its reset asks for a newer reading.

## CLI

```sh
bb tokenomos wake-cost <threadId> [--json]
bb tokenomos status [--json]
bb tokenomos summary [--range day|week|month|3m] [--json]
bb tokenomos limits [--json]
bb tokenomos preferred [--host <id>] [--json]
bb tokenomos alerts [--limit N] [--json]
```

- `status` — sources (id, number of rows, status `ok` / `degraded` / `no-data`, last import time), number of failed threads, and disk usage.
- `summary` — results by provider and model for the selected range; defaults to `week`. Without `--json`, it outputs a summary and breakdown string; with `--json`, it returns a `{ providers, models }` object. Other members appear as indented lines (bounded in text) and in full in JSON.
- `limits` — provider limit windows with pace, forecast, ~$ per 1% and the heavy-model share of cost; for a coordinating agent that distributes work across providers.
- `preferred` — the provider to prefer now on this machine (or `--host`), then every provider it sees ranked with its state; see `limits.preferred.v1`.
- `alerts` — the journal of the long-running session alert, newest first (20 records by default): time, thread, reason, value, limit, the outcome of the delivery and who was told.

## Privacy

Tokenomos reads only token counts, session and message identifiers, timestamps, and model and tier names from the transcripts. From BB, it collects thread identifiers, projects, move models, and usage events. The text of messages, prompts, and responses is not stored; the only text retained is thread names, which are needed for the top list and compacts.

## Requirements

- **BB 0.46 or newer** (`engines.bb` ≥ 0.46).
- **Plugin SDK 0.6.132** (`@get-bb/plugin-sdk` 0.6.132; `engines.bbPluginSdk` ≥ 0.6.132).
- For Claude Code and Codex data, these CLIs must be available on the BB server machine; without them, only BB events are supported.
- For building and testing: Node.js 22.19, run `npm ci` in `plugins/tokenomos`.

Installation:

```sh
bb plugin install git:https://github.com/ShaatLa/bb-plugins.git@0.x --plugin tokenomos --tag-prefix tokenomos/
```

- `wake-cost`: current context, estimated cost for cold and warm wake-ups, cache TTL, and its origin; an unknown context is distinct from an unknown thread.

Delivery economics counts spend on cards that never left Backlog or Todo as coordination, because Work Board does not return those cards in delivery history.

`bb tokenomos delivery-economics --project TRACKER_ID --from 2026-01-01T00:00:00Z --to 2026-01-08T00:00:00Z --json` returns delivery economics for an elapsed UTC window and the immediately preceding window. Other plugins can call `delivery.economics.v1` with `{ projectId, from, to }`. The project ID is a Work Board tracker ID; the response identifies the linked bb spend pool and whether multiple trackers share it. A period's project spend is divided between card-owned direct spend, manager spend and coordination. Manager intervals take precedence over card sessions; Work Board versions without manager history retain the previous allocation. A card session in another bb project (the Oracle of Work Board, for example) counts too, but only for the time it belonged to the card: in the card, in its role and in project spend; nothing else of that project is included. Card and PR costs cover the card's whole retained work span; role and rework costs cover the selected period. Partial and estimated values carry coverage reasons, and unavailable periods have null spend rather than zero.

Each period also explains where time went. `cardTime` is the average share of a closed task's cycle, with equal weights, in four parts that never overlap: `work` (at least one turn of the task's sessions was running), then `ownerWait` (a recorded wait for the owner's answer), then `pause` (another recorded pause), then `other` (everything else, waiting for CI included). `cards[].timeSplit` holds the same parts in milliseconds. Only pauses that Work Board recorded are classified; with a Work Board version that does not report them the split is marked partial. `prs` and `prSummary` describe the PRs merged in the period: open-to-merge time, changed lines and files from Work Board, and build time (machine wait included), machine wait and reruns from CI Dashboard's stored data. Without CI Dashboard those three are `null` and the rest of the report stays.

Each period also has `losses` and `models`, shown in the section as Losses and Models by role. Both count what is known from the first recorded hour, and are `null` and empty for a period that ends before it.

- **Canceled cards** (`losses.canceled`): tasks canceled in the period. The amount is their whole-life card cost up to the close, not period spend. Cards without counted tokens are left out.
- **Failed sessions** (`losses.failed`): card sessions whose bb thread is in `error` now and failed in the period, dated by the thread's `latestAttentionAt`. The amount is everything the session spent on its last card up to the end of the period; spend already inside the canceled amount is not counted again. `failed` is `null` when bb did not return thread states. A session continued after the failure stops counting, so a past period can change.
- A loss that is zero is a measured zero. When nothing is counted but data is missing, `usd` is `null`; an incomplete sum is marked `partial`.
- **Models by role** (`models`): executor, code review, plan review and plan critic. Sessions, median cost and median work time come from the period; a session belongs to the model with the most tokens. The executor also has the share of Done tasks whose first code review approved, attributed to the only model the executor sessions used before that review (`codex-auto-review` is ignored; tasks with two models are left out, and so are tasks whose executor work before that review started before the first recorded hour).
- A conclusion needs 10 sessions, and for the executor also 10 reviewed tasks. Below that the price, time and quality are `null`. The comparison is not direct: harder cards more often go to stronger models.

Hourly usage aggregates are retained indefinitely. Detailed usage records follow the raw retention setting.
