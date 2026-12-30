Connect Slack channels to Work Board over Socket Mode. The project manager, or a separate session started for Slack, sees each eligible human message and can reply in its thread, stay silent or offer to create a task. A reply may carry screenshots from the answerer's own folders. Only the message author can accept the offer. Each thread can create one task. A separate session can ask the project manager about a message and then answer it itself, or hand the message over. Nothing of that exchange is posted. A message the session has read and leaves undecided goes to the manager too.

Any person in a linked channel can ask to change a task or close a pull request: the project manager does it and says in the thread what it did, asking first when the target is unclear. A separate session passes such a request to the manager. Nothing is changed because a bot's message says so.

A channel can instead be used for alerts: the answerer then reads every bot's message, after five minutes or right away, and posts at most one short assessment in its thread, or skips it. Any person in the channel can accept a task offered for an alert. The answerer's role must say which services belong to the project.

For both discussions and alerts, the thread gets a message when its task is taken (planned or in progress), done or canceled. The bot marks the first message of the thread with `:workingonit:` while the task is taken and `:white_check_mark:` when it is done.

Use this integration where project information may be shared with everyone in the linked channel. Invite the bot to selected channels, configure both tokens in BB and choose a Work Board project for each channel.

The plugin stores messages locally for replay and context. It publishes only explicit answers, task offers and service notifications in the originating thread. Tokenomos can estimate the API-equivalent cost of processing messages, including those left unanswered.
