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

- Conservative English and Russian rules classify text. Explicit requests such as “Please fix the export” create one task per Slack thread. The description includes the Slack user ID (no directory permission required), original link and recent discussion. The task starts outside the work queue. When the project requires a Definition of done, the author provides the expected result in a Slack modal.
- Project questions receive answers in the thread. Ordinary conversations and thanks get no reply. For ambiguous proposals the author chooses how to proceed. An explicit task request can follow a discussion. Bots, edits and deletions are ignored.
- The manager receives only an opaque request ID and instructions. The manager fetches bounded context and submits a deliberate answer with `slack_answer`. Normal assistant output is never sent. Unavailable managers and unanswered requests produce a service notice. The deadline is ten minutes.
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

The cost report counts questions, answers, failures, pending, mixed, unknown and measured requests. Coverage is measured questions divided by all questions. USD is an API-equivalent estimate, not an invoice. Only complete, disjoint manager turns with attributable usage and known prices are included. Queue time, child sessions, merged inputs, estimated hourly buckets and unknown prices are excluded. Results may change as usage arrives or raw records expire. With no attributable measurements, tokens and cost are null.

## Development

Run `npm ci`, `npm run typecheck`, `npm test -- --maxWorkers 4` and `npm run build`. The suite uses fake hosts and synthetic Slack events. It needs no tokens.
