import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import type { Entry, Proposal } from "./contract";
import plugin from "./server";

it("edits entries through CLI and RPC with scoped actor and conflict errors", async () => {
  const projectId = "proj_example", threadId = "thr_example", reviewerId = "thr_reviewer";
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: {
      get: async ({ threadId: id }) => makeThreadResponse({
        id, projectId: [threadId, reviewerId].includes(id) ? projectId : "proj_other",
        parentThreadId: id === threadId ? reviewerId : null,
      }),
    },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  try {
    plugin(bb);
    await harness.callRpc("config.set", { projectId, key: "managers", value: [threadId] });
    await harness.callRpc("config.set", { projectId, key: "defaultManager", value: threadId });
    await harness.callRpc("config.set", { projectId, key: "enabled", value: true });
    const { entry } = await harness.callRpc("entry.add", { projectId, title: "Missed check", failure: "Skipped", gap: "No owner" }) as { entry: Entry };
    const update = { entryId: entry.id, revision: 1, patch: { failure: "Check was skipped" } };
    const editAs = (actor: string, input: unknown = update) =>
      harness.runCli(["entry-update", "--input", JSON.stringify(input)], { projectId, threadId: actor });
    const denied = await editAs("thr_other");
    expect(JSON.parse(denied.stdout!)).toMatchObject({ error: { code: "invalid_actor" } });
    const accepted = await editAs(threadId);
    expect(accepted.exitCode).toBe(0);
    expect(JSON.parse(accepted.stdout!)).toMatchObject({ id: entry.id, revision: 2, failure: "Check was skipped" });
    await expect(harness.callRpc("entry.update", { projectId, ...update })).rejects.toMatchObject({ code: "conflict", issues: [{ message: "stale_revision" }] });
    await expect(harness.callRpc("entry.update", { projectId, ...update, revision: 2, patch: { gap: "No checklist owner" } }))
      .resolves.toMatchObject({ revision: 3 });
    const history = await harness.runCli(["entry-history", "--input", JSON.stringify({ entryId: entry.id, limit: 2 })], { projectId });
    expect(JSON.parse(history.stdout!)).toMatchObject({ nextBeforeRevision: null, items: [
      { revision: 3, actor: "BB client", field: "gap", previous: "No owner", value: "No checklist owner" },
      { revision: 2, actor: threadId, field: "failure", previous: "Skipped", value: "Check was skipped" },
    ] });
    await expect(harness.callRpc("entry.history", { projectId: "proj_other", entryId: entry.id })).rejects
      .toMatchObject({ code: "not_found", issues: [{ message: "entry_missing" }] });
    const translation = await editAs(threadId, { entryId: entry.id, revision: 3, translation: true,
      patch: { gap: "Lista sin responsable" } });
    expect(translation.exitCode, translation.stdout).toBe(0);
    expect(JSON.parse(translation.stdout!)).toMatchObject({ revision: 4, translationPending: true });
    const batch = { translations: [{ entryId: entry.id, revision: 4, verdict: "confirmed" }] };
    await expect(harness.callRpc("entry.reviewTranslations", { projectId, ...batch })).rejects.toMatchObject({ code: "forbidden" });
    const review = (actor: string) => harness.runCli(["entry-review-translations", "--input", JSON.stringify(batch)], { projectId, threadId: actor });
    const verdict = await review(reviewerId);
    expect(verdict.exitCode, verdict.stdout).toBe(0);
    expect(JSON.parse(verdict.stdout!).entries[0]).toMatchObject({ id: entry.id, revision: 5, gap: "Lista sin responsable" });
    expect(JSON.parse(verdict.stdout!).entries[0]).not.toHaveProperty("translationPending");
  } finally { await harness.dispose(); }
});

it("shares config, authenticated CLI attribution, persisted state and RPC reads", async () => {
  const projectId = "proj_example", threadId = "thr_example";
  const reviewerId = "thr_executor_child", outsider = "thr_outside", unknown = "thr_unknown";
  const attached = "thr_attached";
  const translator = "thr_translator";
  let reviewerArchived = false;
  let translatorArchived = false;
  let linkedExecutors = [attached];
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: {
      get: async ({ threadId: id }) => {
        if (id === unknown) throw new Error("Unknown thread");
        return makeThreadResponse({
          id, projectId: id === outsider ? "proj_other" : projectId, title: "Example thread",
          parentThreadId: id === reviewerId ? attached : id === translator ? threadId : null,
          archivedAt: (id === reviewerId && reviewerArchived) || (id === translator && translatorArchived) ? Date.now() : null,
        });
      },
    },
  } });
  harness.sdk.stub("projects.get", async ({ projectId }) => ({ id: projectId, name: "Example" }) as never);
  const card = { id: "task_example", key: "EXA-1", projectId: "board_example", status: "todo", dueDate: null };
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    switch (method) {
      case "listProjects": return { projects: [{ id: card.projectId, linkedBbProjectId: projectId }] };
      case "getTask":
      case "getTaskByKey": return { task: card };
      case "listTaskThreads": return { taskThreads: [
        { threadId, presetName: "Parent thread" },
        ...linkedExecutors.map(executor => ({ threadId: executor, presetName: executor === attached ? "Parent thread" : "Attached" })),
      ] };
      case "listPrLinks": return { links: [], overlaps: [] };
      default: throw new Error(`Unexpected RPC: ${method}`);
    }
  });
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    await set("managers", [threadId]);
    await set("defaultManager", threadId);
    await set("enabled", true);
    const noticeAction = {
      projectId, source: "process-journal", tickId: "tick_example", noticeId: "notice_example",
      action: "withdraw", value: "Canceled by owner", attemptId: "00000000-0000-4000-8000-000000000000",
    };
    await expect(harness.callRpc("notice.action", noticeAction)).rejects.toMatchObject({ code: "forbidden" });
    await expect(harness.callRpc("notice.action", noticeAction, {
      experimental_caller: { kind: "plugin", pluginId: "work-board" },
    })).rejects.toMatchObject({ code: "forbidden" });
    await expect(harness.callRpc("notice.action", noticeAction, {
      experimental_caller: { kind: "plugin", pluginId: "agent-hub" },
    })).resolves.toMatchObject({ ok: false, message: expect.stringContaining("does not match") });
    await expect(set("scheduleManager", attached)).resolves.toBe(attached);
    await expect(set("scheduleManager", outsider)).rejects.toThrow(/active thread in this project/);
    await expect(set("defaultManager", attached)).rejects.toThrow(/must be in Managers/);
    await expect(set("scheduleManager", null)).resolves.toBeNull();
    const configBefore = await harness.callRpc("config.get", { projectId });
    const readDisplay = () => harness.callRpc("config.get", { projectId, key: "boardDisplay" });
    const setDisplay = (expectedRevision: number) => set("boardDisplay", { expectedRevision, columns: null });
    expect(await readDisplay()).toEqual({ revision: 0, columns: null });
    expect(await setDisplay(0)).toEqual({ ok: true, revision: 1, columns: null });
    expect(await setDisplay(0)).toEqual({
      ok: false, code: "board_display_conflict", current: { revision: 1, columns: null },
    });
    const stale = await harness.runCli(["config", "set", "boardDisplay", '{"expectedRevision":0,"columns":null}'], { projectId });
    expect(stale.exitCode).toBe(1);
    expect(JSON.parse(stale.stdout!)).toMatchObject({ ok: false, code: "board_display_conflict" });
    expect(await harness.callRpc("config.get", { projectId })).toEqual(configBefore);
    expect(harness.registrations.instructionProvider!({ projectId, threadId })).toMatch(/same turn/);
    expect(harness.registrations.instructionProvider!({ projectId: "proj_other", threadId })).toBeNull();
    const entryInput = {
      title: "Skipped check", failure: "A check was missed", gap: "Checklist had no owner",
      proposal: { title: "Assign owner", hypothesis: "Assignment prevents misses", rollbackCondition: "Owner unavailable",
        deadlineAt: Date.now() + 100_000, metric: { definition: "Count misses" } },
    };
    const result = await harness.runCli(["entry-add", "--input", JSON.stringify(entryInput)], { projectId, threadId });
    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    const created = JSON.parse(result.stdout!) as { proposal: Proposal };
    const detail = await harness.callRpc("proposal.detail", { projectId, proposalId: created.proposal.id });
    expect(detail).toMatchObject({ entry: { createdBy: threadId }, proposal: { managerId: threadId } });
    await expect(harness.callRpc("proposal.comment", {
      projectId, proposalId: created.proposal.id, body: "Reviewed", actorThreadId: threadId,
    })).rejects.toThrow("rpc input validation failed");
    await expect(harness.callRpc("entry.add", {
      projectId, title: "Another skipped check", failure: "Skipped", gap: "No owner",
      proposal: { title: "Assign an owner", hypothesis: "Assignment helps", rollbackCondition: "Wrong assignment",
        deadlineAt: Date.now() + 100_000, metric: { definition: "Count misses", command: "undeclared" } },
    })).rejects.toThrow(/trusted catalog/);
    await expect(harness.callRpc("proposal.comment", {
      projectId, proposalId: created.proposal.id, body: "Reviewed in BB",
    })).resolves.toMatchObject({ actor: "BB client", message: "Reviewed in BB" });
    const ref = { proposalId: created.proposal.id, revision: created.proposal.revision };
    async function cli(command: string, input: unknown, actor = threadId) {
      const result = await harness.runCli([command, "--input", JSON.stringify(input)], { projectId, threadId: actor });
      return { exitCode: result.exitCode, body: JSON.parse(result.stdout!) };
    }
    const apply = { ...ref, transition: { state: "applied", reason: "Linked implementation", deadlineAt: Date.now() + 100_000 } };
    expect(await cli("proposal-transition", apply)).toMatchObject({ exitCode: 1, body: { error: { code: "review_required" } } });
    await expect(harness.callRpc("proposal.transition", { projectId, ...apply })).rejects.toMatchObject({
      code: "conflict", issues: [{ message: "review_required" }],
    });
    const assign = { ...ref, generation: 0, reason: "Independent reviewer" };
    for (const candidate of [outsider, unknown]) {
      expect(await cli("review-assign", { ...assign, reviewerId: candidate })).toMatchObject({
        exitCode: 1, body: { error: { code: "reviewer_unverified" } },
      });
    }
    expect(await cli("review-assign", { ...assign, reviewerId: threadId })).toMatchObject({
      exitCode: 1, body: { error: { code: "reviewer_conflict" } },
    });
    await set("boardProject", card.projectId);
    expect(await cli("fix-link", { ...ref, taskKey: card.key })).toMatchObject({ exitCode: 0 });
    expect(await cli("review-assign", { ...assign, reviewerId: attached })).toMatchObject({
      exitCode: 1, body: { error: { code: "reviewer_conflict" } },
    });
    expect(await cli("review-assign", { ...assign, reviewerId })).toMatchObject({ exitCode: 0, body: { generation: 1 } });
    expect(await cli("review-submit", { ...ref, generation: 1, baseVersion: 0, submission: { stage: "hypothesis" } }))
      .toMatchObject({ exitCode: 0, body: { version: 1, status: "pending" } });
    const verdict = { proposalId: ref.proposalId, generation: 1, version: 1, stage: "hypothesis",
      verdict: "approved", feedback: "Checked the original evidence" };
    await expect(harness.callRpc("review.decide", { ...verdict, projectId })).rejects.toThrow(/assigned reviewer/);
    expect(await cli("review-decide", verdict, reviewerId)).toMatchObject({ exitCode: 0, body: { status: "approved" } });
    reviewerArchived = true;
    const applied = await cli("proposal-transition", apply);
    expect(applied).toMatchObject({ exitCode: 0, body: { state: "applied" } });
    const edit = await cli("entry-update", {
      entryId: applied.body.entryId, revision: 1, patch: { failure: "Se omitió una comprobación" }, translation: true,
    }, translator);
    expect(edit).toMatchObject({ exitCode: 0, body: { revision: 2, translationPending: true } });
    const batch = { translations: [{ entryId: applied.body.entryId, revision: 2, verdict: "confirmed" }] };
    for (const actor of [threadId, translator]) {
      expect(await cli("entry-review-translations", batch, actor)).toMatchObject({
        exitCode: 1, body: { error: { code: "reviewer_conflict", message: "Choose a reviewer independent of the entry author and translation editors" } },
      });
    }
    translatorArchived = true;
    reviewerArchived = false;
    expect(await cli("entry-review-translations", batch, reviewerId)).toMatchObject({
      exitCode: 0, body: { entries: [{ id: applied.body.entryId, revision: 3 }] },
    });
    const afterTranslation = await harness.callRpc("proposal.detail", { projectId, proposalId: ref.proposalId }) as {
      proposal: Proposal; events: { message: string }[]; review: { hypothesis: { status: string } };
    };
    expect(afterTranslation.review.hypothesis.status).toBe("superseded");
    expect(afterTranslation.events.map(event => event.message)).toEqual(expect.arrayContaining([
      `Verified linked fix executor: ${threadId}`, `Verified linked fix executor: ${attached}`,
    ]));
    translatorArchived = false;
    expect(await cli("review-assign", { ...assign, revision: afterTranslation.proposal.revision, generation: 1, reviewerId: translator }))
      .toMatchObject({ exitCode: 1, body: { error: { code: "reviewer_conflict" } } });
    expect(await cli("review-submit", {
      ...ref, revision: afterTranslation.proposal.revision, generation: 1, baseVersion: 1, submission: { stage: "hypothesis" },
    })).toMatchObject({ exitCode: 0, body: { version: 2, status: "pending" } });
    expect(await cli("review-decide", { ...verdict, version: 2 }, reviewerId))
      .toMatchObject({ exitCode: 0, body: { status: "approved" } });
    const measuring = await cli("proposal-transition", {
      ...ref, revision: afterTranslation.proposal.revision, transition: {
        state: "measuring", reason: "Observe the result", checkAt: Date.now() + 30_000, deadlineAt: Date.now() + 100_000,
      },
    });
    expect(measuring).toMatchObject({ exitCode: 0, body: { state: "measuring" } });
    const observed = await cli("proposal-measure", {
      ...ref, revision: measuring.body.revision, observation: { note: "Example verification passed" },
    });
    expect(observed).toMatchObject({ exitCode: 0 });
    const observation = await harness.callRpc("proposal.detail", { projectId, proposalId: ref.proposalId }) as {
      events: { seq: number; observation?: unknown; measurementSpec?: string }[]; measurementSpec: string;
    };
    expect(observation.measurementSpec).toBe(observation.events.find(event => event.observation)!.measurementSpec);
    reviewerArchived = false;
    expect(await cli("review-submit", {
      ...ref, revision: observed.body.revision, generation: 1, baseVersion: 0, submission: {
        stage: "result", conclusion: "Keep the result", observationIds: [observation.events.find(event => event.observation)!.seq],
      },
    })).toMatchObject({ exitCode: 0, body: { version: 1, status: "pending" } });
    expect(await cli("review-decide", { ...verdict, stage: "result" }, reviewerId))
      .toMatchObject({ exitCode: 0, body: { status: "approved" } });
    reviewerArchived = true;
    expect(await cli("proposal-transition", {
      ...ref, revision: observed.body.revision, transition: { state: "kept", reason: "The reviewed result met its target" },
    })).toMatchObject({ exitCode: 0, body: { state: "kept" } });
    const persisted = await harness.callRpc("proposal.detail", { projectId, proposalId: created.proposal.id });

    // The reviewer later becomes an executor on a linked fix.
    reviewerArchived = false;
    const second = await cli("entry-add", entryInput);
    expect(second.exitCode).toBe(0);
    const secondRef = { proposalId: second.body.proposal.id, revision: second.body.proposal.revision };
    expect(await cli("fix-link", { ...secondRef, taskKey: card.key })).toMatchObject({ exitCode: 0 });
    expect(await cli("review-assign", { ...assign, ...secondRef, reviewerId })).toMatchObject({ exitCode: 0 });
    expect(await cli("review-submit", { ...secondRef, generation: 1, baseVersion: 0, submission: { stage: "hypothesis" } }))
      .toMatchObject({ exitCode: 0, body: { status: "pending" } });
    expect(await cli("review-decide", { ...verdict, proposalId: secondRef.proposalId }, reviewerId))
      .toMatchObject({ exitCode: 0, body: { status: "approved" } });
    reviewerArchived = true;
    linkedExecutors = [attached, reviewerId];
    expect(await cli("proposal-transition", { ...apply, ...secondRef })).toMatchObject({
      exitCode: 1, body: { error: { code: "review_required" } },
    });
    const secondDetail = { projectId, proposalId: secondRef.proposalId };
    expect(await harness.callRpc("proposal.detail", secondDetail)).toMatchObject({
      proposal: { state: "proposed" }, review: { hypothesis: { status: "superseded" } },
      events: expect.arrayContaining([{ kind: "review", actor: "Work Board",
        message: `Verified linked fix executor: ${reviewerId}`, at: expect.any(Number), seq: expect.any(Number) }]),
    });
    linkedExecutors = [attached];
    const failed = await harness.runCli(["list", "--project", "bad/project"]);
    expect(JSON.parse(failed.stdout!)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    const replacement = await harness.lifecycle.reload(plugin);
    try {
      expect(await replacement.harness.callRpc("proposal.detail", { projectId, proposalId: created.proposal.id }))
        .toEqual(persisted);
      expect(await replacement.harness.callRpc("proposal.detail", secondDetail)).toMatchObject({
        proposal: { state: "proposed" }, review: { hypothesis: { status: "superseded" } },
      });
    } finally { await replacement.harness.dispose(); }
  } finally { await harness.dispose(); }
});

it("sends split incident-only instructions and creates records only from a configured manager thread", async () => {
  const projectId = "proj_example", threadId = "thr_example", ordinary = "thr_ordinary";
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: { get: async ({ threadId: id }) => makeThreadResponse({ id, projectId }) },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "listProjects") return { projects: [{ id: "board_example", linkedBbProjectId: projectId }] };
    throw new Error("Unavailable");
  });
  const add = { title: "Skipped check", failure: "A check was missed", gap: "Checklist had no owner" };
  const proposal = { title: "Assign owner", hypothesis: "Assignment helps", rollbackCondition: "Wrong owner",
    deadlineAt: Date.now() + 100_000, metric: { definition: "Count misses" } };
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    const text = (id: string) => harness.registrations.instructionProvider!({ projectId, threadId: id });
    expect(await harness.callRpc("config.get", { projectId, key: "incidentOnly" })).toBe(false);
    await expect(set("enabled", true)).rejects.toThrow(/default manager/);
    await set("incidentOnly", true);
    await set("enabled", true);
    expect(text(threadId)).toBe("Do not write to Process Journal; report a process failure to your manager");
    await set("managers", [threadId]);
    expect(text(threadId)).toBe("Record Process Journal entries and goal proposals only after discussing them with the owner. Load the process-journal skill for commands.");
    expect(text(ordinary)).toBe("Do not write to Process Journal; report a process failure to your manager");
    await set("boardProject", "board_example");
    expect(text(threadId)).toBe("Record Process Journal entries and goal proposals only after discussing them with the owner. Load the process-journal skill for commands.");
    expect(text(ordinary)).toBe("If you are the project's Work Board manager, record Process Journal entries and goal proposals only after discussing them with the owner. Load the process-journal skill for commands. Otherwise, do not write to Process Journal; report a process failure to your manager.");
    expect(harness.registrations.instructionProvider!({ projectId: "proj_other", threadId })).toBeNull();
    const cli = (input: object, actor?: string) => harness.runCli(["entry-add", "--input", JSON.stringify(input)],
      actor ? { projectId, threadId: actor } : { projectId });
    const added = await cli(add, threadId);
    expect(added.exitCode, added.stdout).toBe(0);
    expect(JSON.parse(added.stdout!)).toMatchObject({ proposal: null });
    for (const denied of [await cli(add, ordinary), await cli(add), await cli({ ...add, proposal })]) {
      expect(denied.exitCode).toBe(1);
      expect(JSON.parse(denied.stdout!)).toMatchObject({ error: { code: "invalid_actor" } });
    }
    await expect(harness.callRpc("entry.add", { projectId, ...add })).rejects.toThrow(/configured manager/);
    await expect(harness.callRpc("entry.add", { projectId, ...add }, { experimental_caller: { kind: "plugin", pluginId: "example" } }))
      .rejects.toThrow(/configured manager/);
    const listed = await harness.callRpc("entry.list", { projectId }) as { items: { title: string }[] };
    expect(listed.items).toHaveLength(1);
    await set("defaultManager", threadId);
    await set("incidentOnly", false);
    expect(text(ordinary)).toContain("If you are the project's Work Board manager, record process failures");
    expect(text(ordinary)).not.toContain("Otherwise");
    expect(text(threadId)).toBe("Record process failures in Process Journal in the same turn. Keep each proposal's manager, next deadline, and measurement evidence current. Load the process-journal skill for commands. Handle wake-ups for your proposals and acknowledge owner questions in the journal. Submit proposals and kept results for independent review.");
    await expect(harness.callRpc("entry.add", { projectId, ...add })).resolves.toBeTruthy();
  } finally { await harness.dispose(); }
});

it("advances an own proposal in incident-only mode without verifying a reviewer", async () => {
  const projectId = "proj_example", threadId = "thr_example", reviewerId = "thr_reviewer";
  const requested: string[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: { get: async ({ threadId: id }) => { requested.push(id); return makeThreadResponse({ id, projectId }); } },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    await set("managers", [threadId]);
    await set("defaultManager", threadId);
    await set("enabled", true);
    async function cli(command: string, input: unknown, actor = threadId) {
      const result = await harness.runCli([command, "--input", JSON.stringify(input)], { projectId, threadId: actor });
      return { exitCode: result.exitCode, body: JSON.parse(result.stdout!) };
    }
    async function approved(title: string) {
      const { body } = await cli("entry-add", { title, failure: "Skipped", gap: "No owner", proposal: { title: "Assign owner",
        hypothesis: "Assignment helps", rollbackCondition: "Wrong owner", deadlineAt: Date.now() + 100_000, metric: { definition: "Count" } } });
      const ref = { proposalId: body.proposal.id, revision: 1 };
      await cli("review-assign", { ...ref, reviewerId, generation: 0, reason: "Independent reviewer" });
      await cli("review-submit", { ...ref, generation: 1, baseVersion: 0, submission: { stage: "hypothesis" } });
      const decided = await cli("review-decide", { proposalId: ref.proposalId, generation: 1, version: 1, stage: "hypothesis",
        verdict: "approved", feedback: "Checked" }, reviewerId);
      expect(decided.exitCode, JSON.stringify(decided.body)).toBe(0);
      return { ...ref, transition: { state: "applied", reason: "Owner approved goal EXA-1", deadlineAt: Date.now() + 100_000 } };
    }
    const full = await approved("Full mode");
    requested.length = 0;
    expect(await cli("proposal-transition", full)).toMatchObject({ exitCode: 0, body: { state: "applied" } });
    expect(requested).toContain(reviewerId);
    const incident = await approved("Incident mode");
    await set("incidentOnly", true);
    harness.sdk.stub("projects.list", async () => []);
    expect(await harness.callRpc("projects", {})).toMatchObject([{ id: projectId, incidentOnly: true }]);
    requested.length = 0;
    expect(await cli("proposal-transition", incident)).toMatchObject({ exitCode: 0, body: { state: "applied" } });
    expect(requested).not.toContain(reviewerId);
  } finally { await harness.dispose(); }
});

it("lets BB hold a queued deadline notice behind recovery without sending it twice", async () => {
  vi.useFakeTimers();
  const projectId = "proj_example", threadId = "thr_example", pluginId = "process-journal";
  const sendAt = Date.now() + 300_000;
  const { bb, harness } = createFakePluginHost({ pluginId });
  harness.sdk.stub("projects.get", async () => ({ id: projectId, name: "Example" }) as never);
  harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: threadId, projectId, status: "error" }));
  harness.sdk.stub("threads.queuedMessages.list", async () => [makeQueueEntry({
    threadId, state: "failed_retrying", sendAt,
    payload: { kind: "retry", attempt: 1, reason: "provider limit", retryOfTurnRequestId: "turn_example" },
  })]);
  try {
    plugin(bb);
    for (const [key, value] of Object.entries({ managers: [threadId], defaultManager: threadId, enabled: true })) {
      await harness.callRpc("config.set", { projectId, key, value });
    }
    const deadlineAt = Date.now() + 20_000;
    await harness.callRpc("entry.add", { projectId, title: "Missed check", failure: "Skipped", gap: "No owner",
      proposal: { title: "Assign owner", hypothesis: "Assignment prevents misses", rollbackCondition: "Owner unavailable",
        deadlineAt, metric: { definition: "Count misses" } } });

    // The store captures Date.now when constructed. Keep its callable reference
    // and move fake time across the deadline before the sweep.
    const hook = harness.registrations.hooks["message.dispatch"]!;
    const decisions: unknown[] = [];
    harness.sdk.stub("threads.send", async () => {
      decisions.push(await hook(makeMessageDispatchHookContext({
        thread: { id: threadId, status: "error" }, originPluginId: pluginId, attempt: "start-turn",
      })));
      return {} as never;
    });
    vi.setSystemTime(deadlineAt + 1);
    await harness.behavior.runSchedule("process-journal");
    await harness.behavior.runSchedule("process-journal");
    const calls = harness.sdk.callsTo("threads.send");
    expect(calls).toHaveLength(1);
    expect(decisions).toEqual([{ action: "wait", reason: expect.any(String), sendAt }]);
    expect(calls[0]?.[0]).toMatchObject({
      threadId, originPluginId: pluginId, mode: "queue-if-active",
      input: [{ type: "text", text: expect.stringContaining("The proposal deadline has arrived") }],
    });
  } finally {
    await harness.dispose();
    vi.useRealTimers();
  }
});

it("resolves live Work Board assignments, hands off on ticks, and falls back on unavailable or mismatched responses", async () => {
  const projectId = "proj_example", local = "thr_local", first = "thr_first", second = "thr_second", board = "board_example";
  let boardManager: string | null = first;
  let returnedBoard = board;
  let rejectBoard = false;
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId, title: threadId }) },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  harness.sdk.stub("projects.list", async () => [{ id: projectId, name: "Example" }] as never);
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "listProjects") return { projects: [{ id: board, linkedBbProjectId: projectId }] };
    if (method === "projectManager.v1" && rejectBoard) throw new Error("Plugin unavailable");
    if (method === "projectManager.v1") return boardManager
      ? { status: "assigned", tracker: { id: returnedBoard }, manager: { threadId: boardManager } }
      : { status: "unavailable", reason: "manager_unverified", tracker: null };
    throw new Error("Unavailable");
  });
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    await set("managers", [local]);
    await set("defaultManager", local);
    await set("enabled", true);
    await set("boardProject", board);
    const proposal = { title: "Improve review", hypothesis: "Review catches gaps", rollbackCondition: "No benefit",
      deadlineAt: Date.now() + 3600000, metric: { definition: "Missed checks" } };
    const input = { projectId, title: "Missed review", failure: "A check was missed", gap: "No owner", key: "one", proposal };
    const created = await harness.callRpc("entry.add", input) as { entry: Entry; proposal: Proposal };
    expect(created.proposal.managerId).toBe(first);
    await harness.runService("process-journal-startup").done;
    boardManager = null;
    await harness.runService("process-journal-startup").done;
    boardManager = second;
    await harness.runService("process-journal-startup").done;
    expect(await harness.callRpc("proposal.detail", { projectId, proposalId: created.proposal.id })).toMatchObject({ proposal: { managerId: second } });
    expect(await harness.callRpc("entry.add", input)).toMatchObject({ proposal: { managerId: second } });
    const list = await harness.callRpc("projects", {}) as { boardManagerId?: string; managers: { id: string }[] }[];
    expect(list[0]?.boardManagerId).toBe(second);
    expect(list[0]?.managers.map(row => row.id)).toEqual([local, second]);
    const cli = await harness.runCli(["proposal-add", "--input", JSON.stringify({ entryId: created.entry.id, proposal })], { projectId, threadId: second });
    expect(cli.exitCode, cli.stdout).toBe(0);
    expect(JSON.parse(cli.stdout!).managerId).toBe(second);
    const explicit = await harness.callRpc("proposal.add", { projectId, entryId: created.entry.id, proposal: { ...proposal, managerId: local } }) as Proposal;
    expect(explicit.managerId).toBe(local);
    returnedBoard = "board_other";
    const fallback = await harness.callRpc("proposal.add", { projectId, entryId: created.entry.id, proposal }) as Proposal;
    expect(fallback.managerId).toBe(local);
    boardManager = null;
    expect((await harness.callRpc("proposal.add", { projectId, entryId: created.entry.id, proposal }) as Proposal).managerId).toBe(local);
    rejectBoard = true;
    expect((await harness.callRpc("proposal.add", { projectId, entryId: created.entry.id, proposal }) as Proposal).managerId).toBe(local);
  } finally { await harness.dispose(); }
});


it("enables a linked incident-only schedule without a local default manager", async () => {
  const projectId = "proj_example";
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId }) },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "listProjects") return { projects: [{ id: "board_example", linkedBbProjectId: projectId }] };
    throw new Error("Unavailable");
  });
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    await set("incidentOnly", true);
    await set("enabled", true);
    await set("boardProject", "board_example");
    await set("scheduleSkill", "review");
    await expect(set("scheduleEnabled", true)).resolves.toBe(true);
    await expect(set("scheduleManager", "thr_manual")).resolves.toBe("thr_manual");
    await expect(set("scheduleManager", null)).resolves.toBeNull();
    await harness.runService("process-journal-startup").done;
    const runs = await harness.callRpc("run.list", { projectId }) as { items: unknown[] };
    expect(runs.items).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("routes successive scheduled occurrences after a Work Board manager rotation", async () => {
  const projectId = "proj_example", local = "thr_local", first = "thr_first", second = "thr_second";
  let boardManager = first;
  const sent: string[] = [];
  vi.setSystemTime(new Date("2026-10-30T12:00:00Z"));
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: {
      get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId }),
      send: async ({ threadId }) => { sent.push(threadId); return {} as never; },
    },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "listProjects") return { projects: [{ id: "board_example", linkedBbProjectId: projectId }] };
    if (method === "projectManager.v1") return { status: "assigned", tracker: { id: "board_example" }, manager: { threadId: boardManager } };
    throw new Error("Unavailable");
  });
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    await set("incidentOnly", true);
    await set("managers", [local]);
    await set("defaultManager", local);
    await set("enabled", true);
    await set("boardProject", "board_example");
    await set("scheduleSkill", "review");
    await set("scheduleTime", "12:00");
    await set("scheduleEnabled", true);
    await harness.runService("process-journal-startup").done;
    expect(sent).toContain(first);
    const runs = await harness.callRpc("run.list", { projectId }) as { items: { id: string }[] };
    const done = await harness.runCli(["run-finish", "--input", JSON.stringify({ runId: runs.items[0]!.id, status: "completed" })], { projectId, threadId: first });
    expect(done.exitCode, done.stdout).toBe(0);
    boardManager = second;
    vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
    await harness.runService("process-journal-startup").done;
    expect(sent).toEqual([first, second]);
  } finally { await harness.dispose(); vi.useRealTimers(); }
});

it("sends a review reminder to the linked tracker's manager without a boardProject mapping", async () => {
  const projectId = "proj_example", local = "thr_local", reviewerId = "thr_reviewer", boardManager = "thr_board";
  const archived = new Set<string>();
  const sent: { threadId: string; text: string }[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: {
      get: async ({ threadId: id }) => makeThreadResponse({ id, projectId, archivedAt: archived.has(id) ? Date.now() : null }),
      send: async ({ threadId, input }) => { sent.push({ threadId, text: JSON.stringify(input) }); return {} as never; },
    },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "projectManager.v1") return { status: "assigned", tracker: { id: "board_linked" }, manager: { threadId: boardManager } };
    throw new Error(`Unexpected RPC: ${method}`);
  });
  try {
    plugin(bb);
    for (const [key, value] of Object.entries({ managers: [local], defaultManager: local, enabled: true })) {
      await harness.callRpc("config.set", { projectId, key, value });
    }
    const { proposal } = await harness.callRpc("entry.add", { projectId, title: "Missed check", failure: "Skipped", gap: "No owner",
      proposal: { title: "Assign owner", hypothesis: "Assignment helps", rollbackCondition: "Wrong owner",
        deadlineAt: Date.now() + 3600000, metric: { definition: "Count" } } }) as { proposal: Proposal };
    const ref = { proposalId: proposal.id, revision: 1 };
    for (const [command, input] of [
      ["review-assign", { ...ref, reviewerId, generation: 0, reason: "Independent reviewer" }],
      ["review-submit", { ...ref, generation: 1, baseVersion: 0, submission: { stage: "hypothesis" } }],
    ] as const) {
      const result = await harness.runCli([command, "--input", JSON.stringify(input)], { projectId, threadId: local });
      expect(result.exitCode, result.stdout).toBe(0);
    }
    archived.add(local).add(reviewerId);
    await harness.runService("process-journal-startup").done;
    expect(sent).toEqual([{ threadId: boardManager, text: expect.stringContaining("Proposal reviewer needs attention") }]);
  } finally { await harness.dispose(); }
});

it("replaces an archived default manager without disabling the journal and rejects adding archived or external threads", async () => {
  const projectId = "proj_example", old = "thr_old", next = "thr_new", archivedOther = "thr_archived_other", outsider = "thr_outside";
  const archived = new Set([archivedOther]);
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: {
      get: async ({ threadId: id }) => makeThreadResponse({
        id, projectId: id === outsider ? "proj_other" : projectId,
        archivedAt: archived.has(id) ? Date.now() : null,
      }),
    },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    await expect(set("enabled", true)).rejects.toThrow(/default manager/);
    await set("managers", [old]);
    await set("defaultManager", old);
    await set("enabled", true);
    archived.add(old);

    await expect(set("managers", [old, archivedOther])).rejects.toThrow(/active thread in this project/);
    await expect(set("managers", [old, outsider])).rejects.toThrow(/active thread in this project/);
    await expect(set("defaultManager", next)).rejects.toThrow(/must be in Managers/);
    await expect(set("defaultManager", null)).rejects.toThrow(/default manager/);

    await expect(set("managers", [old, next])).resolves.toEqual([old, next]);
    await expect(set("defaultManager", next)).resolves.toBe(next);
    await expect(set("managers", [next])).resolves.toEqual([next]);
    await expect(set("managers", [next, old])).rejects.toThrow(/active thread in this project/);
    expect(await harness.callRpc("config.get", { projectId })).toMatchObject({
      enabled: true, incidentOnly: false, managers: [next], defaultManager: next,
    });
  } finally { await harness.dispose(); }
});

it("clears defaultManager and managers with an assigned Work Board manager and rejects manager-free unlinked boards", async () => {
  const projectId = "proj_example", board = "board_example", unlinkedBoard = "board_unlinked";
  const old = "thr_old", first = "thr_board", second = "thr_board_next";
  const archived = new Set<string>();
  let linkedProject: string | null = projectId;
  let boardManager: string | null = first;
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: {
      get: async ({ threadId: id }) => makeThreadResponse({
        id, projectId, title: id, archivedAt: archived.has(id) ? Date.now() : null,
      }),
    },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  harness.sdk.stub("projects.list", async () => [{ id: projectId, name: "Example" }] as never);
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "listProjects") {
      return { projects: [
        { id: board, linkedBbProjectId: linkedProject },
        { id: unlinkedBoard, linkedBbProjectId: null },
      ] };
    }
    if (method === "projectManager.v1") {
      return linkedProject === projectId && boardManager
        ? { status: "assigned", tracker: { id: board }, manager: { threadId: boardManager } }
        : { status: "unavailable", reason: "manager_unverified", tracker: null };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    // Linked tracker with an assigned manager and no explicit boardProject mapping.
    await set("managers", [old]);
    await set("defaultManager", old);
    await set("enabled", true);
    archived.add(old);

    await expect(set("defaultManager", null)).resolves.toBeNull();
    await expect(set("managers", [])).resolves.toEqual([]);
    await expect(set("boardProject", unlinkedBoard)).rejects.toThrow(/default manager/);

    const proposal = { title: "Assign owner", hypothesis: "Assignment helps", rollbackCondition: "Wrong owner",
      deadlineAt: Date.now() + 3600_000, metric: { definition: "Count" } };
    const created = await harness.callRpc("entry.add", {
      projectId, title: "Missed check", failure: "Skipped", gap: "No owner", proposal,
    }) as { entry: Entry; proposal: Proposal };
    expect(created.proposal.managerId).toBe(first);

    const list = await harness.callRpc("projects", {}) as { boardManagerId?: string; managers: { id: string }[] }[];
    expect(list[0]).toMatchObject({ boardManagerId: first, managers: [{ id: first }] });

    await harness.runService("process-journal-startup").done;
    boardManager = second;
    await harness.runService("process-journal-startup").done;
    expect(await harness.callRpc("proposal.detail", { projectId, proposalId: created.proposal.id })).toMatchObject({
      proposal: { managerId: second },
    });

    // Matching boardProject mapping also works without local defaultManager or managers.
    await expect(set("boardProject", board)).resolves.toBe(board);
    expect((await harness.callRpc("proposal.add", { projectId, entryId: created.entry.id, proposal }) as Proposal).managerId).toBe(second);

    // Without a Work Board manager, disabling and re-enabling full mode requires a default manager, even with an unlinked boardProject.
    boardManager = null;
    linkedProject = null;
    await expect(harness.callRpc("proposal.add", { projectId, entryId: created.entry.id, proposal })).rejects.toThrow(/configured manager/);
    await set("enabled", false);
    await set("boardProject", unlinkedBoard);
    await expect(set("enabled", true)).rejects.toThrow(/default manager/);
  } finally { await harness.dispose(); }
});

it("preserves local proposal and schedule ownership without boardProject, then hands schedule to Work Board after clearing local defaults", async () => {
  const projectId = "proj_example", board = "board_linked", local = "thr_local", rotated = "thr_board_next", reviewerId = "thr_reviewer";
  let boardManager: string | null = local;
  const sent: { threadId: string; text: string }[] = [];
  vi.setSystemTime(new Date("2026-10-30T12:00:00Z"));
  const { bb, harness } = createFakePluginHost({ pluginId: "process-journal", sdk: {
    threads: {
      get: async ({ threadId: id }) => makeThreadResponse({ id, projectId, title: id }),
      send: async ({ threadId, input }) => { sent.push({ threadId, text: JSON.stringify(input) }); return {} as never; },
    },
  } });
  harness.sdk.stub("projects.get", async ({ projectId: id }) => ({ id, name: "Example" }) as never);
  harness.sdk.stub("plugins.callRpc", async ({ method }) => {
    if (method === "projectManager.v1") return boardManager
      ? { status: "assigned", tracker: { id: board }, manager: { threadId: boardManager } }
      : { status: "unavailable", reason: "manager_unverified", tracker: null };
    throw new Error(`Unexpected RPC: ${method}`);
  });
  try {
    plugin(bb);
    const set = (key: string, value: unknown) => harness.callRpc("config.set", { projectId, key, value });
    await set("managers", [local]);
    await set("defaultManager", local);
    await set("enabled", true);
    await set("scheduleSkill", "review");
    await set("scheduleTime", "12:00");
    await set("scheduleEnabled", true);

    const created = await harness.callRpc("entry.add", {
      projectId, title: "Local check", failure: "Skipped", gap: "No owner",
      proposal: { title: "Keep local owner", hypothesis: "Local stays owner", rollbackCondition: "None",
        deadlineAt: Date.now() + 10 * 86_400_000, metric: { definition: "Count" } },
    }) as { proposal: Proposal };
    expect(created.proposal.managerId).toBe(local);

    await harness.runService("process-journal-startup").done;
    const scheduled = () => sent.filter(item => item.text.includes("scheduled Process Journal review")).map(item => item.threadId);
    expect(scheduled()).toEqual([local]);
    const firstRuns = await harness.callRpc("run.list", { projectId }) as { items: { id: string }[] };
    expect((await harness.runCli(["run-finish", "--input", JSON.stringify({ runId: firstRuns.items[0]!.id, status: "completed" })],
      { projectId, threadId: local })).exitCode).toBe(0);

    // Rotating the Work Board manager while local defaultManager is active must not reassign local proposals or hijack scheduled runs.
    boardManager = rotated;
    vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
    await harness.runService("process-journal-startup").done;
    expect(await harness.callRpc("proposal.detail", { projectId, proposalId: created.proposal.id })).toMatchObject({
      proposal: { managerId: local },
    });
    const ref = { proposalId: created.proposal.id, revision: created.proposal.revision };
    expect((await harness.runCli(["review-assign", "--input", JSON.stringify({ ...ref, reviewerId, generation: 0, reason: "Independent" })],
      { projectId, threadId: local })).exitCode).toBe(0);
    expect((await harness.runCli(["review-submit", "--input", JSON.stringify({ ...ref, generation: 1, baseVersion: 0, submission: { stage: "hypothesis" } })],
      { projectId, threadId: local })).exitCode).toBe(0);
    expect(scheduled()).toEqual([local, local]);
    const secondRuns = await harness.callRpc("run.list", { projectId }) as { items: { id: string }[] };
    const secondRun = secondRuns.items.find(run => run.id !== firstRuns.items[0]!.id)!;
    expect((await harness.runCli(["run-finish", "--input", JSON.stringify({ runId: secondRun.id, status: "completed" })],
      { projectId, threadId: local })).exitCode).toBe(0);

    // Clearing defaultManager and managers with an active schedule succeeds only when a Work Board manager is assigned, and hands future runs to it.
    boardManager = null;
    await expect(set("defaultManager", null)).rejects.toThrow(/default manager|scheduled skill/);
    boardManager = rotated;
    await expect(set("defaultManager", null)).resolves.toBeNull();
    await expect(set("managers", [])).resolves.toEqual([]);
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    await harness.runService("process-journal-startup").done;
    expect(scheduled()).toEqual([local, local, rotated]);
  } finally { await harness.dispose(); vi.useRealTimers(); }
});
