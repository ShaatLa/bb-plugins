#!/usr/bin/env python3
"""Build a Spawn Gate v1 launch from a Work Board task."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys


ROLE_RULES = {
    "lead": "Lead the card through planning, review, implementation and release.",
    "impl": "Implement the approved plan. Hand over one commit on fresh origin/main.",
    "docs": "Edit only documentation, following the card instructions. Hand over one commit on fresh origin/main.",
    "review": "Review the exact range below and report actionable findings. Leave the implementation unchanged.",
    "check": "Run the checks or captures in the approved plan. Record the result and supporting evidence on the card.",
    "plan-review": "Wait for the Work Board review assignment, then review the submitted plan version and record your decision on the card.",
    "discovery": "Collect only facts about the code this card touches, using the project's code search tools. Propose no solution. End when the Context Pack is saved.",
    "planner": "Write the plan for this card from the task and the Context Pack in this brief, and from the defect report when the brief has one. A defect report is optional. The plan must have `Validation Contract` and `Out of Scope` sections. Ask the owner on the card only if a required input, the task or the Context Pack, is missing. Do not implement.",
    "critic": "Wait for the Work Board review assignment, then review the submitted plan version and record your decision on the card.",
}
PLAN_REVIEWERS = ("plan-review", "critic")
PLANNING_ROLES = ("discovery", "planner", "critic")
CUSTOM_ROLE_RULE = "Do the work your role file describes for this card."
OUTPUT_LIMIT = 1_000_000
RULES_LIMIT = 20_000
NEIGHBORS_LIMIT = 2_000
FOLDERS_LIMIT = 4
IN_WORK_ROLES = ("inProgressStatus", "reviewStatus", "testingStatus", "bugfixStatus")
TASK_KEY = re.compile(r"[A-Z][A-Z0-9]{0,9}-[0-9]{1,12}")
PLUGIN = re.compile(r"[a-z0-9][a-z0-9_-]*")
REVIEW_RANGE = re.compile(r"Review range: ([0-9a-f]{40})\.\.([0-9a-f]{40})(?=\s|$)")


class Refusal(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Arguments(argparse.ArgumentParser):
    def error(self, _message):
        raise Refusal("invalid_arguments", "Pass --card <key> and --role <role>, once each, and optionally --provider <id> [--model <id>] [--reason <text>].")


def board_unavailable():
    return Refusal("board_unavailable", "Check that the BB server is reachable and Work Board is 0.231.0 or later.")


def bb(*args, stdin=None):
    try:
        result = subprocess.run(
            [os.environ.get("BB_CLI", "bb"), *args, "--json"],
            input=stdin, capture_output=True, encoding="utf-8", timeout=15,
        )
        data = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        raise board_unavailable() from None
    if data.get("error", {}).get("code") == "task_not_found":
        raise Refusal("card_not_found", "Use the key of an existing Work Board task.")
    if result.returncode or data.get("ok") is False:
        raise board_unavailable()
    return data


def read_config(project_id):
    default = Path.home() / ".bb" / "spawn-gate" / "work-board" / f"{project_id}.json"
    path = Path(os.environ.get("BB_SPAWN_GATE_WORK_BOARD_CONFIG", default))
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError:
        raise Refusal("config_missing", "Install a readable server-local Work Board builder config.") from None
    except ValueError:
        raise Refusal("invalid_config", "Repair the server-local Work Board builder JSON.") from None
    if not isinstance(data, dict) or not isinstance(data.get("roles"), dict):
        raise Refusal("invalid_config", "Configure roles in the server-local file.")
    if data.get("environment", "managed-worktree") not in ("managed-worktree", "reuse-parent"):
        raise Refusal("invalid_config", "Set environment to managed-worktree or reuse-parent.")
    return data


def verified_card(request, requested_card, role):
    def invalid():
        return Refusal("invalid_request", "Run through a compatible Spawn Gate server with verified Work Board builder authority.")

    bundle = request.get("workBoard")
    if not isinstance(bundle, dict):
        raise invalid()
    card, authority = bundle.get("card"), bundle.get("authority")
    if not isinstance(card, dict) or not isinstance(authority, dict):
        raise invalid()
    task, project = card.get("task"), card.get("project")
    if not isinstance(task, dict) or not isinstance(project, dict):
        raise invalid()
    if type(authority.get("version")) is not int or authority["version"] != 1:
        raise invalid()
    for field, expected in {
        "projectId": request["projectId"], "parentThreadId": request["parentThreadId"],
        "requestedCard": requested_card, "role": role, "cardKey": task.get("key"),
        "taskId": task.get("id"), "trackerId": project.get("id"),
    }.items():
        if not isinstance(expected, str) or not expected or authority.get(field) != expected:
            raise invalid()
    if project.get("linkedBbProjectId") != request["projectId"]:
        raise invalid()
    plugin = authority.get("plugin")
    if not isinstance(plugin, str) or not PLUGIN.fullmatch(plugin) or authority.get("scope") != f"plugins/{plugin}/":
        raise invalid()
    return card, authority["scope"]



def role_route(config, role, excluded, provider, model, reason):
    candidates = config["roles"].get(role)
    if not isinstance(candidates, list) or not 1 <= len(candidates) <= 16 or any(
        not isinstance(item, dict) or set(item) - {"providerId", "model", "reasoningLevel"}
        or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,99}", str(item.get("providerId")))
        or not all(isinstance(value, str) and 1 <= len(value) <= 1000 for value in item.values())
        or "model" not in item
        for item in candidates
    ) or len({item["providerId"] for item in candidates}) != len(candidates):
        raise Refusal("invalid_config", "Set distinct provider IDs and models for each role in the local config.")
    author_fallback = excluded and os.environ.get("BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK") == "1"
    eligible = [item for item in candidates if item["providerId"] != excluded]
    if author_fallback:
        eligible += [item for item in candidates if item["providerId"] == excluded]
    if not eligible:
        raise Refusal("no_eligible_provider", "Configure an eligible reviewer provider distinct from the author's.")
    policy = {"eligible": eligible}
    if author_fallback and any(item["providerId"] == excluded for item in eligible):
        policy["reviewAuthorFallback"] = excluded
    if provider:
        if author_fallback and provider == excluded and not (reason or "").strip():
            raise Refusal("reason_required", "Give a reason for selecting the review author's provider.")
        for item in eligible:
            if item["providerId"] == provider and (model is None or item["model"] == model):
                policy["pinned"] = True
                if reason:
                    policy["reason"] = reason
                return item, policy
        choices = ", ".join(f'{item["providerId"]} ({item["model"]})' for item in eligible)
        raise Refusal("provider_not_allowed", f"Choose an eligible provider and model for {role}: {choices}.")
    return eligible[0], policy


def quote(text):
    return "\n".join(f"> {line}" for line in text.splitlines())


def project_rules(config, role):
    rules = config.get("roleRules")
    if rules is None:
        return None
    invalid = Refusal("invalid_config", f'Set roleRules.{role} to text or {{"file": "<absolute path>"}}: nonempty, at most 20,000 characters and no agent-admission line.')
    if not isinstance(rules, dict):
        raise invalid
    if role not in rules:
        return None
    entry = rules[role]
    if isinstance(entry, dict):
        path = entry.get("file")
        if set(entry) != {"file"} or not isinstance(path, str) or not os.path.isabs(path) or not os.path.isfile(path):
            raise invalid
        try:
            with open(path, encoding="utf-8") as source:
                entry = source.read(RULES_LIMIT + 1)
        except (OSError, UnicodeError):
            raise invalid from None
    if not isinstance(entry, str) or not entry.strip() or len(entry) > RULES_LIMIT or any(
        line.startswith("agent-admission ") for line in entry.splitlines()
    ):
        raise invalid
    return entry.strip()


def plan_author_provider(key, version):
    """Return the provider of the agent that saved this plan version, or None for a person."""
    requested = bb("work-board", "plan", "show", key, "--version", str(version)).get("requested")
    if not isinstance(requested, dict) or requested.get("version") != version:
        raise board_unavailable()
    author = requested.get("author")
    if not isinstance(author, dict) or author.get("kind") not in ("agent", "person"):
        raise board_unavailable()
    if author["kind"] == "person":
        return None
    if not author.get("threadId"):
        raise board_unavailable()
    thread = bb("thread", "show", author["threadId"]).get("thread")
    if not isinstance(thread, dict) or not thread.get("providerId"):
        raise board_unavailable()
    return thread["providerId"]


def current_state(task):
    note = task.get("progressNote")
    if not note:
        return "No Current state is recorded."
    return f"Last report: {task.get('progressKind') or 'untyped'}; updated {task.get('progressUpdatedAt')}.\n{quote(note)}"


def recorded(item, earlier, command, missing):
    if not item:
        return missing
    text = f"{item['author']}, {item['time']}:\n{quote(item['text'])}"
    return f"{text}\nEarlier ones: {earlier}. Read them with `{command}`." if earlier else text


def report_commands(key):
    types = bb("work-board", "report-types", "--project", key.rsplit("-", 1)[0])["types"]
    lines = "".join(
        f"\n- {item['kind']} (to {item['recipient']})" + (f": {' '.join(item['when'].split())}" if item.get("when") else "")
        for item in types
    )
    return (
        f"Report with `bb work-board report {key} --kind <type> --body-file <path>`, which also sets Current state. "
        f"Use `bb work-board evidence {key}` and `bb work-board question add {key}` at the relevant stages.\n"
        f"Report types:{lines}"
    )


def folders(files):
    """Name the folders a PR changes, at most two levels deep."""
    names = sorted({"/".join(item["filename"].split("/")[:-1][:2]) or "." for item in files["entries"]})
    more = len(names) - FOLDERS_LIMIT
    shown = ", ".join(names[:FOLDERS_LIMIT]) + (f" +{more} more" if more > 0 else "")
    return shown + (" (file list truncated)" if files["truncated"] else "")


def neighbor_line(task):
    """One line for a card in work, from Work Board's stored reads only."""
    query = json.dumps({"taskId": task["id"], "reconcile": False})
    threads = bb("plugin", "rpc", "call", "work-board", "listTaskThreads", "--input-file", "/dev/stdin", stdin=query)["taskThreads"]
    lead = next((row["threadId"] for row in threads if row["role"] == "lead" and not row["historicalLead"]), None)
    prs = []
    for entry in bb("work-board", "pr", "list", task["key"])["links"]:
        snapshot = entry["snapshot"]
        if entry["link"]["excluded"] or not snapshot or snapshot["state"] not in ("open", "draft"):
            continue
        files = snapshot.get("files")
        changed = f" [{folders(files)}]" if files and files["entries"] else ""
        prs.append(f"PR {entry['link']['repository']}#{snapshot['number']}{changed}")
    title = " ".join(task["title"].split())
    if len(title) > 60:
        title = f"{title[:59]}…"
    parts = [f"- {task['key']} {title}", f"lead {lead}" if lead else "no lead", "; ".join(prs) or "no open PR"]
    return " · ".join(parts)


def neighbors(card):
    """List the project's other cards in work. The list only informs, so a failed read drops it."""
    try:
        project = card["project"]
        # The policy can name statuses the project does not have, and `list` refuses those.
        roles = {project["workflowPolicy"].get(name) for name in IN_WORK_ROLES}
        statuses = [item["id"] for item in project["statuses"] if item["id"] in roles]
        if not statuses:
            return None
        tasks = bb(
            "work-board", "list", "--project", project["id"], "--type", "task",
            "--status", ",".join(statuses),
        )["tasks"]
        others = [task for task in tasks if task["key"] != card["task"]["key"]]
        lines, size = [], 0
        for task in others:
            line = neighbor_line(task)
            size += len(line) + 1
            if size > NEIGHBORS_LIMIT:
                prefix = card["task"]["key"].rsplit("-", 1)[0]
                lines.append(f"- {len(others) - len(lines)} more: `bb work-board list --project {prefix} --status {','.join(statuses)}`")
                break
            lines.append(line)
    except (Refusal, TypeError, AttributeError, KeyError):
        return None
    return "\n".join(lines) or None


def role_instructions(card, role, exempt):
    task, plan = card["task"], card.get("plan")
    key, rule = task["key"], ROLE_RULES.get(role, CUSTOM_ROLE_RULE)
    if not plan and exempt:
        rule = rule.replace("the approved plan", "the card instructions")
    if role == "lead":
        if exempt:
            route = "This card is exempt from planning: there is no plan and no plan review. Start an executor at once, then obtain an independent code review"
        elif plan and plan["state"] == "approved":
            route = f"Plan v{plan['version']} is already approved: do not prepare or review a plan. Start an executor at once, then obtain an independent code review"
        else:
            route = "Prepare the plan and obtain independent plan review before implementation. Route implementation to an executor and obtain an independent code review"
        return (
            "Spawn Gate attaches this session as lead. "
            f"{route}; firsthand implementation stays with the executor. "
            "Use Work Board for Current state, evidence, owner decisions and release/install handoff. Follow the project lead rules and Slots limits.\n"
            f"{report_commands(key)}"
        )
    if role == "discovery":
        return (
            f"{rule}\nSave the pack with `bb work-board context-pack set {key} --file PATH`. The file is JSON with repository-relative paths:\n"
            '{"scope":["plugins/example"],"files":[{"path":"plugins/example/a.ts","mode":"change","contracts":[{"name":"readThing","consumers":[{"path":"plugins/example/b.ts","line":1}]}]}],"uiComponents":[],"sources":[]}\n'
            "`mode` is `change` or `read`."
        )
    if role == "planner":
        kind = " --kind defect" if plan and plan.get("approvedVersion") else ""
        amendment = " Use `--kind scope` instead only for a new or changed part the owner decided." if kind else ""
        return (
            f"{rule}\nAsk with `bb work-board question add {key} --kind decision --prompt TEXT --option TEXT --option TEXT`.\n"
            f"Save the plan with `bb work-board plan set {key} --file PATH --base-version {plan['version'] if plan else 0} --summary TEXT{kind}`.{amendment}\n"
            f"On a version conflict, read the current plan once with `bb work-board plan show {key}`, reapply your change and retry with that version.\n"
            "If the card is too large for one plan, split it instead: write a JSON file "
            '`[{"title":"…","description":"…","dod":["…"],"dependsOn":[]},{"title":"…","description":"…","dod":["…"],"dependsOn":[0]}]` '
            "with 2 to 4 subcards, where `dependsOn` holds indexes in that array, "
            f"and run `bb work-board plan decompose {key} --file PATH`."
        )
    if role in PLAN_REVIEWERS:
        return (
            f"{rule}\nIf the assignment or a resubmission names another version, read exactly that one with "
            f"`bb work-board plan show {key} --version N`, and the diff it names with `bb work-board plan diff {key} --from A --to N`. This read is allowed."
        )
    return rule


def assemble(card, config, request, role, provider, model, reason, scope):
    task, plan = card["task"], card.get("plan")
    exemption = task.get("planExemption")
    exempt = isinstance(exemption, dict) and exemption.get("active") is True
    parent = request["parentThreadId"]
    if card["project"]["linkedBbProjectId"] != request["projectId"]:
        raise Refusal("wrong_project", "Use a task linked to the launch project's BB project.")
    if task.get("archivedAt") or task["status"] in {"done", "canceled"}:
        raise Refusal("card_closed", "Use an open Work Board task.")
    if task["type"] != "task":
        raise Refusal("unsupported_card_type", "Use the key of a Work Board task within the epic.")
    open_predecessors = [item for item in card["dependencies"]["blockedBy"] if item["status"] != "done"]
    if open_predecessors and role not in ("plan-review", *PLANNING_ROLES):
        raise Refusal("open_dependency", "Wait until all blocking Work Board tasks are Done.")
    if role in PLAN_REVIEWERS and (not plan or not plan.get("body")):
        raise Refusal("missing_plan", "Save the plan before launching its reviewer.")
    if role not in ("lead", "plan-review", *PLANNING_ROLES) and not exempt and (not plan or plan["state"] != "approved"):
        raise Refusal("no_approved_plan", "Get the current plan version approved before launching this role.")
    excluded, review = None, ""
    if role == "review":
        comments = sorted(card["comments"], key=lambda comment: (comment["createdAt"], comment["id"]), reverse=True)
        for comment in comments:
            match = REVIEW_RANGE.match(comment["body"].lstrip())
            author_provider = (comment.get("provider") or {}).get("id")
            if match and comment.get("kind") == "agent" and comment.get("threadId") and author_provider:
                excluded = author_provider
                review = (
                    f"Review only the Git diff for `{match[1]}..{match[2]}`.\n"
                    "Use earlier ranges and findings on the card only as historical context.\n"
                )
                break
        if not review:
            raise Refusal("missing_review_range", "Have the implementation agent post: Review range: <full BASE SHA>..<full HEAD SHA>.")
    reuse_parent = role != "lead" and config.get("environment") == "reuse-parent"
    parent_thread = bb("thread", "show", parent)["thread"] if reuse_parent or role == "plan-review" else {}
    if role == "plan-review":
        excluded = parent_thread["providerId"]
    if reuse_parent and not parent_thread.get("environmentId"):
        raise Refusal("missing_parent_environment", "Launch from a parent thread with an attached BB environment.")
    rules = project_rules(config, role)
    key, title = task["key"], " ".join(task["title"].split())
    if role == "critic":
        excluded = plan_author_provider(key, plan["version"])
    execution, policy = role_route(config, role, excluded, provider, model, reason)

    notification = ""
    if role in PLANNING_ROLES:
        notification = (
            "Send the parent no message: Work Board follows the planning steps itself. Leave your result on the card, then end your turn.\n"
            f"If something stops you, ask the owner on the card with `bb work-board question add {key} --kind decision --prompt TEXT --option TEXT --option TEXT`, then end your turn."
        )
    elif role == "plan-review":
        notification = f"If blocked by a concrete problem, such as a failing command or missing plan, notify @thread:{parent} with `bb thread tell {parent} '<blocker>'`."
    elif role != "lead":
        notification = (
            f"When done or blocked, notify @thread:{parent} with `bb thread tell {parent} '<result or blocker>'`.\n"
            "Send this message even if your final reply already contains the result.\n"
            "Keep results and evidence in a card comment and send one line referencing it; a comment alone does not wake the lead."
        )
    boundary = (
        f"Keep work within `{scope}`.\n"
        "Start from this brief; do not reread the card at start. Read it only when notified of a new comment or answer. Write results to the card."
    )
    sections = [f"{key} · {role} · {title}", role_instructions(card, role, exempt)]
    if rules:
        sections.append(f"## Project rules\n{rules}")
    sections.append(f"{boundary}\n{notification}".rstrip())
    if review:
        sections.append(f"## Review range\n{review.rstrip()}")
    if open_predecessors:
        entries = "\n".join(
            f'- {item["key"]} ({" ".join(item["status"].split())}) — {" ".join(item["title"].split())}'
            for item in open_predecessors
        )
        sections.append(f"## Open predecessors\n{entries}")
    others = neighbors(card) if role == "lead" else None
    if others:
        sections.append(f"## Other cards in work\n{others}")
    description = quote(task.get("description") or "")
    if role == "lead":
        description = f"{quote(task['title'])}\n\n{description}"
    sections.append(f"## Card ({task['status']})\n{description}")
    bundle = request["workBoard"]
    # A previous server sends the Definition of done only to the lead.
    if role == "lead" or "dod" in bundle:
        dod = bundle["dod"]
        criteria = ("\n".join(quote(f"[{'x' if item['checked'] else ' '}] {item['text']}") for item in dod["items"])
                    if dod is not None else "No Definition of done is configured.")
        sections.append(f"## Definition of done\n{criteria}")
    sections.append(f"## Current state\n{current_state(task)}")
    context = bb("work-board", "decision", "context", key)
    sections.append("## Latest decision\n" + recorded(
        context["latestDecision"], context["earlierDecisionCount"], context["decisionHistoryCommand"], "No decision is recorded."))
    sections.append("## Latest owner answer\n" + recorded(
        context["latestOwnerAnswer"], context["earlierOwnerAnswerCount"], context["ownerAnswerHistoryCommand"], "No owner answer is recorded."))
    pack = card.get("contextPack")
    sections.append(f"## Context Pack v{pack['version']}\n{quote(pack['briefText'])}" if pack else "## Context Pack\nNo Context Pack is saved.")
    defect = card.get("defectReport")
    if defect and defect.get("text"):
        sections.append(f"## Defect report\n{quote(defect['text'])}")

    patch, approved = None, plan.get("approvedVersion") if plan else None
    if role in PLAN_REVIEWERS and approved and approved < plan["version"]:
        patch = bb("work-board", "plan", "diff", key, "--from", str(approved), "--to", str(plan["version"])).get("patch")
        if not isinstance(patch, str):
            raise board_unavailable()

    spawn = {
        **execution, "parentThreadId": parent, "title": f"{key} {role}: {title}"[:120],
        "parentNotifications": "stuck",
    }
    if reuse_parent:
        spawn["environment"] = {"type": "reuse", "environmentId": parent_thread["environmentId"]}
    elif role not in ("check", "plan-review"):
        spawn["environment"] = {"type": "host", "workspace": {"type": "managed-worktree", "baseBranch": {"kind": "default"}}}

    # The server refuses oversized output, so whole parts give way to the command that reads them.
    for full_body, full_patch in ((True, True), (True, False), (False, False)):
        parts = list(sections)
        if not plan:
            parts.append("## Plan\nno plan: plan exemption active" if exempt and role not in ("lead", *PLANNING_ROLES)
                         else "## Plan\nNo plan has been saved.")
        else:
            body = quote(plan.get("body") or "") if full_body else (
                f"The plan is too large for this brief. Before you start, read it with `bb work-board plan show {key} --version {plan['version']}`; this read is allowed.")
            parts.append(f"## Plan v{plan['version']} ({plan['state']})\n{body}")
        if patch is not None:
            diff = quote(patch) if full_patch else (
                f"The diff is too large for this brief. Before reviewing, read it with `bb work-board plan diff {key} --from {approved} --to {plan['version']}`; this read is allowed.")
            parts.append(f"## Review diff v{approved} to v{plan['version']}\n{diff}")
        result = {"version": 1, "brief": "\n\n".join(parts) + "\n", "spawn": spawn, "providerPolicy": policy}
        output = json.dumps(result, ensure_ascii=False).encode("utf-8", "replace")
        if len(output) <= OUTPUT_LIMIT:
            break
    return output


def main():
    parser = Arguments(allow_abbrev=False, add_help=False)
    parser.add_argument("--card", required=True, action="append")
    parser.add_argument("--role", required=True, action="append")
    parser.add_argument("--provider", action="append")
    parser.add_argument("--model", action="append")
    parser.add_argument("--reason", action="append")
    args = parser.parse_args()
    for option in (args.provider, args.model):
        if option is not None and (len(option) != 1 or not option[0].strip()):
            parser.error(None)
    if args.reason is not None and len(args.reason) != 1:
        parser.error(None)
    provider = args.provider[0] if args.provider else None
    model = args.model[0] if args.model else None
    reason = args.reason[0].strip() if args.reason else None
    if provider and not reason:
        raise Refusal("reason_required", "Give a reason for selecting a provider.")
    if args.reason is not None and not reason:
        parser.error(None)
    if (model is not None or reason is not None) and not provider:
        parser.error(None)
    if reason and len(reason.encode("utf-16-le")) // 2 > 2000:
        raise Refusal("invalid_arguments", "Use at most 2,000 characters for --reason.")
    if provider and os.environ.get("BB_SPAWN_GATE_ORDERED_FALLBACK") != "1":
        raise Refusal("invalid_arguments", "Upgrade Spawn Gate before using provider pins.")
    if len(args.card) != 1 or len(args.role) != 1 or not TASK_KEY.fullmatch(args.card[0]):
        parser.error(None)
    role = args.role[0]
    try:
        request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except ValueError:
        request = None
    if not isinstance(request, dict) or type(request.get("version")) is not int or request["version"] != 1 or not all(
        re.fullmatch(pattern, str(request.get(key)))
        for key, pattern in (("projectId", r"proj_[a-z0-9]+"), ("parentThreadId", r"thr_[a-z0-9]+"))
    ):
        raise Refusal("invalid_request", "Run through Spawn Gate with a project and parent thread.")
    card, scope = verified_card(request, args.card[0], role)
    config = read_config(request["projectId"])
    if role not in config["roles"]:
        known = ", ".join(config["roles"])
        raise Refusal("unknown_role", f"Choose one of: {known}." if known else "No roles are configured in the builder config.")
    sys.stdout.buffer.write(assemble(card, config, request, role, provider, model, reason, scope) + b"\n")


if __name__ == "__main__":
    try:
        main()
    except (TypeError, ValueError, AttributeError, KeyError, IndexError):
        print('{"reasonCode":"builder_error"}', file=sys.stderr)
        print("The Work Board payload could not be read. Inspect the card and the local builder config.", file=sys.stderr)
        sys.exit(1)
    except Refusal as error:
        print(json.dumps({"reasonCode": error.code}), file=sys.stderr)
        print(error, file=sys.stderr)
        sys.exit(1)
