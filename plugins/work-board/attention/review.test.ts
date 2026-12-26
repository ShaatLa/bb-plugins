import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerTasksCli } from "../cli";
import { createGitSyncStore } from "../git-sync/store";
import { prIdentity, prSnapshotSchema } from "../shared/git-sync";
import { historyLimits, receiptPolling } from "../steer";
import { attentionMarker } from "./service";
import { MANAGER, setup } from "./fixtures";

const fixtures: ReturnType<typeof setup>[] = [];
const make = () => {
  const f = setup();
  fixtures.push(f);
  return f;
};
// Recovery serves every attempt of the shared ledger; the stopped-lead reminders are its writer.
const unknownAttempt = (f: ReturnType<typeof setup>, id: string, started = new Date().toISOString(), extra = "unknown") =>
  f.db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, transport_started_at, outcome, rev) VALUES (?, ?, 'lead-idle', 1, ?, ?, 'parent', ?, ?, ?, 1)")
    .run(id, f.tracker.id, `batch-${id}`, MANAGER, started, started, extra);
const sendingAttempt = (f: ReturnType<typeof setup>, id: string) => unknownAttempt(f, id, new Date(Date.now() - 3_600_000).toISOString(), "sending");
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("C1.5 a failed refresh is not a known answer", () => {
  const link = (f: ReturnType<typeof setup>, taskId: string, number: number) => {
    const git = createGitSyncStore(f.db);
    const now = new Date().toISOString();
    const saved = git.saveLink({ taskId, provider: "github", host: "github.com", repository: "org/repo", number, url: `https://github.com/org/repo/pull/${number}`, remoteId: String(number), role: "delivers", part: null, source: "manual", confirmed: true, excluded: false, createdAt: now, updatedAt: now });
    const snapshot = (state: "open" | "closed") => prSnapshotSchema.parse({ repository: "org/repo", number, remoteId: String(number), url: saved.url, title: "t", state, headSha: "a".repeat(40), mergeSha: null, mergedAt: null, baseBranch: "main", updatedAt: "2026-01-01", observedAt: now, checks: [], requirementsKnown: false, ci: "no_checks", mergeState: null, mergeable: null, review: null, unresolvedThreads: null, coverage: [] });
    return { save: (state: "open" | "closed") => git.saveSnapshot(f.tracker.id, saved, snapshot(state)), fail: () => git.fail(f.tracker.id, saved, "outage"), identity: prIdentity(saved) };
  };

  it("marks neither a closed nor an open payload kept through an outage as a known answer", async () => {
    const f = make();
    const closed = f.card("Formerly closed", "todo");
    const closedPr = link(f, closed.id, 1);
    closedPr.save("closed");
    closedPr.fail();
    f.store.tasks.updateTask(closed.id, { status: "in_review" });
    const open = f.card("Formerly open", "todo");
    const openPr = link(f, open.id, 2);
    openPr.save("open");
    openPr.fail();
    f.store.tasks.updateTask(open.id, { status: "in_review" });
    expect(f.store.tasks.staleStatusFlags([open.id]).get(open.id)).toEqual(["pr_state_unavailable"]);
    expect(f.store.tasks.staleStatusFlags([closed.id]).get(closed.id)).toEqual(["pr_state_unavailable"]);
    // Once the refresh succeeds again the open PR is a known answer.
    openPr.save("open");
    expect(f.store.tasks.staleStatusFlags([open.id]).has(open.id)).toBe(false);
  });
});

describe("C1.8 late receipts", () => {
  it("searches more unknown attempts than one pass covers fairly across passes", async () => {
    const f = make();
    const start = Date.now() - 3_600_000;
    for (let index = 1; index <= 22; index++) unknownAttempt(f, `a${String(index).padStart(2, "0")}`, new Date(start + index * 1000).toISOString());
    f.threads.addRow(MANAGER, `x ${attentionMarker("batch-a01")}`);
    f.threads.addRow(MANAGER, `y ${attentionMarker("batch-a22")}`);
    await f.service.recoverLate(f.tracker.id);
    await f.service.recoverLate(f.tracker.id);
    expect(f.attempts().filter((a) => a.outcome !== "unknown").map((a) => a.attempt_id).sort()).toEqual(["a01", "a22"]);
  });

  it("records a receipt that arrives after the attempt was called unknown", async () => {
    const f = make();
    unknownAttempt(f, "lost");
    f.threads.addRow(MANAGER, `late ${attentionMarker("batch-lost")}`);
    await f.service.reconcileAll();
    expect(f.attempts()[0]).toMatchObject({ outcome: "queued" });
  });

  it("fails an attempt interrupted before the transport started", async () => {
    const f = make();
    unknownAttempt(f, "claimed", undefined, "claimed");
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0]).toMatchObject({ outcome: "failed", error: "Interrupted before sending" });
  });
});

describe("C1.9 receipt search depth", () => {
  it("finds an accepted event far behind later traffic on a busy thread", async () => {
    const f = make();
    sendingAttempt(f, "busy");
    f.threads.dispatch(`notice ${attentionMarker("batch-busy")}`);
    for (let index = 0; index < 120; index++) f.threads.dispatch(`unrelated ${index}`);
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline", inline_event_ref: expect.any(String) });
    expect(f.threads.listCalls).toBeGreaterThan(2);
  });
});

describe("C2.2 receipt search across passes", () => {
  it("reaches an acceptance buried under more than one pass of newer requests, without calling the attempt unknown meanwhile", async () => {
    const f = make();
    sendingAttempt(f, "deep");
    f.threads.dispatch(`notice ${attentionMarker("batch-deep")}`);
    for (let index = 0; index < 2100; index++) f.threads.dispatch(`unrelated ${index}`);
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0].outcome).toBe("sending");
    expect(f.attempts()[0].recovery_cursor).toBeTruthy();
    expect(f.threads.listCalls).toBeLessThanOrEqual(historyLimits.passPages + 2);
    for (let pass = 0; pass < 3 && f.attempts()[0].outcome === "sending"; pass++) await f.service.recover(f.tracker.id);
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline", inline_event_ref: expect.any(String) });
  });
});

describe("C3.1 an unreadable history", () => {
  const cursorOf = (f: ReturnType<typeof setup>, id: string) => JSON.parse((f.db.prepare("SELECT recovery_cursor FROM attention_attempts WHERE attempt_id=?").get(id) as { recovery_cursor: string }).recovery_cursor);
  const backdate = (f: ReturnType<typeof setup>, id: string, minutes: number) => {
    const cursor = cursorOf(f, id);
    cursor.errors.since = new Date(Date.now() - minutes * 60_000).toISOString();
    f.db.prepare("UPDATE attention_attempts SET recovery_cursor=? WHERE attempt_id=?").run(JSON.stringify(cursor), id);
  };

  it("gives a sending attempt up as unknown after five failed passes over thirty minutes, keeping the cursor for late evidence", async () => {
    const f = make();
    sendingAttempt(f, "mute");
    f.threads.eventsFail = true;
    await f.service.recover(f.tracker.id);
    expect(cursorOf(f, "mute")?.errors?.count).toBe(1);
    backdate(f, "mute", 31);
    for (let pass = 0; pass < 3; pass++) await f.service.recover(f.tracker.id);
    // Four failed passes are not enough, however long they span.
    expect(f.attempts()[0].outcome).toBe("sending");
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0]).toMatchObject({ outcome: "unknown", error: expect.stringContaining("History unreadable") });
    // Later evidence still becomes the attempt's receipt.
    f.threads.eventsFail = false;
    f.threads.dispatch(`late ${attentionMarker("batch-mute")}`);
    await f.service.recoverLate(f.tracker.id);
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline" });
  });

  it("does not give up while the failed passes span less than thirty minutes", async () => {
    const f = make();
    sendingAttempt(f, "brief");
    f.threads.eventsFail = true;
    for (let pass = 0; pass < 7; pass++) await f.service.recover(f.tracker.id);
    expect(cursorOf(f, "brief").errors.count).toBe(7);
    expect(f.attempts()[0].outcome).toBe("sending");
    f.threads.eventsFail = false;
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0].outcome).toBe("unknown");
    expect(cursorOf(f, "brief").errors).toBeUndefined();
  });
});

describe("C3.2 fresh traffic between passes", () => {
  it("still reaches an older acceptance when thousands of new requests arrive before every pass", async () => {
    const f = make();
    sendingAttempt(f, "buried");
    f.threads.dispatch(`notice ${attentionMarker("batch-buried")}`);
    for (let index = 0; index < 4100; index++) f.threads.dispatch(`old ${index}`);
    let passes = 0;
    while (f.attempts()[0].outcome === "sending" && passes < 12) {
      await f.service.recover(f.tracker.id);
      passes++;
      for (let index = 0; index < 2100; index++) f.threads.dispatch(`fresh ${passes}-${index}`);
    }
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline", inline_event_ref: expect.any(String) });
    expect(passes).toBeLessThanOrEqual(6);
  });
});

describe("C4.1 the end of the acceptance history", () => {
  it("stays sending when the page budget ends on a full page of other acceptances, then goes straight to inline", async () => {
    const f = make();
    sendingAttempt(f, "edge");
    // The request is the oldest of 1861: the pass spends one page on the acceptance watermark and 38 on requests, so exactly
    // one page is left for the acceptance scan, which meets 50 unrelated acceptances before the matching one.
    const request = f.threads.requestOnly(`notice ${attentionMarker("batch-edge")}`);
    for (let index = 0; index < 60; index++) f.threads.dispatch(`other ${index}`);
    f.threads.acceptRequest(request);
    for (let index = 0; index < 1800; index++) f.threads.dispatch(`newer ${index}`);
    await f.service.recover(f.tracker.id, false, false);
    expect(f.attempts()[0].outcome).toBe("sending");
    // The watermark read and one full page of acceptances: the boundary is crossed inside the first pass.
    expect(f.threads.acceptedCalls).toBe(2);
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline", inline_event_ref: expect.any(String) });
  });
});

describe("C4.2 a fixed decision window", () => {
  it("decides unknown for an absent marker although new requests arrive before every pass, and stops there", async () => {
    const f = make();
    sendingAttempt(f, "absent");
    for (let index = 0; index < 2100; index++) f.threads.dispatch(`backlog ${index}`);
    let passes = 0;
    while (f.attempts()[0].outcome === "sending" && passes < 8) {
      for (let index = 0; index < 2100; index++) f.threads.dispatch(`fresh ${passes}-${index}`);
      await f.service.recover(f.tracker.id);
      passes++;
    }
    expect(f.attempts()[0]).toMatchObject({ outcome: "unknown", error: expect.stringContaining("No evidence") });
    expect(passes).toBeLessThanOrEqual(4);
  });

  it("still records a receipt from a request that arrives after the decision", async () => {
    const f = make();
    sendingAttempt(f, "later");
    f.threads.dispatch("something else");
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0].outcome).toBe("unknown");
    f.threads.dispatch(`queued notice dispatched at last ${attentionMarker("batch-later")}`);
    await f.service.recoverLate(f.tracker.id);
    expect(f.attempts()[0].outcome).toBe("inline");
  });
});

describe("C5 the acceptance window and the candidate set", () => {
  const limits = { ...historyLimits };
  afterEach(() => { Object.assign(historyLimits, limits); });

  it("C5.1: decides an unaccepted marked request under continuing acceptance traffic, then records its late receipt", async () => {
    const f = make();
    sendingAttempt(f, "traffic");
    for (let index = 0; index < 100; index++) f.threads.dispatch(`before ${index}`);
    const request = f.threads.requestOnly(`notice ${attentionMarker("batch-traffic")}`);
    for (let index = 0; index < 2100; index++) f.threads.dispatch(`after ${index}`);
    let passes = 1;
    while (f.attempts()[0].outcome === "sending" && passes < 14) {
      for (let index = 0; index < 500; index++) f.threads.dispatch(`more ${passes}-${index}`);
      await f.service.recover(f.tracker.id);
      passes++;
    }
    expect(f.attempts()[0].outcome).toBe("unknown");
    expect(passes).toBeLessThanOrEqual(8);
    // The acceptance arrives after the decision: late evidence, found without delaying anything.
    f.threads.acceptRequest(request);
    for (let pass = 0; pass < 40 && f.attempts()[0].outcome === "unknown"; pass++) await f.service.recoverLate(f.tracker.id);
    expect(f.attempts()[0].outcome).toBe("inline");
  });

  it("C5.2: stays sending when the last request page adds a second candidate after the first scan ended, until the second receipt is read", async () => {
    historyLimits.passPages = 4;
    historyLimits.acceptancePages = 2;
    const f = make();
    sendingAttempt(f, "second");
    const marker = `notice ${attentionMarker("batch-second")}`;
    // Oldest to newest: R2 with its acceptance, 160 filler pairs, R1 (never accepted), 40 filler pairs.
    const older = f.threads.requestOnly(marker);
    f.threads.acceptRequest(older);
    for (let index = 0; index < 160; index++) f.threads.dispatch(`filler ${index}`);
    f.threads.requestOnly(marker);
    for (let index = 0; index < 40; index++) f.threads.dispatch(`newer ${index}`);
    await f.service.recover(f.tracker.id);
    await f.service.recover(f.tracker.id);
    // The second pass read the oldest request page and found the second candidate with no pages left.
    expect(f.attempts()[0].outcome).toBe("sending");
    await f.service.recover(f.tracker.id);
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline", inline_event_ref: expect.any(String) });
  });
});

describe("C5 property: the recovery state machine under random arrival order", () => {
  const limits = { ...historyLimits };
  afterEach(() => { Object.assign(historyLimits, limits); });
  // A small deterministic generator, so a failing seed reproduces.
  const generator = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const MAX_DECISION_PASSES = 14;

  it.each(Array.from({ length: 80 }, (_, index) => index + 1))("seed %i: always decides within a bounded number of passes and never calls a windowed receipt unknown", async (seed) => {
    historyLimits.passPages = 4;
    historyLimits.acceptancePages = 2;
    const random = generator(seed);
    const pick = (n: number) => Math.floor(random() * n);
    const f = make();
    sendingAttempt(f, "p");
    const marker = `notice ${attentionMarker("batch-p")}`;
    const lone: string[] = [];
    const noise = (count: number) => {
      for (let index = 0; index < count; index++) {
        const roll = pick(3);
        if (roll === 0) f.threads.dispatch(`pair ${seed}-${index}`);
        else if (roll === 1) lone.push(f.threads.requestOnly(`lone ${seed}-${index}`));
        else if (lone.length) f.threads.acceptRequest(lone.splice(pick(lone.length), 1)[0]!);
      }
    };
    // Kinds: the receipt is inside the first-pass window, absent, or arrives after the first pass (request, or only its acceptance).
    const kind = (["window", "absent", "unaccepted", "lateAcceptance", "lateRequest", "resent"] as const)[pick(6)]!;
    noise(pick(180));
    let request: string | undefined;
    if (kind !== "absent" && kind !== "lateRequest") request = f.threads.requestOnly(marker);
    noise(pick(120));
    if (kind === "window" || kind === "resent") f.threads.acceptRequest(request!);
    noise(pick(160));
    // A resend: a second request carrying the same marker, never accepted; the older one holds the receipt.
    if (kind === "resent") f.threads.requestOnly(marker);
    noise(pick(120));
    let lateRequestDue = kind === "lateRequest" ? 1 + pick(3) : -1;
    let lateAcceptanceDue = kind === "lateAcceptance" ? 1 + pick(3) : -1;
    const outcomes: string[] = [];
    let pass = 0;
    while (pass < MAX_DECISION_PASSES && (pass === 0 || f.attempts()[0].outcome === "sending")) {
      if (pass > 0) {
        noise(pick(260));
        if (pass === lateRequestDue) { request = f.threads.requestOnly(marker); f.threads.acceptRequest(request); }
        if (pass === lateAcceptanceDue) f.threads.acceptRequest(request!);
      }
      // Decision phase only: late recovery would hide a sending -> unknown -> inline transition inside one call.
      await f.service.recover(f.tracker.id, false, false);
      outcomes.push(f.attempts()[0].outcome);
      pass++;
    }
    const decided = f.attempts()[0].outcome;
    expect(decided, `seed ${seed} ${kind}: ${outcomes.join(",")}`).not.toBe("sending");
    if (kind === "window" || kind === "resent") expect(outcomes, `seed ${seed}`).not.toContain("unknown");
    if (kind === "window" || kind === "resent") expect(decided).toBe("inline");
    // Nothing was ever delivered inside the window: the only acceptable decision is unknown, never a receipt.
    if (kind === "absent" || kind === "unaccepted") expect(decided, `seed ${seed} ${kind}: ${outcomes.join(",")}`).toBe("unknown");
    expect(["inline", "unknown"]).toContain(decided);
    // A receipt that arrived after the window is still recorded as late evidence.
    if (kind === "lateAcceptance" || kind === "lateRequest") {
      for (let extra = 0; extra < 40 && f.attempts()[0].outcome === "unknown"; extra++) {
        if (lateRequestDue >= pass) { request = f.threads.requestOnly(marker); f.threads.acceptRequest(request); lateRequestDue = -1; }
        if (lateAcceptanceDue >= pass) { f.threads.acceptRequest(request!); lateAcceptanceDue = -1; }
        await f.service.recoverLate(f.tracker.id);
      }
      expect(f.attempts()[0].outcome, `seed ${seed} ${kind}`).toBe("inline");
    }
  });
});

describe("C6 the recovery machine", () => {
  const timeout = historyLimits.readTimeoutMs;
  afterEach(() => { historyLimits.readTimeoutMs = timeout; });
  const cursor = (f: ReturnType<typeof make>, id: string) => JSON.parse((f.db.prepare("SELECT recovery_cursor FROM attention_attempts WHERE attempt_id=?").get(id) as { recovery_cursor: string }).recovery_cursor);

  it("C6.1: a queue-only outage is a failed read, never an absence, and a stalled queue read times out", async () => {
    const f = make();
    sendingAttempt(f, "queue");
    f.threads.addRow(MANAGER, `notice ${attentionMarker("batch-queue")}`);
    f.threads.queueFail = true;
    await f.service.recover(f.tracker.id, false, false);
    expect(f.attempts()[0].outcome).toBe("sending");
    expect(cursor(f, "queue").errors).toMatchObject({ count: 1, last: expect.stringContaining("Queue unreadable") });
    // Positive history evidence still wins during the outage.
    f.threads.queueFail = false;
    await f.service.recover(f.tracker.id, false, false);
    expect(f.attempts()[0]).toMatchObject({ outcome: "queued" });
    // A stalled read ends at its timeout instead of blocking the pass.
    const g = make();
    sendingAttempt(g, "stall");
    historyLimits.readTimeoutMs = 20;
    g.threads.queueHang = true;
    const started = Date.now();
    await g.service.recover(g.tracker.id, false, false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(g.attempts()[0].outcome).toBe("sending");
    expect(cursor(g, "stall").errors.count).toBe(1);
  });

  it("C6.2: keeps the pages and candidates already read when a later page fails", async () => {
    const f = make();
    sendingAttempt(f, "partial");
    for (let index = 0; index < 120; index++) f.threads.dispatch(`old ${index}`);
    const request = f.threads.requestOnly(`notice ${attentionMarker("batch-partial")}`);
    f.threads.acceptRequest(request);
    for (let index = 0; index < 10; index++) f.threads.dispatch(`new ${index}`);
    // Every request page below the marked request fails, repeatedly; the marked request and its acceptance stay readable.
    const failBelow = f.threads.requests.find((entry) => entry.requestId === request)!.seq;
    let acceptedReadable = false;
    f.threads.eventsFailWhen = ({ types, beforeSeq }) => (types.includes("client/turn/requested") && beforeSeq !== undefined && Number(beforeSeq) < failBelow) || (types.includes("turn/input/accepted") && !acceptedReadable);
    await f.service.recover(f.tracker.id, false, false);
    expect(f.attempts()[0].outcome).toBe("sending");
    expect(cursor(f, "partial").hit.requestIds).toEqual([request]);
    acceptedReadable = true;
    await f.service.recover(f.tracker.id, false, false);
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline" });
  });

  it("C6.3: recovery of one attempt runs one pass at a time", async () => {
    const f = make();
    sendingAttempt(f, "serial");
    let release!: () => void;
    f.threads.listGateOnce = new Promise<void>((resolve) => { release = resolve; });
    const first = f.service.recover(f.tracker.id, false, false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = f.service.recover(f.tracker.id, false, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The second pass has not read anything while the first holds the attempt.
    expect(f.threads.queueCalls).toBe(1);
    release();
    await Promise.all([first, second]);
    expect(f.threads.queueCalls).toBeGreaterThanOrEqual(1);
  });

  it("C6.3: a failed pass does not overwrite a cursor another process moved, nor decide on its stale error count", async () => {
    const f = make();
    sendingAttempt(f, "stale");
    f.threads.eventsFail = true;
    await f.service.recover(f.tracker.id, false, false);
    f.threads.eventsFail = false;
    f.db.prepare("UPDATE attention_attempts SET recovery_cursor=? WHERE attempt_id='stale'").run(JSON.stringify({ ...cursor(f, "stale"), errors: { count: 4, since: new Date(Date.now() - 3_600_000).toISOString(), last: "x" } }));
    let release!: () => void;
    f.threads.eventsGateOnce = new Promise<void>((resolve) => { release = resolve; });
    const stale = f.service.recover(f.tracker.id, false, false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Another process finished a good pass: the cursor moved on and the errors are gone.
    const moved = JSON.stringify({ high: 999, gaps: [{ from: 500, to: 10 }], accBound: 7 });
    f.db.prepare("UPDATE attention_attempts SET recovery_cursor=? WHERE attempt_id='stale'").run(moved);
    release();
    await stale;
    expect(f.attempts()[0].outcome).toBe("sending");
    expect(f.attempts()[0].recovery_cursor).toBe(moved);
  });

  it("C6.4: matches the marker only in delivered text blocks of our own, and still finds the genuine notice", async () => {
    const f = make();
    sendingAttempt(f, "meta");
    sendingAttempt(f, "foreign");
    sendingAttempt(f, "grouped");
    sendingAttempt(f, "genuine");
    // Metadata-only request (params), accepted: no receipt.
    f.threads.acceptRequest(f.threads.requestOnly("an unrelated notice", { extra: { params: { note: attentionMarker("batch-meta") } } }));
    // A request from another plugin carrying the marker in its text: no receipt either.
    f.threads.acceptRequest(f.threads.requestOnly(`foreign ${attentionMarker("batch-foreign")}`, { extra: { originPluginId: "other-plugin" } }));
    // A foreign queue row carrying the marker is not our notice.
    f.threads.addRow(MANAGER, `foreign row ${attentionMarker("batch-foreign")}`, "other-plugin");
    // The genuine ones: a grouped input accepted, and an appended notice in our own queue row.
    f.threads.acceptRequest(f.threads.requestOnly(`grouped ${attentionMarker("batch-grouped")}`, { grouped: true }));
    f.threads.addRow(MANAGER, `first part\n\n---\n\nsecond ${attentionMarker("batch-genuine")}`);
    await f.service.recover(f.tracker.id, false, false);
    const outcomes = Object.fromEntries(f.attempts().map((a) => [a.attempt_id, a.outcome]));
    expect(outcomes).toEqual({ meta: "unknown", foreign: "unknown", grouped: "inline", genuine: "appended" });
  });
});

describe("C7 ranges", () => {
  const limits = { ...historyLimits };
  afterEach(() => { Object.assign(historyLimits, limits); });
  const cursor = (f: ReturnType<typeof make>, id: string) => JSON.parse((f.db.prepare("SELECT recovery_cursor FROM attention_attempts WHERE attempt_id=?").get(id) as { recovery_cursor: string }).recovery_cursor);

  it("C7.1: a one-shot acceptance-read failure keeps the saved older ranges, so the older accepted candidate is still found", async () => {
    historyLimits.passPages = 4;
    historyLimits.acceptancePages = 2;
    const f = make();
    sendingAttempt(f, "hiccup");
    const marker = `notice ${attentionMarker("batch-hiccup")}`;
    // Oldest to newest: R2 with its acceptance, 160 filler pairs, R1 (never accepted), 40 filler pairs.
    f.threads.acceptRequest(f.threads.requestOnly(marker));
    for (let index = 0; index < 160; index++) f.threads.dispatch(`filler ${index}`);
    f.threads.requestOnly(marker);
    for (let index = 0; index < 40; index++) f.threads.dispatch(`newer ${index}`);
    await f.service.recover(f.tracker.id, false, false);
    const before = cursor(f, "hiccup");
    expect(before.hit.requestIds).toHaveLength(1);
    expect(before.gaps.length).toBeGreaterThan(0);
    // The pass that starts with a saved candidate and older ranges fails on its very first read (the acceptance scan).
    f.threads.eventsFail = true;
    await f.service.recover(f.tracker.id, false, false);
    f.threads.eventsFail = false;
    // The failed pass still holds every range that was not read through, and the candidate.
    expect(cursor(f, "hiccup").gaps.filter((gap: { late?: boolean }) => !gap.late)).toEqual(before.gaps.filter((gap: { late?: boolean }) => !gap.late));
    expect(cursor(f, "hiccup").hit).toEqual(before.hit);
    for (let pass = 0; pass < 6 && f.attempts()[0].outcome === "sending"; pass++) await f.service.recover(f.tracker.id, false, false);
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline" });
  });

  it("C7.2: a head range that keeps failing neither blocks readable older ranges nor piles up identical saved ranges", async () => {
    historyLimits.passPages = 3;
    historyLimits.acceptancePages = 2;
    const f = make();
    sendingAttempt(f, "head");
    f.threads.acceptRequest(f.threads.requestOnly(`notice ${attentionMarker("batch-head")}`));
    for (let index = 0; index < 200; index++) f.threads.dispatch(`filler ${index}`);
    await f.service.recover(f.tracker.id, false, false);
    expect(f.attempts()[0].outcome).toBe("sending");
    for (let index = 0; index < 10; index++) f.threads.dispatch(`fresh ${index}`);
    // From here the newest page cannot be read at all; the older ranges can.
    f.threads.eventsFailWhen = ({ types, beforeSeq }) => types.includes("client/turn/requested") && beforeSeq === undefined;
    const headRanges = () => (cursor(f, "head").gaps as { from?: number; to?: number; late?: boolean }[]).filter((gap) => gap.from === undefined && gap.late);
    for (let pass = 0; pass < 8 && f.attempts()[0].outcome === "sending"; pass++) {
      await f.service.recover(f.tracker.id, false, false);
      expect(headRanges().length).toBeLessThanOrEqual(1);
    }
    expect(f.attempts()[0]).toMatchObject({ outcome: "inline" });
  });
});

describe("C1.10 monotonic receipts", () => {
  it("does not let a stale empty search overwrite an acceptance another process recorded", async () => {
    const f = make();
    unknownAttempt(f, "race", new Date().toISOString(), "sending");
    let release!: () => void;
    f.threads.listGateOnce = new Promise<void>((resolve) => { release = resolve; });
    const stale = f.service.recover(f.tracker.id, false, false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Another process settles the attempt while this search is still reading an empty queue.
    f.db.prepare("UPDATE attention_attempts SET outcome='queued', queued_message_id='qm_other', accepted_at=? WHERE attempt_id='race'").run(new Date().toISOString());
    release();
    await stale;
    expect(f.attempts()[0]).toMatchObject({ outcome: "queued", error: null });
  });
});

describe("C1.15 the manager key", () => {
  it("is read as `manager` through the CLI and refused by config set", async () => {
    const f = make();
    registerTasksCli(f.bb, f.store, { name: "Work Board", version: "test" });
    const read = await f.harness.runCli(["config", "get", "manager", "--project", "ATT", "--json"]);
    expect(read.exitCode, read.stderr).toBe(0);
    expect(JSON.parse(read.stdout).values).toEqual({ manager: MANAGER });
    const write = await f.harness.runCli(["config", "set", "manager", "thr_other", "--project", "ATT"]);
    expect(write.exitCode).not.toBe(0);
    expect(write.stderr + write.stdout).toMatch(/by the project manager or the owner/);
  });
});
