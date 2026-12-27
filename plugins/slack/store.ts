import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { credential, humanMessage } from "./routing";

export type Link = { id: string; team: string; channel: string; project: string; since: number; covered: number };
export type Row = {
  id: string;
  link: string;
  root: string;
  ts: string;
  user: string;
  text: string;
  state: "new" | "choice" | "offer" | "question" | "task" | "ignore" | "result" | "done";
  result: string | null;
  reply: string | null;
};
export type Job = {
  id: string;
  link: string;
  project: string;
  root: string;
  manager: string | null;
  state:
    | "waiting"
    | "queued"
    | "sent"
    | "read"
    | "posting"
    | "answered"
    | "offered"
    | "skipped"
    | "failed"
    | "cancelled"
    | "rerouted";
  source: string | null;
  leader: string | null;
  notify: number;
  started: number;
  deadline: number;
  entry: string | null;
  missingSince: number | null;
  start: number | null;
  end: number | null;
  mixed: number;
  session: number | null;
  posted: number | null;
};
export type Card = { id: string; key: string; root: string; link: string; done: number; source: string | null };
export type Delivery = { id: string; link: string; root: string; kind: string; body: string; job: string | null };
type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export class Store {
  readonly db: Database;
  private stale = false;
  private disposed = false;
  constructor(private readonly bb: BbPluginApi) {
    this.db = bb.storage.database();
    bb.onDispose(() => {
      this.disposed = true;
    });
    bb.storage.migrate(this.db, [
      `
      CREATE TABLE links(id TEXT PRIMARY KEY,team TEXT,channel TEXT,project TEXT,since REAL,covered REAL, UNIQUE(team,channel));
      CREATE TABLE inbox(id TEXT PRIMARY KEY,link TEXT,root TEXT,ts TEXT,user TEXT,text TEXT,state TEXT,result TEXT,
        UNIQUE(link,ts));
      CREATE INDEX discussions ON inbox(link,root,ts);
      CREATE TABLE cards(id TEXT PRIMARY KEY,key TEXT,link TEXT,root TEXT,done INTEGER DEFAULT 0,UNIQUE(link,root));
      CREATE TABLE jobs(id TEXT PRIMARY KEY,link TEXT,project TEXT,root TEXT,manager TEXT,state TEXT,deadline INTEGER,
        entry TEXT,start INTEGER,end INTEGER,mixed INTEGER DEFAULT 0);
      CREATE INDEX questions ON jobs(manager,state);
      CREATE TABLE outbox(id TEXT PRIMARY KEY,link TEXT,root TEXT,kind TEXT,body TEXT,job TEXT,
        UNIQUE(link,root,kind));
    `,
      `
      ALTER TABLE jobs ADD COLUMN source TEXT;
      ALTER TABLE jobs ADD COLUMN leader TEXT;
      ALTER TABLE jobs ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE jobs ADD COLUMN started INTEGER NOT NULL DEFAULT 0;
      UPDATE jobs SET started=1 WHERE state IN ('sent','read','posting','answered') OR start IS NOT NULL;
      CREATE INDEX batch ON jobs(leader);
      CREATE INDEX pending ON jobs(state,link);
    `,
      "ALTER TABLE jobs ADD COLUMN missingSince INTEGER",
      `
      ALTER TABLE jobs ADD COLUMN session INTEGER;
      ALTER TABLE jobs ADD COLUMN posted INTEGER;
      CREATE TABLE answerers(project TEXT PRIMARY KEY,mode TEXT NOT NULL DEFAULT 'manager',role TEXT NOT NULL DEFAULT '',
        tier TEXT NOT NULL DEFAULT '',thread TEXT,job TEXT,used INTEGER NOT NULL DEFAULT 0,
        problem TEXT NOT NULL DEFAULT '',attemptProject TEXT,attemptJob TEXT,attemptAt INTEGER);
    `,
      "ALTER TABLE inbox ADD COLUMN reply TEXT",
      "ALTER TABLE cards ADD COLUMN source TEXT",
    ]);
  }
  run(sql: string, ...args: unknown[]) {
    const changes = this.db.prepare(sql).run(...args).changes;
    if (changes && !this.stale && /\b(jobs|inbox|cards)\b/.test(sql)) {
      // Every outcome change is a write here. Transactions are synchronous, so this runs after the commit.
      this.stale = true;
      queueMicrotask(() => {
        this.stale = false;
        if (!this.disposed) this.bb.rpc.experimental_invalidate(["messages"]);
      });
    }
    return changes;
  }
  one<T>(sql: string, ...args: unknown[]) {
    return this.db.prepare<unknown[], T>(sql).get(...args);
  }
  all<T>(sql: string, ...args: unknown[]) {
    return this.db.prepare<unknown[], T>(sql).all(...args);
  }
  links(team: string) {
    return this.all<Link>("SELECT * FROM links WHERE team=? ORDER BY rowid", team);
  }
  current(id: string) {
    return this.one<Link>("SELECT * FROM links WHERE id=?", id);
  }
  find(team: string, channel: string) {
    return this.one<Link>("SELECT * FROM links WHERE team=? AND channel=?", team, channel);
  }

  bind(team: string, channel: string, project: string | null, now = Date.now() / 1000) {
    this.db.transaction(() => {
      const old = this.find(team, channel);
      if (old?.project === project) return;
      if (old) {
        this.run("DELETE FROM links WHERE id=?", old.id);
        for (const table of ["inbox", "cards", "outbox"]) this.run("DELETE FROM " + table + " WHERE link=?", old.id);
        this.run(
          "UPDATE jobs SET state='failed' WHERE link=? AND state IN ('waiting','queued','sent','read','posting')",
          old.id,
        );
      }
      if (project) this.run("INSERT INTO links VALUES (?,?,?,?,?,?)", randomUUID(), team, channel, project, now, now);
    })();
  }
  ingest(link: Link, raw: unknown, self: string) {
    const m = humanMessage(raw, self);
    if (!m || Number(m.ts) <= link.since || !this.current(link.id) || credential(m.text)) return;
    this.run(
      "INSERT OR IGNORE INTO inbox(id,link,root,ts,user,text,state) VALUES (?,?,?,?,?,?,'new')",
      randomUUID(),
      link.id,
      m.root,
      m.ts,
      m.user,
      m.text,
    );
  }
  row(id: string) {
    return this.one<Row>("SELECT * FROM inbox WHERE id=?", id);
  }
  context(row: Row, precedingOnly = false) {
    const rows = this.all<Row>(
      `SELECT * FROM inbox WHERE link=? AND root=? AND ts${precedingOnly ? "<" : "<="}? ORDER BY ts DESC LIMIT 8`,
      row.link,
      row.root,
      row.ts,
    );
    return rows
      .reverse()
      .map((r) => r.user + ": " + r.text)
      .join("\n")
      .slice(-8000);
  }
  card(link: string, root: string) {
    return this.one<Card>("SELECT * FROM cards WHERE link=? AND root=?", link, root);
  }
  job(id: string) {
    return this.one<Job>("SELECT * FROM jobs WHERE id=?", id);
  }
  post(item: { link: string; root: string }, kind: string, text: string, blocks?: unknown[], job?: string) {
    if (!this.current(item.link)) return;
    const safeText = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const body = JSON.stringify({
      text: safeText,
      blocks,
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    });
    this.run(
      "INSERT OR IGNORE INTO outbox VALUES (?,?,?,?,?,?)",
      randomUUID(),
      item.link,
      item.root,
      kind,
      body,
      job ?? null,
    );
  }
  // Keep the old id for cost attribution. A stale tool call cannot claim the new attempt.
  // 'session' 0 keeps a job with the manager; null lets the project's current answerer take it.
  reroute(job: Job, session: number | null = job.session === 0 ? 0 : null) {
    this.db.transaction(() => {
      if (!this.run("UPDATE jobs SET state='rerouted' WHERE id=? AND state IN ('queued','sent','read')", job.id))
        return;
      this.run(
        "INSERT INTO jobs(id,source,link,root,project,notify,state,deadline,session) VALUES(?,?,?,?,?,?,'waiting',0,?)",
        randomUUID(),
        job.source ?? job.id,
        job.link,
        job.root,
        job.project,
        job.notify,
        session,
      );
    })();
  }
  fail(id: string, cancelled = false) {
    this.db.transaction(() => {
      const job = this.job(id);
      if (!job) return;
      const state = cancelled ? "cancelled" : "failed";
      const notify = job.notify || job.state === "posting";
      if (
        !this.run(
          "UPDATE jobs SET state=?, notify=? WHERE id=? AND state IN ('waiting','queued','sent','read','posting')",
          state,
          +notify,
          id,
        )
      )
        return;
      this.run("DELETE FROM outbox WHERE job=?", id);
      this.bb.log.warn("Slack message " + id + " " + state + " during " + job.state);
      if (!notify) return;
      // Another item in this batch may already have sent the thread's notice.
      const batch = job.leader ?? id;
      if (
        this.one(
          `SELECT 1 FROM jobs WHERE (id=? OR leader=?) AND root=? AND id<>?
           AND state IN ('failed','cancelled') AND notify=1`,
          batch,
          batch,
          job.root,
          id,
        )
      )
        return;
      this.post(
        job,
        "failed-" + batch,
        cancelled
          ? "Не успел ответить до отмены запроса. Если вопрос ещё актуален, задай его снова."
          : "Сейчас не могу ответить. Попробуй ещё раз чуть позже.",
      );
    })();
  }
}
