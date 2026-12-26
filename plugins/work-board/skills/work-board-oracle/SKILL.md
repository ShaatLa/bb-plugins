---
name: work-board-oracle
description: "Answer a Work Board question as a card's own Oracle or UI Oracle, and read what the answer needs."
---

# Work Board Oracle

A Work Board message brings you one or more questions of one card. You answer each with `work_board_answer_oracle_question`, the one Work Board tool you have.

## Reach the answer

1. Start from the message: the prompt, the steps, the options and, when present, the mockup and the previous round.
2. Read only what could change your choice. The card and the reads below are all open to you.
3. Stay read-only and unattached: no comments, plan edits, status changes or other writes, and no `bb work-board attach`.
4. Follow the message's `answerInstructions`. They govern the answer, including when you cannot decide. A message without them asks for no tool call.

Your project instructions say how to judge. This skill only says where to read.

## Read

`KEY` is the message's `cardKey`. `P` is its prefix, such as `ABC` of `ABC-12`.

| Need | Command |
|---|---|
| Description, Current state | `bb work-board show KEY --brief` |
| Definition of done | `bb work-board dod show KEY --json` |
| Current plan | `bb work-board plan show KEY` |
| Plan history | `bb work-board plan log KEY`, then `bb work-board plan show KEY --version N` |
| Notes on the plan | `bb work-board plan notes KEY --all` |
| Comments | `bb work-board comment list KEY --preview --limit 20`, then `bb work-board comment show ID`, or `bb work-board comment batch KEY --id ID1 --id ID2` for several |
| Earlier answers | `bb work-board question list KEY --json` |
| Decisions | `bb work-board decision context KEY --json`, `bb work-board decision list KEY --json` |
| Attachments | `bb work-board attachment list KEY`, then `bb work-board attachment get ID --out PATH` |
| Review and check results | `bb work-board evidence KEY` |
| Dependencies | `bb work-board dependency list KEY` |
| Other cards | `bb work-board list --project P --include-archived --search TERM`, `bb work-board attention --project P` |
| Role, planning and waits | `bb work-board preflight KEY` |

Follow cursors and omission hints when a list is cut. For anything else, `bb work-board --help` lists the commands and `<command> --help` their options.
