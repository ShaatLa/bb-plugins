# Task attachments

Read this file when a task needs files or image references.

## Choose the owner

A task key adds a file to the task. A comment ID adds a file to that comment.

For a comment attachment, create the comment as JSON and use its ID:

```sh
comment_id=$(
  bb work-board comment ABC-12 \
    --body "Screenshot of the failing step." \
    --json | jq -r '.comment.id'
)
bb work-board attachment add "$comment_id" --file ./screenshot.png
bb work-board attachment add "$comment_id" --file ./trace.log
```

Use JSON output when another command needs returned attachment data.

## HTML pages

An `.html` or `.htm` file on a task, up to 1 MB, shows on the card as a live page.
The page runs sandboxed, without access to bb or the network: keep styles and
scripts inline, and images, fonts and media as `data:` URLs. Style it with bb's
theme variables such as `--foreground`, `--muted-foreground` and `--border`, so
it follows the light and dark theme. The card sizes the page by its content, so
`100vh` in its CSS means 600 px. A comment's HTML file stays a download.

## Add and remove files

Use repeatable `--attach <path>` with `bb work-board create` for initial files.

List IDs with `bb work-board attachment list <key>`. Remove a file with
`bb work-board attachment remove <attachment-id>`.

The remove command deletes the row and the stored file. It rejects a referenced
file unless `--remove-references` confirms description cleanup.

## Select a machine

The invoking machine owns `--file`, `--attach`, `--out`, `--description-file`,
and `--body-file` paths. In a thread, this is the thread machine.

Outside a thread, these paths use the server machine. Use
`--machine <id-or-name>` for another enrolled machine.
