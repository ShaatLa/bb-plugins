import { PluginCliError, cliCommand, type BbPluginApi, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import type { createPlanReviewFlow, registerHandlers } from "../api";
import { PLAN_BATCH_MAX_BYTES, PLAN_EDIT_KINDS, planBatchEditsSchema, planReviewerInputSchema, tasksRpcContract, type PlanAuthor, type PlanRecap, type SaveTaskPlanInput, type Task } from "../shared/contract";
import { getSection, recapAdvisory } from "../shared/plan";
import { noticeSentence } from "../plans/scope-notice";
import { PLAN_MECHANICAL_HINT } from "../plans/iteration-limit";
import { buildRecapNotesBlock, orderRecapNotes, parseRecapNoteNumber, recapNoteLabel, recapNotesHandoffLines } from "../shared/recap-notes";
import { iterationHoldInstruction, buildFeedbackBody, noteLabel, orderNotes, parseNoteNumber, PLAN_NOTE_KINDS, renderNote } from "../shared/plan-notes";
import { taskPlanMarkdownLink } from "../shared/task-link";
import { oneLine, table } from "./format";

type Domain = ReturnType<typeof registerHandlers>;

/** The shared CLI helpers of cli/index.ts, passed in so this file stays free of import cycles. */
export interface PlanCliDeps {
  bb: BbPluginApi;
  domain: Domain;
  /** Reviewer commands and decisions; not part of the RPC contract. */
  review: ReturnType<typeof createPlanReviewFlow>;
  guard: (action: () => Promise<string | PluginCliResult>) => Promise<PluginCliResult>;
  resolveTask: (domain: Domain, address: string) => Promise<Task>;
  resolveClientHostId: (bb: BbPluginApi, domain: Domain, machine: string | undefined, ctx: PluginCliContext) => Promise<string | undefined>;
  readTextOption: (
    bb: BbPluginApi,
    ctx: PluginCliContext,
    hostId: string | undefined,
    inline: string | undefined,
    file: string | undefined,
  ) => Promise<string | undefined>;
  taskAuthor: (ctx: PluginCliContext) => string;
  keyPositional: { readonly name: "key-or-id"; readonly description: string; readonly required: true };
  jsonOption: { type: "boolean"; description: string };
  machineOption: { type: "string"; placeholder: string; description: string };
}

const MAX_VERSION = 1_000_000;
const lines = (added: number, removed: number) => `+${added} −${removed} lines`;
/** Where the owner is with the Recap: approved (read, in a project without the gate), asked for changes, changed since he decided, or not decided yet. */
const recapStateText = (recap: PlanRecap) => {
  if (!recap.body) return "none";
  if (recap.changesRequested?.revision === recap.revision) return `the owner asked for changes: ${recap.changesRequested.comment}`;
  if (recap.refreshRequired) return "owed a refresh after a scope change: save a new Overview";
  const verb = recap.approvalRequired ? "approved" : "read";
  if (recap.approved) return `${verb} by ${recap.acknowledgedBy} · ${recap.acknowledgedAt}`;
  return recap.acknowledgedAt ? `changed since the owner ${verb} it` : `not ${verb} by the owner yet`;
};

export function planCommands(deps: PlanCliDeps) {
  const { bb, domain, review, guard, resolveTask, resolveClientHostId, readTextOption, taskAuthor } = deps;
  const common = { json: deps.jsonOption };
  const writeOptions = {
    "base-version": { type: "integer" as const, min: 0, max: MAX_VERSION, required: true as const, placeholder: "N", description: "Plan version you edited from (0 for the first version); `plan show` prints it" },
    summary: { type: "string" as const, required: true as const, description: "What changed, up to 300 characters" },
    kind: { type: "enum" as const, values: PLAN_EDIT_KINDS, description: `Required after approval when Plan freeze is on: defect is a fix within the approved scope (review the diff), scope is a new or changed part (review the whole plan). ${PLAN_MECHANICAL_HINT} Ignored when Plan freeze is off.` },
    json: deps.jsonOption,
  };
  // A call from a bb thread is an agent's even when the context carries no thread id but the environment does, like the other commands.
  const authorOf = (ctx: PluginCliContext): PlanAuthor => {
    const threadId = ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
    return { kind: threadId ? "agent" : "person", threadId, name: taskAuthor(ctx) };
  };
  const fail = (message: string, code?: string): never => {
    throw new PluginCliError(message, code ? { code } : undefined);
  };

  /** The calling thread of a reviewer command; a call without one is refused. */
  function reviewerOf(ctx: PluginCliContext): PlanAuthor {
    if (!ctx.threadId) return fail("Reviewer commands run from the reviewer's own bb thread; this call has no thread id", "no_thread");
    return authorOf(ctx);
  }
  const versionOption = { type: "integer" as const, min: 1, max: MAX_VERSION, required: true as const, placeholder: "N", description: "The plan version you read; a decision on any other version is refused" };
  /** Note numbers such as `N1 3`, as printed by `plan notes`. */
  function noteNumbers(key: string, tokens: readonly string[]): number[] {
    if (tokens.length === 0) return fail("Name at least one note, for example N1", "missing_required");
    return tokens.map((token) => parseNoteNumber(token) ?? fail(`"${token}" is not a note number; use N1, N2 … as printed by \`bb work-board plan notes ${key} --all\``, "invalid_value"));
  }
  /** Who got a result, and what to do by hand when someone did not. A failed delivery never undoes the decision. */
  function deliveryReport(key: string, version: number, verdict: string, deliveries: ReadonlyArray<{ role: "actor" | "copy"; delivered: string; threadId: string | null }>): string {
    const lines = deliveries.map((entry) =>
      entry.delivered === "sent" ? `${entry.role === "actor" ? "Notified" : "Copy sent to"} ${entry.threadId}` : `Not delivered${entry.threadId ? ` to ${entry.threadId}` : ""} (${entry.delivered})`,
    );
    const missed = deliveries.filter((entry) => entry.delivered !== "sent");
    if (missed.length)
      lines.push(
        `Saved, but tell ${missed.map((entry) => entry.threadId ?? "the plan author").join(", ")} yourself: ${key} plan v${version} ${verdict}. They read it with \`bb work-board plan show ${key}\` and \`bb work-board plan notes ${key} --all\`.`,
      );
    return lines.join("\n");
  }

  /** Unwraps a mutation result; refusals keep their multi-line message for the agent. */
  function unwrap<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
    if (!result.ok) {
      const { error } = result as unknown as { error: { code: string; message: string } };
      return fail(error.message, error.code);
    }
    return result as Extract<T, { ok: true }>;
  }

  async function save(
    input: { positionals: { "key-or-id": string }; options: { "base-version": number; summary: string; kind?: "defect" | "scope"; json?: boolean } },
    ctx: PluginCliContext,
    edit: (taskId: string) => Omit<SaveTaskPlanInput, "taskId" | "baseVersion" | "summary" | "author">,
  ) {
    const task = await resolveTask(domain, input.positionals["key-or-id"]);
    const saved = tasksRpcContract.saveTaskPlan.output.parse(
      await domain.saveTaskPlan(
        tasksRpcContract.saveTaskPlan.input.parse({
          ...edit(task.id),
          taskId: task.id,
          baseVersion: input.options["base-version"],
          summary: input.options.summary,
          author: authorOf(ctx),
          ...(input.options.kind ? { editKind: input.options.kind } : {}),
        }),
      ),
    );
    const result = unwrap(saved);
    const version = result.version!;
    const summary = `${task.key} plan saved as v${version.version} · ${lines(version.added, version.removed)} · state ${result.plan.state}. Next edit: --base-version ${version.version}`;
    // Printed only for a move that was committed with this save.
    // A defect fix of a frozen plan goes back to review as the diff from its approved version.
    const defect = result.defectFixOf === null ? "" : `\nSubmit it for review of the diff from v${result.defectFixOf}: bb work-board plan submit ${task.key} [--reviewer <thread>]`;
    // A scope change is saved; the review is a full one, and the lead updates the Recap after the approval.
    const scopeOverview = result.plan.recap !== null;
    const scope = result.scopeChange ? `\nScope change of approved v${result.plan.approvedVersion} saved. It needs a full review: bb work-board plan submit ${task.key} [--reviewer <thread>]${scopeOverview ? "; after the approval, update the Overview for the owner" : ""}. ${noticeSentence(result.scopeChange.notice)}` : "";
    return input.options.json ? JSON.stringify({ plan: result.plan, version, movedTo: result.movedTo, approvedVersion: result.plan.approvedVersion, ...(result.scopeChange ? { notice: result.scopeChange.notice } : {}) }) : `${result.movedTo ? `${summary}\n${task.key} moved to ${result.movedTo.label}` : summary}${defect}${scope}`;
  }

  /** Text from a file on the calling machine, or inline when no file is given. */
  async function body(ctx: PluginCliContext, machine: string | undefined, file: string | undefined, inline?: string) {
    const hostId = file === undefined ? undefined : await resolveClientHostId(bb, domain, machine, ctx);
    return readTextOption(bb, ctx, hostId, inline, file);
  }

  /** The manifest of `plan edit --edits-file`: a strict JSON array, checked before anything is sent. */
  function parseEdits(text: string | undefined) {
    if (new TextEncoder().encode(text ?? "").length > PLAN_BATCH_MAX_BYTES) return fail(`--edits-file exceeds ${PLAN_BATCH_MAX_BYTES / 1024} KiB`, "invalid_value");
    let raw: unknown;
    try {
      raw = JSON.parse(text ?? "");
    } catch {
      // The parser's own message quotes the source around the error, which is unguarded draft text.
      return fail("--edits-file is not valid JSON", "invalid_value");
    }
    const parsed = planBatchEditsSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    // Only the position and a fixed reason are reported: a schema message may quote the input.
    const issue = parsed.error.issues[0]!;
    const reason = { invalid_type: "wrong type", too_small: "too few edits", too_big: "too many edits", custom: issue.message /* our two fixed refinements: Unknown field, size */ }[issue.code as string] ?? "invalid";
    const at = typeof issue.path[0] === "number" ? `edit ${issue.path[0] + 1}: ` : "";
    return fail(`--edits-file must be an array of 1-32 edits, each {"op":"section","section","body"} or {"op":"fragment","find","replace"} with no other fields; ${at}${reason}`, "invalid_value");
  }

  const noPlan = (key: string) => `${key} has no plan yet; create it with \`bb work-board plan set ${key} --file plan.md --base-version 0 --summary "..."\``;

  return {
    plan: cliCommand({
      summary: "Task plan: one versioned Markdown document per task",
      hidden: true,
      description: [
        "Subcommands:",
        "  bb work-board plan show KEY [--section HEADING] [--version N]",
        "  bb work-board plan set KEY (--file PATH | --body TEXT) --base-version N --summary TEXT",
        "  bb work-board plan edit KEY --section HEADING (--file PATH | --body TEXT) --base-version N --summary TEXT",
        "  bb work-board plan edit KEY --find-file PATH --replace-file PATH --base-version N --summary TEXT",
        "  bb work-board plan edit KEY --edits-file edits.json --base-version N --summary TEXT   (1-32 edits as one version; see plan edit --help)",
        "  bb work-board plan restore KEY --version N --base-version N --summary TEXT",
        "  bb work-board plan recap KEY [--file PATH | --body TEXT | --clear]   (strict planning: the Overview for the owner, a field of the plan; no version, any state; no input prints it)",
        "  bb work-board plan log KEY",
        "  bb work-board plan diff KEY [--from N] [--to M]",
        "  bb work-board plan submit KEY --reviewer owner|thr_x [--dedicated-reviewer]   (owner only when the user asked to approve the plan; spawn a fresh reviewer thread for the review and pass the flag, and it is archived after it approves)",
        "  bb work-board plan notes KEY [--all]",
        "  bb work-board plan reply KEY N1 --body TEXT [--addressed]",
        "  bb work-board plan recap-notes KEY [--all] [--json]   (the owner's notes on the Overview, in Overview order)",
        "  bb work-board plan recap-reply KEY R1 --body TEXT [--addressed] [--json]",
        "  bb work-board plan reviews KEY",
        "Reviewer commands, from the reviewer thread only (every one takes --version N, the version you read):",
        '  bb work-board plan note KEY --version N --body TEXT [--quote TEXT [--section HEADING]] [--kind comment|remove|general]',
        "  bb work-board plan feedback KEY --version N",
        "  bb work-board plan dismiss KEY N1 … --version N",
        "  bb work-board plan resolve KEY N1 … --version N",
        "  bb work-board plan reopen KEY N1 … --version N",
        "  bb work-board plan approve KEY --version N [--note TEXT]",
      ].join("\n"),
      positionals: [{ name: "subcommand", description: "show, set, edit, restore, recap, log, diff, submit, notes, reply, recap-notes, recap-reply, reviews, note, feedback, dismiss, resolve, reopen or approve", variadic: true }],
      options: common,
      run(input) {
        const [subcommand] = input.positionals.subcommand;
        if (subcommand === undefined) return { exitCode: 1, stdout: input.help };
        throw new PluginCliError(`unknown command: plan ${subcommand}`, { code: "unknown_command", hint: "run bb work-board plan --help for its subcommands" });
      },
    }),
    "plan show": cliCommand({
      summary: "Print the task plan with its version, state and the base version for the next edit",
      positionals: [deps.keyPositional],
      options: {
        section: { type: "string", placeholder: "heading", description: 'Only this section, by heading text or "Parent > Child" path' },
        version: { type: "integer", min: 1, max: MAX_VERSION, placeholder: "N", description: "An earlier version instead of the current one" },
        approved: { type: "boolean", description: "The approved version (`approvedVersion`) instead of the current one; fails when the plan was never approved" },
        ...common,
      },
      constraints: [{ kind: "at-most-one", options: ["version", "approved"] }],
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          let version = input.options.version;
          if (input.options.approved) {
            const head = tasksRpcContract.getTaskPlan.output.parse(await domain.getTaskPlan({ taskId: task.id })).plan;
            if (!head || head.approvedVersion === null) return fail(`${task.key} has no approved plan version`, "plan_not_approved");
            version = head.approvedVersion;
          }
          const { plan } = tasksRpcContract.getTaskPlan.output.parse(await domain.getTaskPlan({ taskId: task.id, version }));
          if (!plan) return input.options.json ? JSON.stringify({ plan: null }) : fail(noPlan(task.key), "plan_not_found");
          let text = plan.requested.body;
          if (input.options.section !== undefined) {
            try {
              text = getSection(text, input.options.section);
            } catch (error) {
              return fail(error instanceof Error ? error.message : String(error), "section_not_found");
            }
          }
          if (input.options.json)
            return JSON.stringify({ taskKey: task.key, recapWarning: recapAdvisory(task.key, plan), plan: { ...plan, requested: undefined }, requested: { ...plan.requested, body: undefined }, section: input.options.section ?? null, body: text });
          const historical = plan.requested.version !== plan.version;
          const recap = plan.recap;
          const missing = recapAdvisory(task.key, plan);
          return [
            `Plan v${plan.version} · ${plan.state}${plan.paused ? (plan.pausedOnOracle ? " · waiting for Oracle" : " · waiting for the owner's decision") : ""} · updated ${plan.updatedAt} by ${plan.updatedBy.name}${plan.noteCounts.open ? ` · ${plan.noteCounts.open} open note${plan.noteCounts.open === 1 ? "" : "s"}` : ""}`,
            `Next edit: --base-version ${plan.version}`,
            ...(recap ? [missing ?? `Overview r${recap.revision}: ${recapStateText(recap)}`] : []),
            ...(historical ? [`Showing historical v${plan.requested.version} (${plan.requested.summary}); do not use it as a base version`] : []),
            ...(input.options.section !== undefined ? [`Section: ${input.options.section}`] : []),
            "",
            text,
          ].join("\n");
        });
      },
    }),
    "plan set": cliCommand({
      summary: "Replace the whole plan (the first version uses --base-version 0)",
      positionals: [deps.keyPositional],
      options: {
        file: { type: "string", placeholder: "path", description: "Markdown file with the full plan" },
        body: { type: "string", description: "The full plan as text" },
        machine: deps.machineOption,
        ...writeOptions,
      },
      constraints: [{ kind: "exactly-one", options: ["file", "body"] }],
      run(input, ctx) {
        return guard(async () => {
          const text = await body(ctx, input.options.machine, input.options.file, input.options.body);
          return save(input, ctx, () => ({ op: "replace", body: text! }));
        });
      },
    }),
    "plan edit": cliCommand({
      summary: "Edit one section (by heading) or one exact fragment of the plan, or several as one version (--edits-file)",
      positionals: [deps.keyPositional],
      options: {
        section: { type: "string", placeholder: "heading", description: 'Heading text or "Parent > Child" path; the replacement covers the heading line too, and an empty one deletes the section' },
        file: { type: "string", placeholder: "path", description: "Markdown file with the new section" },
        body: { type: "string", description: "The new section as text" },
        "find-file": { type: "string", placeholder: "path", description: "File with the exact text to replace; it must occur exactly once in the plan" },
        "replace-file": { type: "string", placeholder: "path", description: "File with the replacement text (may be empty)" },
        "edits-file": {
          type: "string",
          placeholder: "path",
          description: `JSON file with 1-32 edits, at most ${PLAN_BATCH_MAX_BYTES / 1024} KiB: [{"op":"section","section":"Heading","body":"Markdown"},{"op":"fragment","find":"Exact text","replace":"Markdown"}]. They apply in order to the evolving plan and save as one version with one summary; if any fails, nothing is saved. Not combined with --section, --find-file, --replace-file, --file or --body`,
        },
        machine: deps.machineOption,
        ...writeOptions,
      },
      constraints: [
        { kind: "exactly-one", options: ["section", "find-file", "edits-file"] },
        { kind: "at-most-one", options: ["file", "body"] },
        { kind: "requires", option: "find-file", needs: ["replace-file"] },
        { kind: "requires", option: "replace-file", needs: ["find-file"] },
      ],
      run(input, ctx) {
        return guard(async () => {
          const { section } = input.options;
          if (input.options["edits-file"] !== undefined) {
            const clash = (["file", "body", "replace-file"] as const).filter((name) => input.options[name] !== undefined);
            if (clash.length) fail(`--edits-file carries every edit itself; do not combine it with ${clash.map((name) => `--${name}`).join(", ")}`, "invalid_value");
            const edits = parseEdits(await body(ctx, input.options.machine, input.options["edits-file"]));
            return save(input, ctx, () => ({ op: "batch", edits }));
          }
          if (section !== undefined) {
            if (input.options.file === undefined && input.options.body === undefined) fail("--section needs the new section from --file or --body", "missing_required");
            const text = await body(ctx, input.options.machine, input.options.file, input.options.body);
            return save(input, ctx, () => ({ op: "section", section, body: text! }));
          }
          if (input.options.file !== undefined || input.options.body !== undefined) fail("--find-file edits take --replace-file, not --file or --body", "invalid_value");
          const find = await body(ctx, input.options.machine, input.options["find-file"]);
          const replace = await body(ctx, input.options.machine, input.options["replace-file"]);
          return save(input, ctx, () => ({ op: "fragment", find: find!, replace: replace! }));
        });
      },
    }),
    "plan restore": cliCommand({
      summary: "Make an earlier version the newest one (history is kept)",
      positionals: [deps.keyPositional],
      options: {
        version: { type: "integer", min: 1, max: MAX_VERSION, required: true, placeholder: "N", description: "Version to restore" },
        ...writeOptions,
      },
      run(input, ctx) {
        return guard(() => save(input, ctx, () => ({ op: "restore", restoreVersion: input.options.version })));
      },
    }),
    "plan recap": cliCommand({
      summary: "Strict planning: set, print or clear the plan's Overview (what the owner gets and sees, scope limits, assumptions). Use short Markdown headings, sentences or bullets, and inline code for paths and commands. Skip tables.",
      description: "Edit the Overview in place: change only what changed and keep the rest word for word.",
      positionals: [deps.keyPositional],
      options: {
        file: { type: "string", placeholder: "path", description: "Markdown file with the Overview, at most 4 KB" },
        body: { type: "string", description: "The Overview as text, at most 4 KB" },
        clear: { type: "boolean", description: "Remove the Overview" },
        machine: deps.machineOption,
        ...common,
      },
      constraints: [{ kind: "at-most-one", options: ["file", "body", "clear"] }],
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          if (input.options.file === undefined && input.options.body === undefined && !input.options.clear) {
            const { plan } = tasksRpcContract.getTaskPlan.output.parse(await domain.getTaskPlan({ taskId: task.id }));
            if (!plan) return input.options.json ? JSON.stringify({ taskKey: task.key, recap: null }) : fail(noPlan(task.key), "plan_not_found");
            if (input.options.json) return JSON.stringify({ taskKey: task.key, recap: plan.recap, recapWarning: recapAdvisory(task.key, plan) });
            if (!plan.recap?.body) return recapAdvisory(task.key, plan) ?? `${task.key} has no Overview`;
            return `Overview r${plan.recap.revision} by ${plan.recap.updatedBy} · ${plan.recap.updatedAt} · ${recapStateText(plan.recap)}\n\n${plan.recap.body}`;
          }
          const text = input.options.clear ? null : await body(ctx, input.options.machine, input.options.file, input.options.body);
          const result = unwrap(tasksRpcContract.setPlanRecap.output.parse(await domain.setPlanRecap({ taskId: task.id, body: text ?? null, author: authorOf(ctx), includeRewriteWarning: true })));
          if (input.options.json) return JSON.stringify({ plan: result.plan, revision: result.revision, ...(result.rewriteWarning ? { rewriteWarning: result.rewriteWarning } : {}) });
          const success = `${task.key} Overview ${input.options.clear ? "cleared" : "saved"} as r${result.revision}`;
          const warning = result.rewriteWarning;
          if (!warning) return success;
          const omitted = warning.additionalParagraphCount ? ` (and ${warning.additionalParagraphCount} more)` : "";
          return `${success}\nCompared with acknowledged r${warning.baselineRevision}, ${warning.changedWordPercent}% of the new text's words are outside verbatim aligned blocks. Paragraphs ${warning.paragraphs.join(", ")}${omitted} may have been reworded. Keep unchanged paragraphs word for word. A paragraph whose content really changed may be rewritten. If the rewrite was incidental, resubmit with bb work-board plan recap ${task.key} --file PATH.`;
        });
      },
    }),
    "plan exemption": cliCommand({
      summary: "Fast path: record (--set) or clear (--clear) that a card without a plan may enter any open status requiring an approved plan (closed statuses excluded); with neither, print its record",
      description: "Needs a one-use authorization prepared with the work_board_authorize_plan_exemption tool by the project's manager (or the card's active lead, when the owner's planExemptionPolicy allows it). The first plan saved on the card clears the exemption. Done keeps its approval or QA evidence rule.",
      positionals: [deps.keyPositional],
      options: {
        set: { type: "boolean", description: "Record the exemption" },
        clear: { type: "boolean", description: "Clear the exemption" },
        reason: { type: "string", placeholder: "text", description: "Why, one line of at most 512 bytes (required with --set or --clear)" },
        authorization: { type: "string", placeholder: "id", description: "The one-use authorization prepared with the work_board_authorize_plan_exemption tool" },
        ...common,
      },
      constraints: [{ kind: "at-most-one", options: ["set", "clear"] }],
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          if (!input.options.set && !input.options.clear) {
            if (input.options.reason !== undefined || input.options.authorization !== undefined) return fail("--reason and --authorization apply to --set or --clear; give one of them", "invalid_option");
            const record = task.planExemption ?? null;
            if (input.options.json) return JSON.stringify({ taskKey: task.key, planExemption: record });
            return record ? `${task.key} plan exemption: ${record.active ? "active" : "inactive"} · ${record.reason} · @thread:${record.byThreadId} · ${record.at}` : `${task.key} has no plan exemption`;
          }
          if (input.options.reason === undefined) return fail("--reason is required with --set and --clear", "missing_required");
          if (!input.options.authorization) return fail("--authorization is required: prepare one with the work_board_authorize_plan_exemption tool", "missing_required");
          const { task: updated } = tasksRpcContract.setTaskPlanExemption.output.parse(await domain.setTaskPlanExemption({ taskId: task.id, enabled: input.options.set === true, reason: input.options.reason, authorization: input.options.authorization }));
          if (input.options.json) return JSON.stringify({ taskKey: updated.key, planExemption: updated.planExemption ?? null });
          return input.options.set ? `${updated.key} plan exemption recorded` : `${updated.key} plan exemption cleared`;
        });
      },
    }),
    "plan log": cliCommand({
      summary: "List plan versions: who changed what and how much",
      positionals: [deps.keyPositional],
      options: common,
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const { plan, versions } = tasksRpcContract.listTaskPlanVersions.output.parse(await domain.listTaskPlanVersions({ taskId: task.id }));
          if (input.options.json) return JSON.stringify({ plan, versions });
          if (!plan) return noPlan(task.key);
          return table(
            ["VERSION", "WHEN", "AUTHOR", "OP", "CHANGE", "SUMMARY"],
            versions.map((version) => [`v${version.version}`, version.createdAt, version.author.name, version.target ? `${version.op} ${version.target}` : version.op, lines(version.added, version.removed), version.summary]),
            "(none)",
          );
        });
      },
    }),
    "plan diff": cliCommand({
      summary: "Unified line diff between two versions (default: previous → current)",
      positionals: [deps.keyPositional],
      options: {
        from: { type: "integer", min: 0, max: MAX_VERSION, placeholder: "N", description: "Older version (0 is the empty plan)" },
        to: { type: "integer", min: 1, max: MAX_VERSION, placeholder: "M", description: "Newer version (default: current)" },
        ...common,
      },
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const result = tasksRpcContract.diffTaskPlan.output.parse(await domain.diffTaskPlan({ taskId: task.id, from: input.options.from, to: input.options.to }));
          return input.options.json ? JSON.stringify(result) : `${task.key} plan v${result.from} → v${result.to} · ${lines(result.added, result.removed)}\n${result.patch}`;
        });
      },
    }),
    "plan submit": cliCommand({
      summary: "Submit the plan for review by a reviewer thread, or by the owner when the user asked to approve it",
      positionals: [deps.keyPositional],
      options: {
        reviewer: {
          type: "string",
          placeholder: "owner|thr_x",
          description: "Who approves the plan: a reviewer thread, or `owner` only when the user asked to approve the plan. Required on the first submit; later it defaults to the current reviewer. Another reviewer takes the review over",
        },
        "dedicated-reviewer": {
          type: "boolean",
          description: "The reviewer thread was spawned only for this review: it is archived after it approves the plan (when the project allows it). Pass it on every submit that should count; a reused thread is never archived",
        },
        ...common,
      },
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          let reviewer: string | undefined;
          if (input.options.reviewer !== undefined) {
            const parsed = planReviewerInputSchema.safeParse(input.options.reviewer);
            if (!parsed.success) return fail(`--reviewer: ${parsed.error.issues[0]?.message ?? "invalid"}`, "invalid_value");
            reviewer = parsed.data;
          }
          // Notes sent to the author and nobody answered: submitting does not refuse, but the agent should know.
          // A new version already moved the plan from changes_requested back to draft, so the notes decide, not the state.
          const unanswered = (await domain.listPlanNotes({ taskId: task.id })).notes.filter((note) => note.state === "sent");
          const result = unwrap(tasksRpcContract.submitTaskPlan.output.parse(await domain.submitTaskPlan({ taskId: task.id, author: authorOf(ctx), ...(reviewer ? { reviewer } : {}), ...(input.options["dedicated-reviewer"] ? { dedicatedReviewer: true } : {}) })));
          if (input.options.json) return JSON.stringify({ plan: result.plan, outcome: result.outcome, delivered: result.delivered, deliveryHint: result.deliveryHint, unansweredNotes: unanswered.map((note) => note.number) });
          const asked = result.plan.reviewer.kind === "thread" ? result.plan.reviewer.threadId : "the owner";
          const headline = {
            submitted: `${task.key} plan v${result.plan.version} submitted for review by ${asked}`,
            resent: `${task.key} plan v${result.plan.version} is already in review by ${asked}; the wake was sent again`,
            reassigned: `${task.key} plan v${result.plan.version}: review reassigned to ${asked}`,
          }[result.outcome];
          const delivery = result.delivered === "sent" ? `Reviewer ${asked} notified` : result.delivered === "failed" ? `Reviewer ${asked} not notified: ${result.deliveryHint}` : "The owner reviews it in the Plan tab";
          const warning = unanswered.length
            ? `\nWarning: ${unanswered.length} note${unanswered.length === 1 ? " is" : "s are"} still unanswered: ${unanswered.map((note) => noteLabel(note.number)).join(", ")}. Answer each with \`bb work-board plan reply ${task.key} N1 --body "…" --addressed\`.`
            : "";
          const hint = result.plan.reviewer.kind === "thread" && result.outcome !== "resent" && !input.options["dedicated-reviewer"]
            ? "\nTip: spawn a fresh reviewer thread for each review and pass --dedicated-reviewer; that reviewer is archived after it approves (a reused thread never is)."
            : "";
          return `${oneLine(headline)}\n${delivery}${warning}${hint}`;
        });
      },
    }),
    "plan notes": cliCommand({
      summary: "The notes on the plan (the owner's and the reviewer's): the open ones by default, in the order of the review message",
      positionals: [deps.keyPositional],
      options: {
        all: { type: "boolean", description: "Every note with its state and your reply, not only the sent ones you have not answered" },
        ...common,
      },
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const { plan } = tasksRpcContract.getTaskPlan.output.parse(await domain.getTaskPlan({ taskId: task.id }));
          if (!plan) return input.options.json ? JSON.stringify({ taskKey: task.key, version: null, notes: [] }) : fail(noPlan(task.key), "plan_not_found");
          const { notes } = tasksRpcContract.listPlanNotes.output.parse(await domain.listPlanNotes({ taskId: task.id }));
          const ordered = orderNotes(input.options.all ? notes : notes.filter((note) => note.state === "sent"), plan.requested.body);
          if (input.options.json) return JSON.stringify({ taskKey: task.key, version: plan.version, noteCounts: plan.noteCounts, notes: ordered.map(({ note, placement }) => ({ ...note, placement })) });
          if (ordered.length === 0) {
            if (input.options.all) return `${task.key} plan has no notes`;
            const { decision } = await domain.getPlanIterationDecision({ taskId: task.id });
            const instruction = iterationHoldInstruction(decision);
            return `${task.key} plan has no open notes${instruction ? `\n\n${instruction}\nPlan: ${taskPlanMarkdownLink(task.key)}` : ""}`;
          }
          if (input.options.all)
            return [`Notes on ${task.key} plan v${plan.version} (${ordered.length}), in plan order:`, "", ordered.map(({ note, placement }) => renderNote(note, placement, { detail: true })).join("\n\n")].join("\n");
          const { decision } = await domain.getPlanIterationDecision({ taskId: task.id });
          return buildFeedbackBody({ taskKey: task.key, version: plan.version, notes: ordered, holdInstruction: iterationHoldInstruction(decision), reviewer: plan.reviewer.kind === "thread" && plan.reviewer.threadId ? plan.reviewer.threadId : "owner" });
        });
      },
    }),
    "plan reply": cliCommand({
      summary: "Answer one of the notes sent to you; --addressed marks it done in the current plan version",
      positionals: [deps.keyPositional, { name: "note", description: "Note number, for example N1", required: true }],
      options: {
        body: { type: "string", required: true, description: "What changed, or why not" },
        addressed: { type: "boolean", description: "The current plan version answers this note" },
        json: deps.jsonOption,
      },
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const number = parseNoteNumber(input.positionals.note);
          if (number === null) return fail(`"${input.positionals.note}" is not a note number; use N1, N2 … as printed by \`bb work-board plan notes ${task.key}\``, "invalid_value");
          const result = unwrap(
            tasksRpcContract.replyPlanNote.output.parse(await domain.replyPlanNote({ taskId: task.id, number, body: input.options.body, addressed: input.options.addressed === true, author: authorOf(ctx) })),
          );
          return input.options.json
            ? JSON.stringify({ note: result.note })
            : oneLine(`${task.key} ${noteLabel(number)} answered${result.note.state === "addressed" ? ` · addressed in v${result.note.addressedInVersion}` : " · not marked addressed"}`);
        });
      },
    }),
    "plan recap-notes": cliCommand({
      summary: "The owner's notes on the Overview: the sent and answered ones by default (the ones to answer), in Overview order, with quote, kind and text",
      positionals: [deps.keyPositional],
      options: {
        all: { type: "boolean", description: "Every note with its state and your reply: drafts and resolved ones too" },
        ...common,
      },
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const { plan } = tasksRpcContract.getTaskPlan.output.parse(await domain.getTaskPlan({ taskId: task.id }));
          const { notes, revision } = tasksRpcContract.listRecapNotes.output.parse(await domain.listRecapNotes({ taskId: task.id }));
          // The default is what the session answers: sent notes, and answered ones it may still reply to. `--all` adds drafts and resolved ones.
          const wanted = input.options.all ? notes : notes.filter((note) => note.state === "sent" || note.state === "addressed");
          const ordered = orderRecapNotes(wanted, plan?.recap?.body ?? "");
          if (input.options.json) return JSON.stringify({ taskKey: task.key, revision, notes: ordered.map(({ note, placement }) => ({ ...note, placement })) });
          if (ordered.length === 0) return input.options.all ? `${task.key} Overview has no notes` : `${task.key} Overview has no open notes`;
          const detail = input.options.all === true || ordered.some(({ note }) => note.state === "addressed");
          return [buildRecapNotesBlock({ taskKey: task.key, revision, notes: ordered, detail, full: true }), "", ...recapNotesHandoffLines(task.key)].join("\n");
        });
      },
    }),
    "plan recap-reply": cliCommand({
      summary: "Answer one of the owner's Overview notes sent to you; --addressed marks it done in the current Overview revision",
      positionals: [deps.keyPositional, { name: "note", description: "Note number, for example R1", required: true }],
      options: {
        body: { type: "string", required: true, description: "What changed, or why not" },
        addressed: { type: "boolean", description: "The current Overview revision answers this note" },
        json: deps.jsonOption,
      },
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const number = parseRecapNoteNumber(input.positionals.note);
          if (number === null) return fail(`"${input.positionals.note}" is not an Overview note number; use R1, R2 … as printed by \`bb work-board plan recap-notes ${task.key}\``, "invalid_value");
          const result = unwrap(
            tasksRpcContract.replyRecapNote.output.parse(await domain.replyRecapNote({ taskId: task.id, number, body: input.options.body, addressed: input.options.addressed === true, author: authorOf(ctx) })),
          );
          return input.options.json
            ? JSON.stringify({ note: result.note })
            : oneLine(`${task.key} ${recapNoteLabel(number)} answered${result.note.state === "addressed" ? ` · addressed in r${result.note.addressedInRevision}` : " · not marked addressed"}`);
        });
      },
    }),
    "plan reviews": cliCommand({
      summary: "The review attempts of the plan: version, reviewer thread, outcome and dates",
      positionals: [deps.keyPositional],
      options: common,
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const { reviews, paused, pausedOnOracle } = tasksRpcContract.listPlanReviews.output.parse(await domain.listPlanReviews({ taskId: task.id }));
          if (input.options.json) return JSON.stringify({ taskKey: task.key, paused, ...(pausedOnOracle ? { pausedOnOracle } : {}), reviews });
          const rows = table(
            ["VERSION", "REVIEWER", "SUBMITTED", "OUTCOME", "DECIDED", "BY"],
            reviews.map((review) => [`v${review.version}`, review.reviewer.kind === "thread" ? review.reviewer.threadId! : "owner", review.submittedAt, review.outcome, review.decidedAt ?? "-", review.decidedBy ?? "-"]),
            "(none)",
          );
          return paused ? `Waiting for ${pausedOnOracle ? "Oracle's open decision" : "the owner's decision"}: the review is paused until it is settled.\n${rows}` : rows;
        });
      },
    }),
    "plan note": cliCommand({
      summary: "Reviewer: add a draft note on the plan; `plan feedback` sends the drafts",
      positionals: [deps.keyPositional],
      options: {
        version: versionOption,
        body: { type: "string", description: "The note; required unless --kind remove" },
        quote: { type: "string", description: "Exact text of the passage; it must occur exactly once in the section (or in the whole plan without --section)" },
        section: { type: "string", placeholder: "heading", description: "Heading text or \"Parent > Child\" path that scopes the quote" },
        kind: { type: "string", placeholder: "comment|remove|general", choices: [...PLAN_NOTE_KINDS], description: "Default: comment with --quote, else general" },
        json: deps.jsonOption,
      },
      constraints: [{ kind: "requires", option: "section", needs: ["quote"] }],
      run(input, ctx) {
        return guard(async () => {
          const by = reviewerOf(ctx);
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const { quote, section, kind } = input.options;
          const result = unwrap(await review.addNote({ taskId: task.id, by, version: input.options.version, body: input.options.body ?? "", ...(quote !== undefined ? { quote } : {}), ...(section !== undefined ? { section } : {}), ...(kind ? { kind: kind as (typeof PLAN_NOTE_KINDS)[number] } : {}) }));
          return input.options.json ? JSON.stringify({ note: result.note }) : oneLine(`${task.key} ${noteLabel(result.note.number)} saved as a draft on v${result.note.madeOnVersion}; \`plan feedback ${task.key} --version ${result.note.madeOnVersion}\` sends your drafts`);
        });
      },
    }),
    "plan feedback": cliCommand({
      summary: "Reviewer: send every reviewer draft to the plan author and request changes",
      positionals: [deps.keyPositional],
      options: { version: versionOption, json: deps.jsonOption },
      run(input, ctx) {
        return guard(async () => {
          const by = reviewerOf(ctx);
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const result = unwrap(await review.sendFeedback(task.id, by, input.options.version));
          if (input.options.json) return JSON.stringify({ plan: result.plan, notes: result.notes, delivered: result.delivered, deliveries: result.deliveries });
          return [`${task.key} plan v${input.options.version}: changes requested · ${result.notes} note${result.notes === 1 ? "" : "s"} sent`, deliveryReport(task.key, input.options.version, "needs changes", result.deliveries)].join("\n");
        });
      },
    }),
    "plan dismiss": cliCommand({
      summary: "Reviewer: withdraw unsent drafts written by a reviewer thread (yours or a previous reviewer's)",
      positionals: [deps.keyPositional, { name: "notes", description: "Note numbers, for example N1 N2", required: true, variadic: true }],
      options: { version: versionOption, json: deps.jsonOption },
      run(input, ctx) {
        return guard(async () => {
          const by = reviewerOf(ctx);
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const numbers = noteNumbers(task.key, input.positionals.notes);
          const result = unwrap(await review.dismiss(task.id, by, input.options.version, numbers));
          return input.options.json ? JSON.stringify({ removed: result.removed }) : oneLine(`${task.key} dismissed ${result.removed.map(noteLabel).join(", ")}`);
        });
      },
    }),
    ...Object.fromEntries(
      (
        [
          ["resolve", "resolved", "Reviewer: resolve notes written by a reviewer thread (including a previous reviewer's) once the author's answer is enough"],
          ["reopen", "draft", "Reviewer: take notes written by a reviewer thread back to drafts, so the next feedback sends them again"],
        ] as const
      ).map(([action, state, summary]) => [
        `plan ${action}`,
        cliCommand({
          summary,
          positionals: [deps.keyPositional, { name: "notes", description: "Note numbers, for example N1 N2", required: true, variadic: true }],
          options: { version: versionOption, json: deps.jsonOption },
          run(input, ctx) {
            return guard(async () => {
              const by = reviewerOf(ctx);
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const numbers = noteNumbers(task.key, input.positionals.notes);
              const result = unwrap(await review.setState(task.id, by, input.options.version, numbers, state));
              return input.options.json ? JSON.stringify({ notes: result.notes }) : oneLine(`${task.key} ${numbers.map(noteLabel).join(", ")} ${state === "resolved" ? "resolved" : "reopened as a draft"}`);
            });
          },
        }),
      ]),
    ),
    "plan acknowledge-recap": cliCommand({
      summary: "Owner: mark the current Overview of the plan as read (agents cannot; the owner does it in the Plan card)",
      hidden: true,
      positionals: [deps.keyPositional],
      options: { revision: { type: "integer", min: 1, max: MAX_VERSION, required: true, placeholder: "N", description: "The Overview revision you read" }, json: deps.jsonOption },
      run(input, ctx) {
        return guard(async () => {
          const author = authorOf(ctx);
          if (author.kind === "agent") return fail("Only the owner can approve the Overview, in the Plan card", "owner_only");
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const result = unwrap(tasksRpcContract.acknowledgePlanRecap.output.parse(await domain.acknowledgePlanRecap({ taskId: task.id, revision: input.options.revision, author })));
          return input.options.json ? JSON.stringify({ plan: result.plan }) : `${task.key} Overview r${input.options.revision} ${result.plan.recap?.approvalRequired ? "approved" : "read"}`;
        });
      },
    }),
    "plan approve": cliCommand({
      summary: "Reviewer: approve the plan; refused while any reviewer note is a draft or unresolved",
      positionals: [deps.keyPositional],
      options: { version: versionOption, note: { type: "string", description: "An optional remark that goes to the author" }, json: deps.jsonOption },
      run(input, ctx) {
        return guard(async () => {
          const by = reviewerOf(ctx);
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const result = unwrap(await review.approve(task.id, by, input.options.note, input.options.version));
          if (input.options.json) return JSON.stringify({ plan: result.plan, delivered: result.delivered, deliveries: result.deliveries });
          const pending = "ownerPending" in result && result.ownerPending;
          return [
            pending ? `${task.key} plan v${input.options.version} passed review; the card is critical, so owner approval is pending` : `${task.key} plan v${input.options.version} approved`,
            deliveryReport(task.key, input.options.version, pending ? "waits for the owner's approval" : "is approved", result.deliveries),
          ].join("\n");
        });
      },
    }),
  };
}
