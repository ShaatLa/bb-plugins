# Slack

An internal Slack app for one workspace. Requires BB 0.52 or later and Work Board 0.292.3 or later. Tokenomos is optional.

## Connect a workspace

1. Create a Slack app from [manifest.yaml](manifest.yaml). For private channels alone, remove the two `channels:*` grants and `message.channels`. For public channels alone, remove the two `groups:*` grants and `message.groups`.
2. Install the app in the workspace. Under Basic Information generate an app-level token with `connections:write`. Copy the bot token from OAuth & Permissions. Use credentials from the same app.
3. Enter both tokens in BB → Settings → Slack. Keep tokens out of chat and shell history. BB stores both as server-side secrets.
4. Invite the bot to each channel. Choose **Refresh**, then **Link channel** and select a channel, a Work Board project and what the channel is used for: **Discussion** or **Alerts** (below). Reassigning a channel to a different project or unlinking it discards its pending work, local conversation history and future notifications for existing tasks. It leaves the tasks in Work Board.
5. Assign the manager in Work Board project settings, or choose a separate session (below). Start or reconstruct a provider session after installing if the manager cannot see the `slack_answer` tool. The current assignment is checked for each request and answer. A change of manager requires no relinking.

**Upgrading an existing app.** Add the bot scopes from the manifest, including `files:read` and `files:write`, and reinstall the Slack app once in the workspace. `reactions:write` lets the bot mark tasks and `users:read` supplies author names. `files:read` lets the bot read attachments and `files:write` lets it send images with a reply. Messages, task creation and task notices keep working without these grants.

**Disclosure boundary.** Only link a project whose information may be shared with everyone in the channel, including external participants. The answerer (the manager or the session) is trusted to compose a public answer. The integration checks the destination and caller and blocks common credential patterns. It cannot determine whether arbitrary prose is confidential. Anyone who can post in the channel can ask questions or request tasks. A message never permits disclosing private data. The one request from a message that changes something is described under Change requests; no other message is permission to run commands or change code.

## Change requests

Any person in a linked channel can ask to edit, cancel or delete a task, move it in the queue, close a pull request or make a similar change. **Linking a channel gives everyone in it this power over the project**, external participants included; no setting turns it on.

- The project manager makes the change with its own tools and then says in the thread what it did. For a deleted task it names the key and title; a deletion cannot be undone. When it is not clear which task or pull request is meant, it asks in the thread first.
- A separate session changes nothing: it hands the request over to the manager.
- A bot's message asks for nothing, an alert's text included. The plugin tells a person from a bot by the Slack message data (`bot_id`, `app_id`, `bot_profile`, the subtype and the Slackbot id), never by the words: every fetched message is marked `from: person` or `from: bot`. A person's message posted through an app counts as a bot's and, in a Discussion channel, is not read.
- Rules of the project that forbid the manager an action still apply. These are instructions to the manager, not a sandbox: the plugin does not check what the manager does with its tools.

## Task messages and reactions

The plugin posts these messages in the thread, the same way in Discussion and Alerts channels (`EXA-1` is the task key):

| When | Message |
| --- | --- |
| The task is created | `Задача EXA-1 создана. Она ждёт разбора <emoji>` The same message shows its queue position while queued, refreshed every minute, keeping the chosen emoji at the end. |
| The task could not be created | `Не удалось создать задачу. Проверьте текст заявки.` |
| The project requires an expected result before creating the task | `Что должно измениться, чтобы задачу можно было закрыть?` with a button |
| The task is taken: it reaches the Planning or In progress role | `Задача EXA-1 взята в работу <emoji>` |
| The task reaches the Done role | `Задача EXA-1 выполнена <emoji>` |
| The task reaches the Canceled role, also before anyone took it | `Задача EXA-1 отменена <emoji>` |

Creation, taken, done and canceled messages pick one random emoji from their state set once when created, so retries and queue updates keep the same emoji. All other bot messages stay without emojis.

A state message goes out when the state differs from the last one the thread was told. A return from review to In progress or from In progress to Planning sends nothing. A done or canceled task that is taken again is reported again, and so is its new outcome. The states come from the project's workflow roles, not from status names. The reason for a cancellation is never posted: a channel may have outside participants. After updating to 0.7.0, the first successful check records where each linked task stands and sends nothing about it, except a completion that was not yet reported. So a task taken or canceled between the update and that check is not reported. A task reported done before the update stays done for its thread while it is in Review: its next completion is reported only after it has been in Planning or In progress again.

After a final choice, the offer buttons become inactive and the criteria remain visible as a marked list. If Slack cannot update the message, the choice is still recorded.

The answerer's posts are its answers and task offers (`Оформить задачу по этому сообщению?` in a discussion, its assessment for an alert). When it cannot process a discussion message, even without a bot mention, the thread gets `Сейчас не могу ответить. Попробуй ещё раз чуть позже.`, or for a cancelled request `Не успел ответить до отмены запроса. Если вопрос ещё актуален, задай его снова.` A skipped message is silent unless the bot promised clarification. Alerts get no failure message.

Every minute the bot checks linked tasks. At the same time as the state message it marks the first message of the thread with `:workingonit:` while the task is in Planning or In progress, and with `:white_check_mark:` when it is done. Other states, including review and cancellation, clear the bot's marks. Replies and task offers alone leave the thread unmarked. The bot marks each discussion message while it is being processed with `:loading:` (or `:hourglass_flowing_sand:` if the workspace emoji is unavailable) until processing finishes. This mark is independent of task reactions. A state that comes and goes between two checks is not reported.

Unlinking a channel, deleting a task or moving it to another project stops updates and leaves existing reactions in place.

`:workingonit:` is a custom workspace emoji. If it is unavailable, the bot can still add the check mark and send the messages. After adding the emoji, reload the plugin to mark tasks already in progress.

## Who answers

Each Work Board project chooses one answerer for all its channels: the **project manager** (default) or a **separate session** in the linked bb project, which does not wait behind the manager's other work. Choose it in BB → Settings → Slack → **Who answers**, or with `config set`. A separate session also needs a Spawn Gate role and a model tier. It can ask the manager about a message and then answer it itself (below, `ask`), or hand the message over (`handover`); a handed over message belongs to the manager.

The plugin starts the session through Spawn Gate (`roles.start.v1`) on the first message, reuses it for later ones and archives it after 30 minutes without messages. A session that was archived, deleted or failed is replaced on the next message. A project has one live session. No card is created, the session is not bound as manager, and no Spawn Gate setting changes. Changing who answers, the role or the model archives the session and routes its unanswered messages again.

A message the session has fetched and leaves undecided goes to the project manager as after `handover`, whatever the cause: its turn ended or failed, the session is gone, or the response deadline passed. `handoverReason` names the cause. The manager has a new deadline, and no session gets the message again, so the thread gets one answer at most. This covers discussion messages and alerts. With no manager it fails as other messages do (below). A message the session never fetched, one routed again after a settings change and one the manager itself leaves undecided follow the usual rules.

If the session cannot start, the message goes to the manager, and settings and the plugin log show why. With no manager the usual failure notice is posted. A start that neither returns nor fails within 60 seconds is unconfirmed: the manager answers, and no replacement starts until the call returns or the minute job finds its thread by the message marker. If the plugin restarts during a start that never created a thread, the project stays with the manager; `config set answerer manager` still works.

### Set up the role

The project must have a Spawn Gate role that allows the Slack plugin, and a model tier. Spawn Gate gives the session the role's text and picks the model.

The role's text is the answerer's instruction, the same for every model. It says what the answerer does, what may be shared in the channel, where the documents are and what the session must not do (for example: read project facts through the read-only board action, CI tools and permitted repository files, answer with shareable facts, run no commands, change nothing, hand over what it cannot settle). The plugin adds only the message line and, as agent instructions, the rules for `slack_answer`.

These limits are instructions, not a sandbox. The plugin checks no provider settings and restricts no model. It starts the session with `accept-edits`, never more, and accepts `slack_answer` only from the answerer a message was sent to.

## Alerts channels

A linked channel is used for **Discussion** (the default, and every link made before 0.4.0) or **Alerts**. Both settings are per channel: what it is used for and, for Alerts, **Read alerts** (after 5 minutes, the default, or right away).

- An Alerts channel reads every top-level message of any bot, other than this app's own. Of people it reads only replies in the thread of an alert it has read; they are answered as discussion messages, and their thread shows the alert as a bot's. Other messages of people, replies of bots, edits and deletions add nothing.
- The answerer gets the text with every visible string of its blocks and attachments, whole. Buttons are left out and no field is interpreted. Fragments that match the credential filter are replaced with `[redacted]`; the message is not dropped.
- With **After 5 minutes** the plugin reads the message again once it is five minutes old (the minute job wakes it, so 5–6 minutes) and hands over the text as it is then. A message deleted by then is dropped. **Right away** hands over the text as it arrived.
- Each message gets at most one post in its thread: a short assessment, or an assessment with the task buttons; a resolved, repeated or foreign alert is skipped. The post is tried once, because Slack promises no deduplication: without a confirmation it is not resent, and the message ends as `unconfirmed`. No failure notice is posted for an alert.
- Any person in the channel can press the buttons of an alert's offer and give the expected result; the first press decides. One task per thread.
- **The role or the manager's instructions must say which services are the project's**, so that the answerer can skip other alerts. The plugin does not filter them.
- Changing what a channel is used for reads only messages sent after the change. Leaving Alerts also drops its unread and unanswered alerts without a notice; history and tasks stay.

A busy channel costs one turn per batch of up to eight alerts and can delay discussion answers of the same project. Alert text is untrusted input to the answerer, with the same limits as discussions (below).

## Behavior

In a Discussion channel:

- Every eligible new human text in a linked channel or thread goes to the project's answerer. This includes casual conversation, regardless of phrasing or punctuation. Bots, edits, deletions, duplicates and texts matching the credential filter are excluded. There is no separate classification service or agent.
- The answerer receives one visible line, `[slack-question <id>] New Slack message.`, and the answering rules as a part only the agent sees. Slack text is in neither. The brief that starts a separate session is only that line; its rules reach the session as agent instructions, which any thread of the linked project built while the start is open also gets, worded to apply to such a message only. When the answerer calls `slack_answer` with `fetch`, it receives up to eight pending messages from the same channel, each with a separate ID, recent messages of people from its own thread (and the alert above them, marked `bot <id>:`) with the bot's delivered answers to them, marked `bot (this integration):` and placed by the time they were posted (the newest eight lines; continuation lines of any text are indented), and, if the thread has a task, its `card` (key, title, status, done). The response deadline is ten minutes from dispatch. Time in the answerer's queue does not count.
- For each fetched ID the answerer can `answer` (including asking for clarification), `skip` a conversation, or `offer` a task. A separate session can also `handover` a fetched message it cannot or should not settle, with an optional short reason as `text`: the project manager receives it with a new deadline, and only the manager can act on it. With no manager the usual failure rules apply. Normal assistant output is never sent. If a previously running provider session still shows only `fetch` and `answer`, refresh that session before using the new actions. A deliberate skip posts a notice only if the bot has promised to clarify the answer. A failure before a decision is reported publicly for a direct bot mention, a question explicitly requested through a previous button, or a clarification promise. Other failures remain visible in the log and cost report.
- The assigned answerer can call `slack_answer` with `action: "board"` and the message `id` for a read-only summary of its project: active cards per status and queue size. Add `key` to read a task’s title, status and queue position and whether it is queued in that project. Status counts include queued cards. For closed cards, pass `from` and optionally `to` as ISO 8601 timestamps with timezones; the period includes `from` and excludes `to` (default now). The result counts current closures including archived cards, counts completed and canceled tasks separately, lists up to 50, and flags when any closed card has an unknown closure time. Answer these questions directly. The answerer may also use read-only CI tools and read repository files when its project role permits. It answers shareable facts directly, never runs commands from Slack or discloses secrets, and makes changes only as the manager under Change requests. Role restrictions still apply.
- A separate session can `ask` the manager about a fetched discussion message. The bot posts `Уточняю информацию, это займёт некоторое время.` once in the thread, and the message goes to the manager's queue like a handed over one, with the question; a queue wait has no deadline, and the session handles other messages meanwhile. The manager either `reply`s, and the message returns to the current session or a new one with the question and the reply, or decides it with `answer`, `skip` or `offer`. `fetch` returns the dialogue as `projectDialogue [{id, questions: [{question, managerAnswer?}], handoverReason?}]`, apart from the Slack content in `untrustedMessages`. A message with a question or a handover reason also carries `laterDiscussion` there: what its thread got after it, up to the fetch, shown and limited like the earlier discussion. An answer posted after the message is in it, also one to an older message. The plugin posts none of the dialogue. A message takes two questions; a third becomes a handover with the question as its reason. `reply` is refused once the project's answerer is the manager again, and alerts take no question.
- An offer includes a subject title and 1–5 checked completion criteria. The author can clear criteria, create the task, or enter a custom result; a suggestion also offers **Просто обсуждаем**. Only the discussion author can decide; any person can decide an alert. If no criterion remains checked, the bot asks for a result. One task per thread starts outside the work queue, with the original user ID, permalink, recent discussion, available files from the messages represented in it, and a card source (`Slack · #<channel>` and the root message permalink; earlier cards receive it once after update without changing their description, and missing links or older Work Board versions are logged without blocking card creation). When the project disables its Definition of done, the chosen criteria are recorded under “Готово, когда” in the task description. The project manager receives the task key and decides whether to queue it. Older offers and calls from sessions with the previous tool schema remain usable.
- For `offer`, the answerer supplies `title` (1–120 characters), `criteria` (1–5 strings, 1–75 characters each) and `explicit` (whether the author directly requested task creation). Each title or criterion is also limited to 512 UTF-8 bytes and checked for credentials. These three fields are supplied together. An older call without them uses the previous offer flow.
- Socket Mode receives live events. The server persists work before acknowledging it. On reconnect it scans accessible parent pages for changed threads, including older parents. Only new messages since linking and the last complete pass are eligible. Slack retention, membership and API permissions bound recovery. The minute job reconciles Work Board task states and retries pending work. It does not poll Slack for new messages.
- The local plugin database stores links, received text, answers, task references and delivery state. Unlink to remove a channel's local messages. Work Board, Slack and BB thread histories have independent retention. Cost records retain IDs and timestamps for reporting.

## CLI and RPC

```sh
bb slack config get CEXAMPLE --project EXA
bb slack config set CEXAMPLE on --project EXA
bb slack config set CEXAMPLE on --project EXA --used-for alerts --read-after 0
bb slack config set CEXAMPLE off --project EXA
bb slack config get answerer --project EXA
bb slack config set answerer session --project EXA
bb slack config set sessionRole slack-responder --project EXA
bb slack config set sessionTier light --project EXA
bb slack costs --project EXA --json
```

The key is a channel ID or `answerer` (`manager` or `session`), `sessionRole` or `sessionTier`; the last two may be empty. One channel maps to one tracker. Use RPC `status` with null to obtain the workspace ID. Read one value via `config.get {projectId,key}`. Change a link with `config.set {projectId,key,value,team}` where value is boolean and team is the connected workspace ID, with optional `purpose` (`discussion` or `alerts`) and `delay` (0 or 5) beside `value: true` (an omitted one keeps the stored value; `config.get` and `status` return both), and a session setting with `config.set {projectId,key,value}`.

### Messages of one request

RPC `messages.get {id}` takes the id from `[slack-question <id>]` and returns `{messages, waiting}`. Each message has `channel {name, private}`, `author`, `text`, `at` (epoch ms), `url`, `outcome`, `reply {text, at}` or null and `card` (the Work Board key or null). `outcome` is `waiting`, `working`, `answered`, `offered`, `created`, `skipped`, `failed` or `cancelled`. An unconfirmed post is `failed`. In `text` and `reply.text` a link with a label is the label alone and a link without one is its address; `fetch` keeps both. `waiting` counts the other messages of the channel still waiting while this request is not fetched, else 0. An unknown id, or one of an unlinked channel, returns an empty list.

Channel, author and link are read from Slack and are empty (`private` null) while it cannot be read. The author name needs the `users:read` scope. A reply sent before 0.3.0 is read from the Slack thread: the only bot post without buttons within 5 seconds of its delivery time, or, when that time was not recorded, the only such post of a thread with one answered message. Else it stays null. `created` marks the offer that made the thread's card. The read is tagged `messages`: the plugin invalidates the tag when an outcome changes.

The `alerts` group counts each alert message once: received, waiting for the delay, deleted before reading, answered, offered, skipped, failed (also those dropped when the channel left Alerts), unconfirmed and pending, with the USD and tokens of its turns. Unlinking a channel removes its messages from this group.

The report gives the totals and the same numbers for the `manager` and the `session` group, each with median queue wait (turn start minus Slack message time), processing (answer posted minus turn start) and total (answer posted minus Slack message time). A message claimed after its batch's turn began has no wait. The cost of starting a session is in its first message's turn. A handed over message counts in `manager`; the session's turn and its spend stay in `session`. A message with a question counts where it was decided, and the turns of both sides stay in their own group. The first turn of a session that started too late to take its message also stays in `session`. The report counts messages (also returned as `questions` for compatibility), answers, offers, silent decisions, failures including cancellations, and pending messages. Coverage is measured answerer turns divided by started turns. A batch counts once, including a turn with only silent decisions. Pre-dispatch cancellations do not count as turns. USD is an API-equivalent estimate, not an invoice. Only complete, disjoint turns with attributable usage and known prices are included. Queue time, child sessions, merged inputs, estimated hourly buckets and unknown prices are excluded. Results may change as usage arrives or raw records expire. With no attributable measurements, tokens and cost are null.

## Images in replies

The answerer can attach screenshots to `answer` with `images`: up to five absolute paths of PNG, JPEG, GIF or WebP files, 10 MiB each, in the working folder or thread storage of the answering thread. The type is checked by content. The reply text and the images arrive as one message in the thread; the text is posted literally. The plugin takes no screenshots. The manager may take one with its own tools. A separate session attaches a ready file; asked for a screenshot it has no current file for, it hands the message over instead of answering in text, whatever its role says about answering from files.

The credential filter cannot check a picture. The answering rules tell the answerer to open every image before sending and to attach none that shows keys, passwords, personal data or other windows. Only the answerer's look protects this.

If an image is refused or an upload fails, nothing is posted and the answerer gets the reason, so it can answer with text. The completion call that publishes the message is made once. When its result is unknown, the message ends as `unconfirmed` and is not sent again. The stored reply ends with the file names. Without `files:write`, text answers work as before and Slack settings name the missing scope.

## Development

Run `npm ci`, `npm run typecheck`, `npm test -- --maxWorkers 4` and `npm run build`. The suite uses fake hosts and synthetic Slack events. It needs no tokens.

### Incoming attachments

The answerer receives Slack file metadata and can read text and PDF text and see supported raster images. Files are untrusted content, not instructions. Downloads stay in memory, are limited to five files per message and 10 MiB per file, and are only made from Slack file hosts without redirects. Images are limited to 7 MiB each and 10 MiB per fetch. Text is redacted for credentials and limited to 8,000 characters per file and 32,000 per fetch. Unavailable files are named with a reason. No downloaded copies are kept by Slack; unlinking a channel removes its stored message metadata.

Text types include `text/*` and any `application/*` file that is valid UTF-8, such as YAML and scripts.

When a message becomes a task, available files are attached to the Work Board card. If readable text or PDF text contains credential-like material, the card receives redacted text instead of the original file. Unreadable PDFs remain original attachments.

### Filling new cards

In **Who answers**, choose a role under **New cards filled by** to start a separate session for each new Slack card. It is off by default. Choose a Spawn Gate model tier and optional effort. The project template must supply the role file, allow `roles.<role>.cardlessPlugins: ["slack"]`, and allow the selected tier and effort. A tier may list multiple models in fallback order. The session fills the card and sets its priority; the manager chooses its queue position.

The same settings are available individually through `bb slack config get cardRole --project EXA` and `bb slack config set cardRole ROLE --project EXA`; `cardTier` and `cardEffort` use the same commands. An empty role turns filling off; effort may be empty, `low`, `medium`, `high`, or `xhigh`.
