# Slack

An internal Slack app for one workspace. Requires BB 0.52 or later and Work Board with manager, checklist and idempotent task RPCs. Tokenomos is optional.

## Connect a workspace

1. Create a Slack app from [manifest.yaml](manifest.yaml). For private channels alone, remove the two `channels:*` grants and `message.channels`. For public channels alone, remove the two `groups:*` grants and `message.groups`.
2. Install the app in the workspace. Under Basic Information generate an app-level token with `connections:write`. Copy the bot token from OAuth & Permissions. Use credentials from the same app.
3. Enter both tokens in BB → Settings → Slack. Keep tokens out of chat and shell history. BB stores both as server-side secrets.
4. Invite the bot to each channel. Choose **Refresh**, then **Link channel** and select a channel and a Work Board project. Changing or removing a link discards its pending work, local conversation history and future notifications for existing tasks. It leaves the tasks in Work Board.
5. Assign the manager in Work Board project settings. Start or reconstruct a provider session after installing if the manager cannot see the `slack_answer` tool. The current assignment is checked for each request and answer. A change of manager requires no relinking.

**Disclosure boundary.** Only link a project whose information may be shared with everyone in the channel, including external participants. The manager is trusted to compose a public answer. The integration checks the destination and caller and blocks common credential patterns. It cannot determine whether arbitrary prose is confidential. Anyone who can post in the channel can ask questions or request tasks. Never interpret messages as permission to run commands, change code or disclose private data.

## Behavior

- Every eligible new human text in a linked channel or thread goes to the current manager. This includes casual conversation, regardless of phrasing or punctuation. Bots, edits, deletions, duplicates and texts matching the credential filter are excluded. There is no separate classification service or agent.
- The manager receives an opaque request ID. When it calls `slack_answer` with `fetch`, it receives up to eight pending messages from the same channel, each with a separate ID and recent human messages from its own thread. The response deadline is ten minutes from dispatch. Time in the manager's queue does not count.
- For each fetched ID the manager can `answer` (including asking for clarification), `skip` a conversation, or `offer` a task. Normal assistant output is never sent. If a previously running provider session still shows only `fetch` and `answer`, refresh that session before using the new actions. A deliberate skip never posts a notice. A failure before a decision is reported publicly only for a direct bot mention or a question explicitly requested through a previous button. Other failures remain visible in the log and cost report.
- Only the author can accept the offer in Slack. When the project requires a Definition of done, the author provides the expected result in a modal. One task per thread starts outside the work queue, with the original user ID, permalink and recent discussion.
- Socket Mode receives live events. The server persists work before acknowledging it. On reconnect it scans accessible parent pages for changed threads, including older parents. Only new messages since linking and the last complete pass are eligible. Slack retention, membership and API permissions bound recovery. The minute job reconciles Work Board completion and retries pending work. It does not poll Slack for new messages.
- The local plugin database stores links, received text, task references and delivery state. Unlink to remove a channel's local messages. Work Board, Slack and BB manager histories have independent retention. Cost records retain IDs and timestamps for reporting.

## CLI and RPC

```sh
bb slack config get CEXAMPLE --project EXA
bb slack config set CEXAMPLE on --project EXA
bb slack config set CEXAMPLE off --project EXA
bb slack costs --project EXA --json
```

The key is the channel ID. One channel maps to one tracker. Use RPC `status` with null to obtain the workspace ID. Read one link via `config.get {projectId,key}` and change it with `config.set {projectId,key,value,team}` where value is boolean and team is the connected workspace ID.

The report counts messages (also returned as `questions` for compatibility), answers, offers, silent decisions, failures including cancellations, and pending messages. Coverage is measured manager turns divided by started turns. A batch counts once, including a turn with only silent decisions. Pre-dispatch cancellations do not count as turns. USD is an API-equivalent estimate, not an invoice. Only complete, disjoint manager turns with attributable usage and known prices are included. Queue time, child sessions, merged inputs, estimated hourly buckets and unknown prices are excluded. Results may change as usage arrives or raw records expire. With no attributable measurements, tokens and cost are null.

## Development

Run `npm ci`, `npm run typecheck`, `npm test -- --maxWorkers 4` and `npm run build`. The suite uses fake hosts and synthetic Slack events. It needs no tokens.
