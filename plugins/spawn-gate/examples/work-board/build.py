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
    "impl": "Implement the approved plan. Hand over one commit on fresh origin/main without a version bump.",
    "docs": "Edit only documentation, following the card instructions. Hand over one commit on fresh origin/main without a version bump.",
    "review": "Review the exact range below and report actionable findings. Leave the implementation unchanged.",
    "check": "Run the checks or captures in the approved plan. Record the result and supporting evidence on the card.",
    "plan-review": "Wait for the Work Board review assignment, then review the submitted plan version and record your decision on the card.",
}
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


def bb(*args):
    try:
        result = subprocess.run(
            [os.environ.get("BB_CLI", "bb"), *args, "--json"],
            capture_output=True, text=True, timeout=15,
        )
        data = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        raise Refusal("board_unavailable", "Check that the BB server and Work Board are reachable.") from None
    if data.get("error", {}).get("code") == "task_not_found":
        raise Refusal("card_not_found", "Use the key of an existing Work Board task.")
    if result.returncode or data.get("ok") is False:
        raise Refusal("board_unavailable", "Check that the BB server and Work Board are reachable.")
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
    if open_predecessors and role != "plan-review":
        raise Refusal("open_dependency", "Wait until all blocking Work Board tasks are Done.")
    if role == "plan-review" and (not plan or not plan.get("body")):
        raise Refusal("missing_plan", "Save the plan before launching its reviewer.")
    if role not in ("lead", "plan-review") and not exempt and (not plan or plan["state"] != "approved"):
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
        if open_predecessors:
            entries = "\n".join(
                f'- {item["key"]} ({" ".join(item["status"].split())}) — {" ".join(item["title"].split())}'
                for item in open_predecessors
            )
            review = f"\n## Open predecessors\n{entries}\n"
    if reuse_parent and not parent_thread.get("environmentId"):
        raise Refusal("missing_parent_environment", "Launch from a parent thread with an attached BB environment.")
    execution, policy = role_route(config, role, excluded, provider, model, reason)
    key, title = task["key"], " ".join(task["title"].split())
    plan_section = (f"## Plan v{plan['version']} ({plan['state']})\n{quote(plan.get('body') or '')}\n"
                    if plan else "## Plan\nNo plan has been saved.\n" if role == "lead" else "## Plan\nno plan: plan exemption active\n")
    role_rule = ROLE_RULES[role]
    if not plan and exempt:
        role_rule = role_rule.replace("the approved plan", "the card instructions")
    notification = (
        f"If blocked by a concrete problem, such as a failing command or missing plan, notify @thread:{parent} with `bb thread tell {parent} '<blocker>'`.\n"
        if role == "plan-review" else
        f"When done or blocked, notify @thread:{parent} with `bb thread tell {parent} '<result or blocker>'`.\n"
        "Send this message even if your final reply already contains the result.\n"
    )
    brief = (
        f"{key} · {role} · {title}\n\n"
        f"{role_rule}\n"
        f"Keep work within `{scope}`.\n"
        f"{notification}"
        f"{review}\n## Card ({task['status']})\n{quote(task.get('description') or '')}\n\n"
        f"{plan_section}"
    )
    if role == "lead":
        dod = request["workBoard"]["dod"]
        criteria = ("\n".join(quote(f"[{'x' if item['checked'] else ' '}] {item['text']}") for item in dod["items"])
                    if dod is not None else "No Definition of done is configured.")
        brief = (
            f"{key} · lead · {title}\n\nKeep work within `{scope}`.\n"
            "Spawn Gate attaches this session as lead. Start from this brief; read the card later only when notified of new input or the workflow requires a fresh version.\n"
            "Prepare the plan and obtain independent plan review before implementation. Route implementation to an executor and obtain an independent code review; firsthand implementation stays with the executor. "
            "Use Work Board for Current state, evidence, owner decisions and release/install handoff. Follow the project lead rules and Slots limits.\n"
            f"Use `bb work-board update {key} --progress <state>`, `bb work-board evidence {key}`, and `bb work-board question add {key}` at the relevant stages.\n\n"
            f"## Card ({task['status']})\n{quote(task['title'])}\n\n{quote(task.get('description') or '')}\n\n"
            f"## Definition of done\n{criteria}\n\n{plan_section}"
        )
    spawn = {
        **execution, "parentThreadId": parent, "title": f"{key} {role}: {title}"[:120],
        "parentNotifications": "stuck",
    }
    if reuse_parent:
        spawn["environment"] = {"type": "reuse", "environmentId": parent_thread["environmentId"]}
    elif role in {"lead", "impl", "docs", "review"}:
        spawn["environment"] = {"type": "host", "workspace": {"type": "managed-worktree", "baseBranch": {"kind": "default"}}}
    return {"version": 1, "brief": brief, "spawn": spawn, "providerPolicy": policy}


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
    if role not in ROLE_RULES:
        raise Refusal("unknown_role", "Choose lead, impl, docs, review, check or plan-review.")
    try:
        request = json.load(sys.stdin)
    except ValueError:
        request = None
    if not isinstance(request, dict) or type(request.get("version")) is not int or request["version"] != 1 or not all(
        re.fullmatch(pattern, str(request.get(key)))
        for key, pattern in (("projectId", r"proj_[a-z0-9]+"), ("parentThreadId", r"thr_[a-z0-9]+"))
    ):
        raise Refusal("invalid_request", "Run through Spawn Gate with a project and parent thread.")
    card, scope = verified_card(request, args.card[0], role)
    config = read_config(request["projectId"])
    print(json.dumps(assemble(card, config, request, role, provider, model, reason, scope)))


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
