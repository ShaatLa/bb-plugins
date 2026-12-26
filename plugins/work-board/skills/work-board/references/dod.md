# Definition of done

When `dodEnabled` is on, pass one to ten `--dod-item` flags to `create` (including subtasks); epics and older cards are exempt. Read `bb work-board dod show KEY --json`. The lead or manager prepares `work_board_authorize_dod` for the exact `add`, `edit`, `remove`, or `reorder` change and passes the returned reference as `--authorization` to the matching `bb work-board dod` command. Adding the first item with `add` on a card without a Definition of done field creates the field while the card is not an epic, not archived or closed, not started, and has no approved plan or active plan exemption. Reorder supplies every item ID exactly once; the last item cannot be removed. The manager uses the same tool with `kind: "setting"` and `dod setting --project PREFIX --value on|off --authorization REF` to change enrollment. A plan approval or entry into work freezes the list; returning to a configured not-started status unfreezes it. For a check or uncheck, the lead, executor (including impl), QA or manager prepares `work_board_authorize_dod` with `kind: "check"`, `key`, `id`, `checked`, and `detail` (HTTPS evidence URL or same-card comment ID for a check, nonblank reason for an uncheck). Pass the reference to `dod check KEY --id ID --evidence REF --authorization GRANT` or `dod uncheck KEY --id ID --reason TEXT --authorization GRANT`. To check several items of one card, use `work_board_check_dod` instead (below). Checks work while frozen; a real text change clears the check and invalidates outstanding grants. History records evidence and reasons. Completion requires all items checked. A manager can authorize `kind: "override"` with `key`, `target` and `reason`, then pass `--dod-override-reason` and `--dod-authorization` to `update --status`; history records the holder and reason. Marks are not yet serialized in snapshots or archives. The current creation dialog cannot create enrolled cards; use the CLI, RPC, or source-card tool with items. Older snapshot imports work; archive transport of this field is pending.

## Check several items in one call

`work_board_check_dod` marks one to ten items of one card, all or none, as the calling session and without an authorization. The same sessions may use it as for a single check. Read `bb work-board dod show KEY --json`, then pass each item's `id` and `version` with its evidence (HTTPS URL or a comment ID on this card):

```json
{"key": "ABC-12", "items": [
  {"id": "<item id>", "version": "<item version>", "evidence": "https://example.com/run/1"},
  {"id": "<item id>", "version": "<item version>", "evidence": "<comment id>"}
]}
```

The result lists the newly `checked` and the `already` checked IDs. A refusal names the reason and the item at fault, and nothing is marked. A version is refused after the item's text was edited or the item was unchecked: read the list again.
