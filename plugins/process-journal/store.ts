import { createHash, randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import {
  boardDisplaySchema, boardDisplayWriteSchema, configSchema, fallbackManager, isOpen, type BoardLink, type Config, type Entry, type EntryEdit, type Input, type JournalEvent,
  type Observation, type PendingTranslation, type Proposal, type Run, type State, type Transition,
} from "./contract";
import { proposalMissingMessage, requireCondition } from "./errors";
import { createNoticeStore } from "./notice-actions";
import { createReviewStore, entryContentChanged, type ReviewIdentity } from "./reviews";
import { assertNoSecretsInValue } from "./secret-guard";
import { cutoff, occurrence } from "./time";

export const versionOne = `
CREATE TABLE config (project TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE entries (project TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project,id));
CREATE TABLE proposals (project TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, manager TEXT NOT NULL,
  updated INTEGER NOT NULL, deadline INTEGER NOT NULL, check_at INTEGER, metric_key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project,id));
CREATE INDEX proposal_scope ON proposals(project,manager,state,updated);
CREATE INDEX proposal_entry ON proposals(project,json_extract(body,'$.entryId'));
CREATE TABLE timeline (seq INTEGER PRIMARY KEY, project TEXT NOT NULL, proposal TEXT NOT NULL, at INTEGER NOT NULL,
  kind TEXT NOT NULL, body TEXT NOT NULL);
CREATE INDEX timeline_proposal ON timeline(project,proposal,at);
CREATE TABLE links (project TEXT NOT NULL, proposal TEXT NOT NULL, task TEXT NOT NULL, deadline INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(project,proposal,task));
CREATE UNIQUE INDEX one_deadline ON links(project,proposal) WHERE deadline = 1;
CREATE TABLE effects (id TEXT PRIMARY KEY, project TEXT NOT NULL, subject TEXT NOT NULL, kind TEXT NOT NULL, phase TEXT NOT NULL,
  obligation INTEGER NOT NULL, next INTEGER NOT NULL, status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
CREATE INDEX effects_pending ON effects(status,next);
CREATE TABLE runs (project TEXT NOT NULL, id TEXT NOT NULL, occurrence TEXT NOT NULL, status TEXT NOT NULL,
  body TEXT NOT NULL, PRIMARY KEY(project,id), UNIQUE(project,occurrence));
CREATE TABLE run_scans (project TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE fix_requests (project TEXT NOT NULL, proposal TEXT NOT NULL, request TEXT NOT NULL, board TEXT NOT NULL,
  deadline INTEGER NOT NULL, task TEXT, PRIMARY KEY(project,proposal,request));
`;

export const boardDisplayMigration = `
CREATE TABLE IF NOT EXISTS board_display (
  project TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  body TEXT
);
`;

export const boardManagerMigration = `CREATE TABLE board_managers (project TEXT PRIMARY KEY, board TEXT NOT NULL, manager TEXT NOT NULL);`;

type Body = { body: string };
const parse = <T>(row: unknown): T => JSON.parse((row as Body).body) as T;
const json = JSON.stringify;
const openSql = "p.state IN ('proposed','applied','measuring')";
const nextDeadline = `CASE WHEN p.state='measuring' AND p.check_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM timeline m WHERE m.project=p.project AND m.proposal=p.id AND m.kind LIKE 'measurement:%'
  AND json_extract(m.body,'$.measurementSpec')=p.metric_key
) THEN p.check_at ELSE p.deadline END`;
export const stableId = (...parts: (string | number)[]) => createHash("sha256").update(json(parts)).digest("hex");
export type EffectKind = "wake" | "metric" | "manual" | "manager" | "ownerAsk" | "ownerNotice" | "run";
export type EffectPhase = "check" | "decision" | "review" | "run";
export const effectId = (project: string, subject: string, obligation: number, kind: EffectKind, phase: EffectPhase) =>
  stableId(project, subject, obligation, kind, phase);
export type Effect = {
  id: string; project: string; subject: string; kind: EffectKind; phase: EffectPhase; obligation: number;
  next: number; status: "pending" | "sending" | "sent" | "uncertain" | "failed"; tries: number;
};

export const entryEditMigration = `
CREATE TABLE IF NOT EXISTS entry_edits (
  project TEXT NOT NULL, entry TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(project,entry,revision)
);
CREATE TABLE IF NOT EXISTS entry_pending_translations (
  project TEXT NOT NULL, entry TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project,entry)
);
CREATE TABLE IF NOT EXISTS entry_review_hashes (
  project TEXT NOT NULL, entry TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(project,entry,hash)
);
`;

function readEntry(row: unknown): Entry {
  const body = parse<Entry>(row);
  return { ...body, revision: body.revision ?? 1 };
}

export { JournalError, requireCondition } from "./errors";

type EventData = Omit<JournalEvent, "seq" | "at">;
type TranslationProposal = { proposalId: string; revision: number; identity: ReviewIdentity };

export function createStore(db: Database, now: () => number = Date.now) {
  function config(project: string): Config {
    const row = db.prepare("SELECT body FROM config WHERE project=?").get(project);
    return row ? { ...parse<Config>(row), incidentOnly: parse<Config>(row).incidentOnly ?? false } : configSchema.parse({});
  }
  const configuredProjects = () => (db.prepare("SELECT project, body FROM config ORDER BY project").all() as (Body & { project: string })[])
    .map(row => ({ projectId: row.project, config: parse<Config>(row) }));
  function setConfig(project: string, key: string, value: unknown, hasBoardManager = false) {
    assertNoSecretsInValue(value, "configuration");
    const previous = config(project);
    const next = configSchema.parse({ ...previous, [key]: value });
    requireCondition(!next.defaultManager || next.managers.includes(next.defaultManager), "invalid_manager", "Default manager must be in Managers");
    requireCondition(!next.enabled || next.incidentOnly || next.defaultManager || hasBoardManager,
      "missing_default", "Set a default manager or an assigned Work Board manager before enabling the journal");
    requireCondition(!next.scheduleEnabled || next.scheduleSkill && (next.scheduleManager || next.defaultManager || next.boardProject || hasBoardManager),
      "missing_schedule", "Set the scheduled skill and a manager before enabling the schedule");
    db.transaction(() => {
      db.prepare("INSERT INTO config VALUES (?,?) ON CONFLICT(project) DO UPDATE SET body=excluded.body").run(project, json(next));
      if (previous.boardProject !== next.boardProject || (!next.boardProject && next.defaultManager !== null)) {
        db.prepare("DELETE FROM board_managers WHERE project=?").run(project);
      }
    })();
    if (["enabled", "incidentOnly", "scheduleEnabled", "scheduleTime", "scheduleCoveredThrough", "timeZone"].includes(key)) {
      db.prepare("DELETE FROM run_scans WHERE project=?").run(project);
    }
    return next[key as keyof Config];
  }
  function boardDisplay(project: string) {
    const row = db.prepare("SELECT revision,body FROM board_display WHERE project=?").get(project) as
      { revision: number; body: string | null } | undefined;
    return boardDisplaySchema.parse({ revision: row?.revision ?? 0, columns: row?.body == null ? null : JSON.parse(row.body) });
  }
  const setBoardDisplay = db.transaction((project: string, value: unknown) => {
    assertNoSecretsInValue(value, "board display");
    const { expectedRevision, columns } = boardDisplayWriteSchema.parse(value);
    const current = boardDisplay(project);
    if (current.revision !== expectedRevision) return { ok: false, code: "board_display_conflict", current } as const;
    const revision = expectedRevision + 1;
    db.prepare(`INSERT INTO board_display VALUES (?,?,?) ON CONFLICT(project) DO UPDATE
      SET revision=excluded.revision,body=excluded.body`).run(project, revision, columns === null ? null : json(columns));
    return { ok: true, revision, columns } as const;
  });
  function entry(project: string, id: string) {
    const row = db.prepare("SELECT body FROM entries WHERE project=? AND id=?").get(project, id);
    requireCondition(row, "entry_missing", "Entry does not exist in this project");
    return readEntry(row);
  }
  function pendingTranslation(e: Entry): PendingTranslation | undefined {
    if (!e.translationPending) return undefined;
    const row = db.prepare("SELECT body FROM entry_pending_translations WHERE project=? AND entry=?").get(e.projectId, e.id);
    requireCondition(row, "translation_not_pending", "The pending translation record is unavailable");
    return { ...parse<Omit<PendingTranslation, "revision">>(row), revision: e.revision };
  }
  function reviewEntry(project: string, id: string) {
    const current = entry(project, id);
    return { ...current, ...pendingTranslation(current)?.before };
  }
  function entryHashesEquivalent(project: string, id: string, a: string, b: string) {
    if (a === b) return true;
    // A prior release could carry approval across confirmed translations.
    const row = db.prepare("SELECT count(*) AS count FROM entry_review_hashes WHERE project=? AND entry=? AND hash IN (?, ?)")
      .get(project, id, a, b) as { count: number };
    return row.count === 2;
  }
  function entryProposals(project: string, id: string) {
    return db.prepare("SELECT body FROM proposals WHERE project=? AND json_extract(body,'$.entryId')=? ORDER BY id")
      .all(project, id).map(parse<Proposal>);
  }
  function findProposal(project: string, id: string) {
    const row = db.prepare("SELECT body FROM proposals WHERE project=? AND id=?").get(project, id);
    return row ? parse<Proposal>(row) : undefined;
  }
  function proposal(project: string, id: string, revision?: number) {
    const row = findProposal(project, id);
    requireCondition(row, "proposal_missing", proposalMissingMessage);
    requireCondition(revision === undefined || row.revision === revision, "stale_revision", "Proposal changed. Reload it and try again");
    return row;
  }
  const metricIdentity = (p: Proposal) => stableId(p.metric.definition, p.metric.unit ?? "", p.metric.command ?? "");
  function save(p: Proposal) {
    db.prepare(`INSERT INTO proposals VALUES (@projectId,@id,@state,@managerId,@updatedAt,@deadlineAt,@checkAt,@metricKey,@body)
      ON CONFLICT(project,id) DO UPDATE SET state=excluded.state, manager=excluded.manager, updated=excluded.updated,
      deadline=excluded.deadline, check_at=excluded.check_at, metric_key=excluded.metric_key, body=excluded.body`)
      .run({ ...p, metricKey: metricIdentity(p), body: json(p) });
    return p;
  }
  function event(project: string, id: string, data: EventData, at = now()) {
    const row = db.prepare("INSERT INTO timeline(project,proposal,at,kind,body) VALUES (?,?,?,?,?)")
      .run(project, id, at, data.kind, json(data));
    return { ...data, at, seq: Number(row.lastInsertRowid) };
  }
  function events(project: string, id: string, before?: number) {
    const rows = db.prepare(`SELECT seq,at,body FROM timeline WHERE project=? AND proposal=? AND (? IS NULL OR seq<?)
      ORDER BY seq DESC LIMIT 51`).all(project, id, before ?? null, before ?? null) as (Body & { seq: number; at: number })[];
    const page = rows.slice(0, 50);
    return { events: page.map(row => ({ ...parse<EventData>(row), seq: row.seq, at: row.at })),
      nextBefore: rows.length > 50 ? page.at(-1)!.seq : null };
  }
  const linkedProposals = (project: string) => db.prepare(`SELECT DISTINCT p.body FROM proposals p
    JOIN links l ON l.project=p.project AND l.proposal=p.id WHERE p.project=?`).all(project).map(parse<Proposal>);
  const openProposals = (project: string) => db.prepare("SELECT body FROM proposals WHERE project=? AND state IN ('proposed','applied','measuring')")
    .all(project).map(parse<Proposal>);
  function manager(project: string, id?: string, boardManager?: string) {
    const c = config(project);
    const resolved = id ?? fallbackManager(c, boardManager);
    requireCondition(resolved && (c.managers.includes(resolved) || resolved === boardManager), "invalid_manager", "Choose a configured manager for this project");
    return resolved;
  }
  function checkFuture(at: number) {
    requireCondition(at > now(), "invalid_deadline", "The deadline must be in the future");
  }
  function requireCreator(project: string, actor: string, boardManager?: string) {
    const c = config(project);
    requireCondition(!(c.enabled && c.incidentOnly) || c.managers.includes(actor) || actor === boardManager, "invalid_actor",
      "In an incident-only project, create records from a configured manager thread after discussing them with the owner");
  }
  // Re-read from config on every call: the proposal's own manager, still configured, in an enabled incident-only project.
  function incidentManager(p: Proposal, actor: string, boardManager?: string) {
    const c = config(p.projectId);
    return c.enabled && c.incidentOnly && actor === p.managerId && (c.managers.includes(actor) || actor === boardManager);
  }
  function addProposal(project: string, entryId: string, data: Input<"proposal.add">["proposal"], actor: string, runId?: string, boardManager?: string) {
    requireCreator(project, actor, boardManager);
    entry(project, entryId);
    const { key, managerId, ...fields } = data;
    requireCondition(!runId || key, "missing_key", "Provide a stable proposal key for scheduled review submissions");
    const id = key ? stableId(project, entryId, "proposal", runId ?? "", key) : randomUUID();
    if (runId) requireCondition(run(project, runId).managerId === actor, "invalid_actor", "Only the scheduled manager can submit results");
    const prior = findProposal(project, id);
    if (prior) return prior;
    if (runId) ensureActiveRun(project, runId, actor);
    assertNoSecretsInValue(data, "proposal");
    checkFuture(fields.deadlineAt);
    const at = now();
    const p = save({ ...fields, projectId: project, entryId, id, managerId: manager(project, managerId, boardManager),
      state: "proposed", revision: 1, obligation: 1, checkAt: null, createdAt: at, updatedAt: at });
    reviews.participant(p, actor);
    reviews.participant(p, p.managerId);
    event(project, id, { kind: "transition", actor, state: "proposed", deadlineAt: p.deadlineAt, message: "Proposal recorded" }, at);
    return p;
  }
  const insertProposal = db.transaction((input: Input<"proposal.add">, actor: string, boardManager?: string) =>
    addProposal(input.projectId, input.entryId, input.proposal, actor, input.runId, boardManager));
  const addEntry = db.transaction((input: Input<"entry.add">, actor: string, boardManager?: string) => {
    const { projectId: project, key, proposal: first, ...fields } = input;
    requireCreator(project, actor, boardManager);
    requireCondition(!input.runId || key, "missing_key", "Provide a stable entry key for scheduled review submissions");
    const id = key ? stableId(project, "entry", input.runId ?? "", key) : randomUUID();
    if (input.runId) requireCondition(run(project, input.runId).managerId === actor, "invalid_actor", "Only the scheduled manager can submit results");
    const previous = db.prepare("SELECT body FROM entries WHERE project=? AND id=?").get(project, id);
    if (previous) {
      const created = db.prepare(`SELECT body FROM proposals WHERE project=? AND json_extract(body,'$.entryId')=?
        ORDER BY updated,id LIMIT 1`).get(project, id);
      return { entry: readEntry(previous), proposal: created ? parse<Proposal>(created) : null };
    }
    if (input.runId) ensureActiveRun(project, input.runId, actor);
    assertNoSecretsInValue(input, "entry");
    const e = { ...fields, id, projectId: project, revision: 1, createdAt: now(), createdBy: actor };
    db.prepare("INSERT INTO entries VALUES (?,?,?)").run(project, id, json(e));
    return { entry: e, proposal: first ? addProposal(project, id, { ...first, key: first.key ?? "first" }, actor, input.runId, boardManager) : null };
  });
  function saveEntry(e: Entry, audit: EntryEdit) {
    db.prepare("UPDATE entries SET body=? WHERE project=? AND id=?").run(json(e), e.projectId, e.id);
    db.prepare("INSERT INTO entry_edits VALUES (?,?,?,?)").run(e.projectId, e.id, e.revision, json(audit));
  }
  function clearPending(e: Entry) {
    delete e.translationPending;
    db.prepare("DELETE FROM entry_pending_translations WHERE project=? AND entry=?").run(e.projectId, e.id);
  }
  function clearEntryEquivalence(e: Entry) {
    db.prepare("DELETE FROM entry_review_hashes WHERE project=? AND entry=?").run(e.projectId, e.id);
  }
  function translationEditors(e: Entry, baseRevision: number) {
    const rows = db.prepare(`SELECT DISTINCT json_extract(body,'$.actor') AS actor FROM entry_edits
      WHERE project=? AND entry=? AND revision>? AND json_extract(body,'$.translation')=1`)
      .all(e.projectId, e.id, baseRevision) as { actor: string }[];
    return rows.map(row => row.actor);
  }
  function recordEntryChange(linked: Proposal[], audit: EntryEdit, change: Pick<JournalEvent, "kind" | "message">,
    revisionChanged: boolean, materialEditors?: string[]) {
    for (const p of linked) {
      event(p.projectId, p.id, { ...change, actor: audit.actor }, audit.at);
      if (revisionChanged && isOpen(p.state)) {
        if (materialEditors) {
          for (const editor of materialEditors) reviews.participant(p, editor);
          reviews.retireExperiment(p);
        }
        save({ ...p, revision: p.revision + 1, updatedAt: audit.at });
      }
    }
  }
  const updateEntry = db.transaction((i: Input<"entry.update">, actor: string) => {
    const { projectId, entryId, patch } = i;
    const previous = entry(projectId, entryId);
    requireCondition(previous.revision === i.revision, "stale_revision", "Entry changed. Reload it and try again");
    assertNoSecretsInValue(patch, "entry");
    const next = { ...previous, ...patch };
    const field = Object.keys(patch)[0] as Exclude<EntryEdit["field"], "translation">;
    if (json(previous[field]) === json(next[field])) return previous;
    const at = now();
    next.revision++;
    const auditData = { revision: next.revision, at, actor, ...(i.translation ? { translation: true as const } : {}) };
    const audit: EntryEdit = field === "links" ? { ...auditData, field, previous: previous.links, value: next.links }
      : { ...auditData, field, previous: previous[field], value: next[field] };
    const material = entryContentChanged(previous, next);
    let materialEditors: string[] | undefined;
    if (material && i.translation && !previous.translationPending) {
      const { title, failure, gap, links } = previous;
      db.prepare("INSERT INTO entry_pending_translations VALUES (?,?,?)").run(projectId, entryId,
        json({ baseRevision: previous.revision, before: { title, failure, gap, links } }));
      next.translationPending = true;
    } else if (material && !i.translation) {
      const pending = pendingTranslation(previous);
      materialEditors = pending ? [actor, ...translationEditors(previous, pending.baseRevision)] : [actor];
      if (pending) clearPending(next);
      clearEntryEquivalence(next);
    }
    saveEntry(next, audit);
    const description = i.translation ? `Updated entry ${field} as translation` : `Updated entry ${field}`;
    recordEntryChange(entryProposals(projectId, entryId), audit,
      { kind: "entry_updated", message: `${description} (revision ${next.revision})` }, material, materialEditors);
    return next;
  });
  function entryHistory(i: Input<"entry.history">) {
    const pending = pendingTranslation(entry(i.projectId, i.entryId));
    const rows = db.prepare(`SELECT body FROM entry_edits WHERE project=? AND entry=?
      AND (? IS NULL OR revision<?) ORDER BY revision DESC LIMIT ?`)
      .all(i.projectId, i.entryId, i.beforeRevision ?? null, i.beforeRevision ?? null, i.limit + 1).map(parse<EntryEdit>);
    const items = rows.slice(0, i.limit);
    return { items, nextBeforeRevision: rows.length > i.limit ? items.at(-1)!.revision : null, ...(pending && { pendingTranslation: pending }) };
  }
  function reviewableTranslation(project: string, item: Input<"entry.reviewTranslations">["translations"][number]) {
    const current = entry(project, item.entryId);
    requireCondition(current.revision === item.revision, "stale_revision", "Entry changed. Reload it and try again");
    const pending = pendingTranslation(current);
    requireCondition(pending, "translation_not_pending", "The entry has no pending translation");
    return { current, pending, linked: entryProposals(project, item.entryId) };
  }
  const reviewTranslations = db.transaction((i: Input<"entry.reviewTranslations">, actor: string, verified: Map<string, TranslationProposal[]>) => {
    assertNoSecretsInValue(i.feedback, "translation review");
    const checked = i.translations.map(item => {
      const scope = reviewableTranslation(i.projectId, item);
      const open = scope.linked.filter(p => isOpen(p.state));
      const identities = verified.get(item.entryId);
      requireCondition(identities && identities.length === open.length, "stale_review", "Linked proposals changed. Reload the translation");
      const editors = translationEditors(scope.current, scope.pending.baseRevision);
      requireCondition(!reviews.entryConflict(scope.current, actor), "reviewer_conflict",
        "Choose a reviewer independent of the entry author and translation editors");
      for (const p of open) {
        const verified = identities.find(candidate => candidate.proposalId === p.id);
        requireCondition(verified && p.revision === verified.revision && verified.identity.reviewerId === actor,
          "stale_review", "Linked proposals changed. Reload the translation");
        reviews.independent(p, verified.identity);
      }
      return { current: scope.current, linked: scope.linked, editors, verdict: item.verdict };
    });
    const at = now();
    return { entries: checked.map(({ current, linked, editors, verdict }) => {
      const next = { ...current, revision: current.revision + 1 };
      clearPending(next);
      clearEntryEquivalence(next);
      const audit = { revision: next.revision, at, actor, field: "translation", verdict, ...(i.feedback && { feedback: i.feedback }) } as const;
      saveEntry(next, audit);
      const message = `Entry translation ${verdict} (revision ${next.revision})`;
      recordEntryChange(linked, audit, { kind: "entry_translation", message: i.feedback ? `${message}\n${i.feedback}` : message },
        true, editors);
      return next;
    }) };
  });
  function editProposal(i: Input<"proposal.update">, actor: string, managerVerified = false, boardManager?: string) {
    const p = proposal(i.projectId, i.proposalId, i.revision);
    const patch = i.patch;
    requireCondition(isOpen(p.state), "closed", "Closed proposals are read-only");
    assertNoSecretsInValue(patch, "proposal");
    if (patch.deadlineAt !== undefined) checkFuture(patch.deadlineAt);
    if (patch.checkAt !== undefined) {
      requireCondition(p.state === "measuring", "invalid_state", "Enter Measuring before setting a check date");
      checkFuture(patch.checkAt);
    }
    const next = { ...p, ...patch };
    requireCondition(next.checkAt === null || next.checkAt < next.deadlineAt, "invalid_deadline", "Check must be before the decision deadline");
    if (patch.managerId !== undefined && !managerVerified) manager(p.projectId, patch.managerId, boardManager);
    const changed = Object.keys(patch).filter(key => json(p[key as keyof Proposal]) !== json(next[key as keyof Proposal]));
    if (!changed.length) return p;
    const obligationChanged = ["managerId", "deadlineAt", "checkAt", "metric"].some(key => changed.includes(key));
    if (obligationChanged) next.obligation++;
    if (changed.includes("managerId")) event(p.projectId, p.id, { kind: "reassigned", actor, message: `Reassigned from ${p.managerId} to ${next.managerId}` });
    const other = changed.filter(key => key !== "managerId");
    if (other.length) {
      const deadlines = other.filter(key => key === "checkAt" || key === "deadlineAt")
        .map(key => `${key === "checkAt" ? "Check" : "Deadline"}: ${p[key] === null ? "unset" : new Date(p[key]).toISOString()} → ${new Date(next[key]!).toISOString()}`);
      event(p.projectId, p.id, { kind: "updated", actor, message: [`Updated ${other.join(", ")}`, ...deadlines].join("\n") });
    }
    reviews.proposalEdited(p, next, actor);
    return save({ ...next, revision: p.revision + 1, updatedAt: now() });
  }
  const update = db.transaction((i: Input<"proposal.update">, actor: string, boardManager?: string) => editProposal(i, actor, false, boardManager));
  const reassignFromNotice = (p: Proposal, managerId: string, actor: string) => editProposal({
    projectId: p.projectId, proposalId: p.id, revision: p.revision, patch: { managerId },
  }, actor, true);
  const observeBoardManager = db.transaction((project: string, board: string, managerId: string) => {
    const c = config(project);
    if (!c.enabled || (c.boardProject ? c.boardProject !== board : c.defaultManager !== null)) return;
    const prior = db.prepare("SELECT board,manager FROM board_managers WHERE project=?").get(project) as { board: string; manager: string } | undefined;
    if (prior?.board === board && prior.manager !== managerId) {
      for (const p of openProposals(project)) if (p.managerId === prior.manager) {
        editProposal({ projectId: project, proposalId: p.id, revision: p.revision, patch: { managerId } }, "Work Board", true);
      }
    }
    db.prepare("INSERT INTO board_managers VALUES (?,?,?) ON CONFLICT(project) DO UPDATE SET board=excluded.board,manager=excluded.manager")
      .run(project, board, managerId);
  });
  function measured(project: string, id: string) {
    const p = proposal(project, id);
    return Boolean(db.prepare(`SELECT 1 FROM timeline WHERE project=? AND proposal=? AND kind LIKE 'measurement:%'
      AND json_extract(body,'$.measurementSpec')=? LIMIT 1`).get(project, id, metricIdentity(p)));
  }
  function changeState(p: Proposal, transition: Transition, actor: string, identity?: ReviewIdentity, hypothesis?: ReviewIdentity, boardManager?: string) {
    assertNoSecretsInValue(transition, "decision");
    const { state, reason } = transition;
    const allowed: Record<State, State[]> = {
      proposed: ["applied", "withdrawn"], applied: ["measuring", "withdrawn"],
      measuring: ["kept", "reverted", "withdrawn"], kept: [], reverted: [], withdrawn: [],
    };
    const emergency = state === "reverted" && transition.override === true && (p.state === "applied" || p.state === "measuring");
    requireCondition(allowed[p.state].includes(state) || emergency, "invalid_transition", `Cannot move ${p.state} to ${state}`);
    if ((state === "kept" || state === "reverted") && !emergency) {
      requireCondition(measured(p.projectId, p.id), "no_measurement", "Record a measurement before deciding");
    }
    if ((state === "applied" || state === "kept") && incidentManager(p, actor, boardManager)) reviews.requireTranslationResolved(p);
    else {
      if (state === "applied") reviews.guard(p, "hypothesis", identity, actor);
      if (state === "kept") {
        reviews.guard(p, "result", identity);
        if (!reviews.summary(p).legacy || hypothesis) reviews.guard(p, "hypothesis", hypothesis);
      }
    }
    if (state === "applied" || state === "measuring") reviews.participant(p, actor);
    if (!isOpen(state)) reviews.retireClosed(p);
    const at = now();
    const deadlineAt = "deadlineAt" in transition ? transition.deadlineAt : at;
    const checkAt = "checkAt" in transition ? transition.checkAt : null;
    if (isOpen(state)) checkFuture(deadlineAt);
    if (checkAt !== null) {
      checkFuture(checkAt);
      requireCondition(checkAt < deadlineAt, "invalid_deadline", "Check must be before the decision deadline");
    }
    event(p.projectId, p.id, { kind: "transition", state, actor, deadlineAt, checkAt,
      message: emergency ? `Urgent rollback decision: ${reason}` : reason }, at);
    return save({ ...p, state, deadlineAt, checkAt, updatedAt: at, revision: p.revision + 1, obligation: p.obligation + 1 });
  }
  const transition = db.transaction((i: Input<"proposal.transition">, actor: string, identity?: ReviewIdentity, hypothesis?: ReviewIdentity, boardManager?: string) =>
    changeState(proposal(i.projectId, i.proposalId, i.revision), i.transition, actor, identity, hypothesis, boardManager));
  function recordMeasurement(p: Proposal, observation: Observation, actor: string, source: "manual" | "script") {
    requireCondition(p.state === "measuring", "invalid_state", "Measurements require a proposal in Measuring");
    assertNoSecretsInValue(observation, "measurement");
    if (source === "manual") reviews.participant(p, actor);
    event(p.projectId, p.id, { kind: `measurement:${source}`, actor, message: source === "manual" ? "Manual observation" : "Metric command observation",
      observation, unit: p.metric.unit, measurementSpec: metricIdentity(p) });
    return save({ ...p, revision: p.revision + 1, updatedAt: now() });
  }
  const measure = db.transaction((i: Input<"proposal.measure">, actor: string) =>
    recordMeasurement(proposal(i.projectId, i.proposalId, i.revision), i.observation, actor, "manual"));
  const comment = db.transaction((project: string, id: string, actor: string, kind: "comment" | "rollback", text: string) => {
    const p = proposal(project, id);
    requireCondition(kind !== "rollback" || p.state === "reverted", "invalid_state", "Rollback evidence requires a reverted proposal");
    assertNoSecretsInValue(text, kind);
    return event(project, id, { kind, actor, message: text });
  });
  function listEntries(i: Input<"entry.list">) {
    const rows = db.prepare(`SELECT e.body FROM entries e WHERE e.project=? AND
      (?=0 OR NOT EXISTS(SELECT 1 FROM proposals p WHERE p.project=e.project AND json_extract(p.body,'$.entryId')=e.id))
      AND (? IS NULL OR COALESCE(json_extract(e.body,'$.translationPending'),0)=?)
      ORDER BY json_extract(e.body,'$.createdAt') DESC,e.id LIMIT ? OFFSET ?`)
      .all(i.projectId, Number(Boolean(i.unproposed)), i.translationPending === undefined ? null : Number(i.translationPending),
        Number(i.translationPending ?? false), i.limit + 1, i.offset).map(readEntry);
    return { items: rows.slice(0, i.limit), nextOffset: rows.length > i.limit ? i.offset + i.limit : null };
  }
  function list(i: Input<"list">) {
    const c = config(i.projectId);
    const at = now();
    const after = cutoff(at, c.timeZone, i.range);
    const clauses = ["p.project=@projectId"];
    if (i.managerId) clauses.push("p.manager=@managerId");
    if (i.state) clauses.push("p.state=@state");
    if (i.view === "board" || i.overdue) clauses.push(openSql);
    if (i.overdue) clauses.push(`(${nextDeadline})<=@at`);
    if (i.view === "history") clauses.push("EXISTS(SELECT 1 FROM timeline t WHERE t.project=p.project AND t.proposal=p.id AND t.kind='transition' AND t.at>=@after)");
    const order = i.overdue ? "nextAt,p.id" : "p.updated DESC,p.id";
    const from = `FROM proposals p JOIN entries e
      ON e.project=p.project AND e.id=json_extract(p.body,'$.entryId') WHERE ${clauses.join(" AND ")}`;
    const args = { ...i, at, after, page: i.limit + 1 };
    const rows = db.prepare(`SELECT p.body, e.body AS entry, ${nextDeadline} AS nextAt ${from}
      ORDER BY ${order} LIMIT @page OFFSET @offset`).all(args) as (Body & { entry: string; nextAt: number })[];
    const count = i.withTotal ? db.prepare(`SELECT COUNT(*) AS total ${from}`).get(args) as { total: number } : undefined;
    return { ...count, timeZone: c.timeZone, items: rows.slice(0, i.limit).map(row => {
      const proposal = parse<Proposal>(row);
      return { proposal, entry: readEntry({ body: row.entry }), nextAt: row.nextAt, review: reviews.summary(proposal),
        overdue: isOpen(proposal.state) && row.nextAt <= at };
    }), nextOffset: rows.length > i.limit ? i.offset + i.limit : null };
  }
  function digest(project: string, managerId?: string) {
    const at = now(), after = cutoff(at, config(project).timeZone, "week");
    const scope = "p.project=@project AND (@manager IS NULL OR p.manager=@manager)";
    const args = { project, manager: managerId ?? null, at, after };
    const rows = db.prepare(`SELECT json_extract(t.body,'$.state') AS state, count(*) AS count FROM timeline t
      JOIN proposals p ON p.project=t.project AND p.id=t.proposal WHERE ${scope} AND t.kind='transition' AND t.at>=@after
      GROUP BY state`).all(args) as { state: State; count: number }[];
    const overdue = db.prepare(`SELECT count(*) AS total FROM proposals p WHERE ${scope} AND (${nextDeadline})<=@at
      AND ${openSql}`).get(args) as { total: number };
    const count = (state: State) => rows.find(row => row.state === state)?.count ?? 0;
    return { applied: count("applied"), kept: count("kept"), reverted: count("reverted"), overdue: overdue.total };
  }
  const links = (project: string, id: string) => db.prepare("SELECT body FROM links WHERE project=? AND proposal=? ORDER BY task").all(project, id).map(parse<BoardLink>);
  function saveLink(p: Proposal, link: BoardLink) {
    db.prepare(`INSERT INTO links VALUES (?,?,?,?,?) ON CONFLICT(project,proposal,task)
      DO UPDATE SET deadline=excluded.deadline,body=excluded.body`).run(p.projectId, p.id, link.taskId, Number(link.deadlineSource), json(link));
    return link;
  }
  function adjustCheck(snapshot: Proposal, at: number | null, actor: string) {
    const p = proposal(snapshot.projectId, snapshot.id);
    requireCondition(p.obligation === snapshot.obligation, "stale_revision", "Check obligation changed. Reload it and try again");
    if (at === p.checkAt) return p;
    requireCondition(p.state === "measuring" && at !== null && at < p.deadlineAt, "invalid_deadline",
      "The card date must be before the decision deadline and a check must have a date");
    event(p.projectId, p.id, { kind: "work-board", actor, message: `Check moved to ${new Date(at).toISOString()}` });
    return save({ ...p, checkAt: at, revision: p.revision + 1, obligation: p.obligation + 1, updatedAt: now() });
  }
  function waitingForHypothesis(p: Proposal) {
    if (p.state !== "proposed" || entry(p.projectId, p.entryId).translationPending || reviews.approval(p, "hypothesis")) return false;
    const cards = links(p.projectId, p.id);
    return cards.length > 0 && cards.every(card => card.status === "Done" || card.status.endsWith(" · PR merged"));
  }
  function queue(project: string, subject: string, obligation: number, kind: EffectKind, at: number, phase: EffectPhase) {
    const id = effectId(project, subject, obligation, kind, phase);
    const inserted = db.prepare("INSERT OR IGNORE INTO effects VALUES (?,?,?,?,?,?,?,'pending',0)")
      .run(id, project, subject, kind, phase, obligation, at).changes;
    return { id, inserted };
  }
  const pending = (at: number) => db.prepare("SELECT effects.* FROM effects JOIN config USING(project) WHERE status='pending' AND next<=? AND json_extract(config.body,'$.enabled')=1 AND (COALESCE(json_extract(config.body,'$.incidentOnly'),0)=0 OR (effects.phase IN ('check','decision','run') AND ((effects.kind IN ('metric','manual') AND effects.phase='check') OR (effects.kind='wake' AND effects.phase='decision') OR (effects.kind='run' AND effects.phase='run')))) ORDER BY next,id LIMIT 100").all(at) as Effect[];
  const inFlight = () => db.prepare("SELECT * FROM effects WHERE status='sending'").all() as Effect[];
  const effect = (id: string) => db.prepare("SELECT * FROM effects WHERE id=?").get(id) as Effect | undefined;
  const claim = (id: string) => db.prepare("UPDATE effects SET status='sending',tries=tries+1 WHERE id=? AND status='pending'").run(id).changes === 1;
  const settle = (id: string, status: Effect["status"], next = now()) =>
    db.prepare("UPDATE effects SET status=?,next=? WHERE id=? AND status='sending'").run(status, next, id);
  const discard = (id: string) => db.prepare("DELETE FROM effects WHERE id=? AND status='sending'").run(id);
  const ack = db.transaction((i: Input<"proposal.ack">, actor: string) => {
    const p = proposal(i.projectId, i.proposalId);
    const item = effect(i.effectId);
    requireCondition(item?.kind === "ownerAsk" && item.project === p.projectId && item.subject === p.id && item.obligation === p.obligation
      && isOpen(p.state) && (item.phase !== "check" || !measured(p.projectId, p.id)),
      "effect_stale", "Owner request is obsolete or unknown");
    requireCondition(actor === p.managerId, "invalid_actor", "Only the responsible manager can acknowledge this request");
    const old = db.prepare("SELECT seq,at,body FROM timeline WHERE project=? AND proposal=? AND kind=?")
      .get(p.projectId, p.id, `owner-ack:${item.id}`) as (Body & { at: number; seq: number }) | undefined;
    return old ? { ...parse<EventData>(old), at: old.at, seq: old.seq }
      : event(p.projectId, p.id, { kind: `owner-ack:${item.id}`, actor, message: `Agent Hub question ${i.questionId} recorded` });
  });
  const acknowledged = (p: Proposal, id: string) => Boolean(db.prepare("SELECT 1 FROM timeline WHERE project=? AND proposal=? AND kind=?")
    .get(p.projectId, p.id, `owner-ack:${id}`));
  function run(project: string, id: string) {
    const row = db.prepare("SELECT body FROM runs WHERE project=? AND id=?").get(project, id);
    requireCondition(row, "run_missing", "Scheduled run does not exist in this project");
    return parse<Run>(row);
  }
  function ensureActiveRun(project: string, id: string, actor: string) {
    const r = run(project, id);
    requireCondition(r.status !== "completed" && r.status !== "failed", "run_finished", "Scheduled run is finished");
    requireCondition(r.managerId === actor, "invalid_actor", "Only the scheduled manager can submit results");
    return r;
  }
  function saveRun(r: Run) {
    db.prepare(`INSERT INTO runs VALUES (?,?,?,?,?) ON CONFLICT(project,id)
      DO UPDATE SET status=excluded.status,body=excluded.body`).run(r.projectId, r.id, r.occurrence, r.status, json(r));
    return r;
  }
  const stageRun = db.transaction((project: string, occurrence: string, managerId: string, skill: string) => {
    const busy = db.prepare("SELECT 1 FROM runs WHERE project=? AND (occurrence=? OR status IN ('pending','sent','uncertain'))").get(project, occurrence);
    if (busy) return;
    const id = stableId(project, "review", occurrence);
    const at = now();
    saveRun({ id, projectId: project, occurrence, managerId, skill, createdAt: at, status: "pending", finishedAt: null, note: null });
    queue(project, id, 1, "run", at, "run");
  });
  const finishRun = db.transaction((i: Input<"run.finish">, actor: string) => {
    const r = run(i.projectId, i.runId);
    requireCondition(r.managerId === actor || actor === "Local operator", "invalid_actor", "Finish the run from its manager thread or the local CLI");
    if (r.status === i.status) return r;
    requireCondition(r.status !== "completed" && r.status !== "failed", "run_finished", "Scheduled run already has an outcome");
    assertNoSecretsInValue(i.note, "run note");
    return saveRun({ ...r, finishedAt: now(), status: i.status, note: i.note ?? null });
  });
  function listRuns(i: Input<"run.list">) {
    const rows = db.prepare(`SELECT body FROM runs WHERE project=? AND (? IS NULL OR json_extract(body,'$.managerId')=?)
      ORDER BY occurrence DESC LIMIT ? OFFSET ?`)
      .all(i.projectId, i.managerId ?? null, i.managerId ?? null, i.limit + 1, i.offset).map(parse<Run>);
    const eligible = occurrence(now(), config(i.projectId));
    return {
      items: rows.slice(0, i.limit).map(row => ({
        ...row, delayed: ["pending", "sent", "uncertain"].includes(row.status) && row.occurrence < eligible,
      })),
      nextOffset: rows.length > i.limit ? i.offset + i.limit : null,
    };
  }
  function scanSchedule(project: string, at: number, interval: number) {
    const row = db.prepare("SELECT at FROM run_scans WHERE project=?").get(project) as { at: number } | undefined;
    if (row && at - row.at < interval) return false;
    db.prepare("INSERT INTO run_scans VALUES (?,?) ON CONFLICT(project) DO UPDATE SET at=excluded.at").run(project, at);
    return true;
  }
  const reviews = createReviewStore({ db, now, entry, reviewEntry, entryHashesEquivalent, proposal, links, event, metricIdentity });
  return {
    db, now, reviews, notices: createNoticeStore(db), config, configuredProjects, setConfig, observeBoardManager, boardDisplay, setBoardDisplay: setBoardDisplay.immediate, entry, findProposal, proposal, openProposals, linkedProposals, addEntry, insertProposal, incidentManager, requireCreator,
    updateEntry: updateEntry.immediate, entryHistory, reviewableTranslation, reviewTranslations: reviewTranslations.immediate,
    update, reassignFromNotice, changeState, transition, measure, recordMeasurement, comment, measured, metricIdentity, event, events, list, listEntries, digest,
    links, saveLink, adjustCheck, waitingForHypothesis, queue, pending, inFlight, effect, claim, settle, discard, ack, acknowledged,
    run, saveRun, stageRun, finishRun, listRuns, scanSchedule,
  };
}
export type Store = ReturnType<typeof createStore>;
