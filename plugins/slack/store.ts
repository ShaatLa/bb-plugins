import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { credential, humanMessage, type Intent } from "./routing";

export type Link = { id: string; team: string; channel: string; project: string; since: number; covered: number };
export type Row = {
  id: string;
  link: string;
  root: string;
  ts: string;
  user: string;
  text: string;
  state: Intent | "new" | "choice" | "result" | "done";
  result: string | null;
};
export type Job = {
  id: string;
  link: string;
  project: string;
  root: string;
  manager: string | null;
  state: "waiting" | "queued" | "sent" | "read" | "posting" | "answered" | "failed";
  deadline: number;
  entry: string | null;
  start: number | null;
  end: number | null;
  mixed: number;
};
export type Card = { id: string; key: string; root: string; link: string; done: number };
export type Delivery = { id: string; link: string; root: string; kind: string; body: string; job: string | null };
type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export class Store {
  readonly db: Database;
  constructor(bb: BbPluginApi) {
    this.db = bb.storage.database();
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
    ]);
  }
  run(sql: string, ...args: unknown[]) {
    return this.db.prepare(sql).run(...args).changes;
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
        this.run("UPDATE jobs SET state='failed' WHERE link=? AND state NOT IN ('answered','failed')", old.id);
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
  context(row: Row) {
    const rows = this.all<Row>(
      "SELECT * FROM inbox WHERE link=? AND root=? AND ts<=? ORDER BY ts DESC LIMIT 8",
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
  fail(id: string) {
    this.db.transaction(() => {
      const job = this.job(id);
      if (!job || !this.run("UPDATE jobs SET state='failed' WHERE id=? AND state NOT IN ('failed','answered')", id)) return;
      this.run("DELETE FROM outbox WHERE job=?", id);
      this.post(job, "failed-" + id, "Сейчас менеджер проекта не может ответить. Задача не создана.");
    })();
  }
}
