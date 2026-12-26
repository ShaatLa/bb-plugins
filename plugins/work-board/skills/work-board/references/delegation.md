Delegation presets are user-defined; Tasks ships with none. Before dispatching
work, use `bb work-board preset list` and create a preset if the required one does
not already exist. Dispatch takes exactly one of `--preset` (a new thread,
parented to the invoking thread unless `--no-parent`; `--parent-notifications
auto|stuck|off`) or `--thread` (an existing thread, no preset needed).

Create or update the same execution selection exposed in the Tasks UI with
`--provider`, `--model`, `--reasoning`, and optional
`--service-tier <tier>`. A tier is an id the provider lists for the model
(`default`, `fast`, or another such as Codex `ultrafast`; see
`bb provider models <provider> --json`):

```sh
bb work-board preset create --name "Codex high" --provider codex \
  --model gpt-5.6-sol --reasoning high --service-tier fast \
  --permission auto
```

`preset update` accepts the same flags; `--clear-service-tier` clears a tier.
Do not combine it with `--service-tier`; `none` is a literal tier id.

## Timed starts

Work Board does not start cards on a schedule. To start a card later, schedule
`bb work-board start KEY` with bb automations (`bb automation --help`). `bb work-board schedule`
and `create --start-…` are refused with the same pointer.

## Project queue and Start now

A project has one ordered queue of cards, numbered by project-wide rank. A card may name the lead
it is queued for (`--thread`) or have none (`--start`). The manager or owner orders it. In `remind` mode the manager is reminded when the unassigned head can start and the host has room; in `auto` mode Work Board starts it in a new lead session.

```sh
bb work-board queue add EXA-1 --start [--position N]   # no lead: manager or owner only
bb work-board queue list --all --project EXA            # the whole queue in one list, a lead on each card
bb work-board queue list --start --project EXA          # only the cards with no lead, each with why it waits
# Start a card at once (a Spawn Gate project: builder arguments after `--`)
bb work-board start EXA-1
bb work-board start EXA-1 -- --card EXA-1 --role impl
bb work-board start EXA-1 --agent codex/gpt-5 --reasoning high   # a project without Spawn Gate's Script mode
```

- `start` refuses a closed card, a card with a predecessor that is not Done, and a card with an
  unfinished or unresolved launch. The launch is dry-run first; nothing is stored if it is
  refused. It does not check capacity: bb holds the turn when the host is full. With no builder
  arguments it uses the project's `scheduledStartArgs` setting, else `--card KEY --role impl`.
- The answer is the final state: `launched` with the thread, `refused` with the reason, or
  `unknown`: a session may exist and nothing is retried. Check the project's threads, then run
  `start KEY --launched thr_… | --stopped thr_… | --not-launched`. For an automatic start,
  `--stopped` requires the exact child archived or deleted and confirmed by the host;
  `--not-launched` requires proof no child exists. A new start of that card waits for the answer.
- A "not now" refusal (provider pace, provider or parent not ready) is never retried by itself:
  run `start` again when it is ready.
- A card that enters work leaves the queue on its own.

## Automatic start from the queue (opt-in, per project)

`queueDispatchMode` is `remind` by default or `auto`: use `bb work-board config get queueDispatchMode --project P` and `config set queueDispatchMode auto --project P`. The compatibility alias `queueAutoDispatch` maps true to `auto` and false to `remind`.

A freed slot of the active-card limit goes to Urgent cards first, then last step, then started cards, then new ones. Last step is read from the card's records, not its status: the newest review record approves, its PRs and declared parts are merged, a release is recorded after the approval (a deployment record or a passed watched commit), and no session joined between them, other than one with its own `review` or `qa` record there. No new card starts while 2 × the limit in force are started (`project started-card cap` in the queue line); Urgent and manual starts are exempt. Priority Urgent is that exception, so set it only for a card that must start next.

- Work Board sends eligible cards to existing leads and starts the first eligible unassigned head through Spawn Gate as `--card KEY --role lead`, subject to project and machine capacity. A waiting unassigned head retains its place; existing leads below it can proceed.
- Retryable refusals wait at least one minute; permanent refusals and unknown outcomes hold the stay. A refused description (`builder:invalid_scope`) does not: the manager is told, the card is skipped until its description is edited, then starts by itself. Inspect the queue's waiting line. Resolve only the exact authenticated child, using `--stopped` after positive host proof when attachment cannot finish. A `--stopped` on a child that is still live does not block it: Spawn Gate's next report attaches it.
- A card whose lead already has an active card (or an earlier send to it still in flight or held)
  keeps its place and the next eligible card starts. A card with a pause, an open owner question, a
  blocker or an unresolved start is skipped.
- A send to a lead keeps a delivery hold until the host shows the exact input finished. While it is
  held, the slot counts and other starts are blocked. The ordinary Spawn Gate builder CLI can launch a child when its caller-supplied CLI thread context matches the recipient and the host validates that parent; the delivery hold remains open;
  `bb work-board start KEY --resolve sent` rechecks it (it never resends and refuses while the input
  is unfinished). Do not wait for a ready reminder for a lead's card the dispatcher sends.

## Cards queued for a lead: the manager starts the next card

A card queued for a lead session (`queue add KEY --thread thr_…`) belongs to that lead's cards in the
project's order; the first of them is current, whatever its project-wide rank. The manager or the
owner place any card at any rank. The lead can remove its own cards, append a card for itself and
reorder its own cards among the ranks they already hold: it cannot put a card ahead of others or
into a rank held by another lead or by a card with no lead (`queue move KEY --position N`). Nothing
in the queue starts by itself and the session is never told its next card: when the lead's current
card reaches review or closes, its next card is promoted and the project's manager is reminded
once (when it can start: not started, every predecessor Done, no unresolved launch). If you are the
manager, start it:

```sh
bb work-board start EXA-2                  # sends the card to that session; it moves to In Progress once the send is confirmed
bb work-board start EXA-2 --resolve sent   # or not-sent: answer a start whose outcome is unknown
```

- `start` on a card queued for a lead takes no builder arguments and no `--agent`: the session
  exists. It refuses a card that is not its lead's current one (the answer names that card and its
  rank), blocked, closed, in work or with an unresolved launch. A card with no lead is launched in a new session
  as above; the other cards' ranks never block either.
- If the outcome is unknown (a send whose delivery could not be seen, or a restart), nothing is sent
  again by itself: look in the session, then `--resolve sent|not-sent`.
- As a lead you are not messaged about the next card: look at `queue list` (your cards) or
  `queue list --all --project P` (the whole queue), or ask the manager.
