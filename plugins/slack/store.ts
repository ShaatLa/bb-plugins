import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { botMessage, credential, humanMessage } from "./routing";
import type { Identity } from "./slack";

export type Use = { purpose: "discussion" | "alerts"; delay: 0 | 5 };
export type Link = Use & { id: string; team: string; channel: string; project: string; since: number; covered: number };
export type Row = {
  id: string;
  link: string;
  root: string;
  ts: string;
  user: string;
  text: string;
  state: "new" | "choice" | "offer" | "question" | "task" | "ignore" | "result" | "done" | "alert" | "deleted";
  alert: number;
  result: string | null;
  reply: string | null;
  talk: string | null;
  files: string;
  proposal: string | null;
  selected: string | null;
  promised: number;
};
export const clarification = "Уточняю информацию, это займёт некоторое время.";
/** What a separate session and the project manager said about one message. None of it is posted. */
export type Talk = { asks: { question: string; answer?: string }[]; reason?: string };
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
    | "unconfirmed"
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
  closed: number | null;
};
export type Card = {
  id: string;
  key: string;
  root: string;
  link: string;
  done: number;
  source: string | null;
  /** The last task state its thread knows; "" is none since creation. Null: linked before 0.7.0, not yet read. */
  state: "" | "working" | "done" | "canceled" | null;
  sourced: number;
};
export type Delivery = {
  id: string;
  link: string;
  root: string;
  kind: string;
  body: string;
  job: string | null;
  tried: number;
};
// A continuation line is indented, so that no text can start a line of its own in a thread.
const indent = (text: string) => text.replace(/\r\n|[\n\r\u2028\u2029]/g, "\n  ");
type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export class Store {
  readonly db: Database;
  // Handled reaction targets by card. Unknown after restart, empty for a newly created task.
  readonly reactions = new Map<string, string>();
  readonly waitingReactions = new Map<string, boolean>();
  readonly waitingWrites = new Map<string, Promise<void>>();
  onDiscussion?: (link: Link, id: string) => void;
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
      `
      ALTER TABLE links ADD COLUMN purpose TEXT NOT NULL DEFAULT 'discussion';
      ALTER TABLE links ADD COLUMN delay INTEGER NOT NULL DEFAULT 5;
      ALTER TABLE inbox ADD COLUMN alert INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE outbox ADD COLUMN tried INTEGER NOT NULL DEFAULT 0;
    `,
      "ALTER TABLE inbox ADD COLUMN talk TEXT",
      "ALTER TABLE cards ADD COLUMN state TEXT",
      "ALTER TABLE inbox ADD COLUMN files TEXT NOT NULL DEFAULT '[]'",
      `ALTER TABLE inbox ADD COLUMN proposal TEXT;
       ALTER TABLE inbox ADD COLUMN selected TEXT;
       CREATE TABLE task_notices(task TEXT PRIMARY KEY, project TEXT NOT NULL, key TEXT NOT NULL);`,
      `ALTER TABLE inbox ADD COLUMN handed INTEGER NOT NULL DEFAULT 0;
       ALTER TABLE inbox ADD COLUMN promised INTEGER NOT NULL DEFAULT 0;`,
      "ALTER TABLE cards ADD COLUMN sourced INTEGER NOT NULL DEFAULT 0",
      `ALTER TABLE cards ADD COLUMN created_ts TEXT;
       ALTER TABLE cards ADD COLUMN created_body TEXT;
       ALTER TABLE cards ADD COLUMN queue_position INTEGER;`,
      `ALTER TABLE answerers ADD COLUMN cardRole TEXT NOT NULL DEFAULT '';
       ALTER TABLE answerers ADD COLUMN cardTier TEXT NOT NULL DEFAULT '';
       ALTER TABLE answerers ADD COLUMN cardEffort TEXT NOT NULL DEFAULT '';
       ALTER TABLE task_notices ADD COLUMN text TEXT;
       CREATE TABLE fills(task TEXT PRIMARY KEY,project TEXT NOT NULL,key TEXT NOT NULL,linked TEXT,thread TEXT,attempted INTEGER,attached INTEGER NOT NULL DEFAULT 0,idleSince INTEGER);`,
      `ALTER TABLE jobs ADD COLUMN closed INTEGER;
       CREATE TRIGGER jobs_closed AFTER UPDATE OF state ON jobs
       WHEN NEW.state IN ('answered','offered','skipped','failed','cancelled','unconfirmed','rerouted')
         AND OLD.state NOT IN ('answered','offered','skipped','failed','cancelled','unconfirmed','rerouted')
       BEGIN UPDATE jobs SET closed=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=NEW.id; END;`,
    ]);
    // A posting job without a delivery was being published by a tool call that a reload cut off.
    this.db
      .prepare("UPDATE jobs SET state='unconfirmed' WHERE state='posting' AND id NOT IN (SELECT job FROM outbox WHERE job IS NOT NULL)")
      .run();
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

  bind(team: string, channel: string, project: string | null, now = Date.now() / 1000, use: Partial<Use> = {}) {
    this.db.transaction(() => {
      const old = this.find(team, channel);
      // An omitted setting keeps the stored one, also when the channel moves to another project.
      const purpose = use.purpose ?? old?.purpose ?? "discussion",
        delay = use.delay ?? old?.delay ?? 5;
      if (old && old.project === project) {
        if (purpose !== old.purpose) {
          if (old.purpose === "alerts") this.dropAlerts(old.id);
          this.run("UPDATE links SET since=? WHERE id=?", now, old.id);
        }
        this.run("UPDATE links SET purpose=?,delay=? WHERE id=?", purpose, delay, old.id);
        return;
      }
      if (old) {
        for (const card of this.all<Card>("SELECT id FROM cards WHERE link=?", old.id)) this.reactions.delete(card.id);
        this.run("DELETE FROM links WHERE id=?", old.id);
        for (const table of ["inbox", "cards", "outbox"]) this.run("DELETE FROM " + table + " WHERE link=?", old.id);
        this.run(
          "UPDATE jobs SET state='failed' WHERE link=? AND state IN ('waiting','queued','sent','read','posting')",
          old.id,
        );
      }
      if (project)
        this.run(
          "INSERT INTO links(id,team,channel,project,since,covered,purpose,delay) VALUES (?,?,?,?,?,?,?,?)",
          randomUUID(),
          team,
          channel,
          project,
          now,
          now,
          purpose,
          delay,
        );
    })();
  }
  /** A channel that stops being Alerts reads, sends and posts nothing more of them, without a notice. */
  private dropAlerts(link: string) {
    const alerts = `link=? AND state IN ('waiting','queued','sent','read','posting')
      AND coalesce(source,id) IN (SELECT id FROM inbox WHERE alert=1)`;
    this.run("UPDATE inbox SET state='done' WHERE link=? AND state='alert'", link);
    this.run(`DELETE FROM outbox WHERE job IN (SELECT id FROM jobs WHERE ${alerts})`, link);
    this.run(`UPDATE jobs SET state='cancelled' WHERE ${alerts}`, link);
  }
  ingest(link: Link, raw: unknown, self: Identity) {
    // The purpose may have changed since the caller read the link.
    const current = this.current(link.id);
    if (!current) return;
    const alerts = current.purpose === "alerts";
    const bot = alerts ? botMessage(raw, self) : undefined;
    const m = bot ?? humanMessage(raw, self.bot);
    // An alert is redacted instead of dropped: a lost one would be invisible.
    const alert = !!bot;
    if (!m || Number(m.ts) <= current.since || (!alert && credential(m.text))) return;
    // In an Alerts channel people are read only where they reply under an alert.
    if (alerts && !alert && !this.one("SELECT 1 FROM inbox WHERE link=? AND ts=? AND alert=1", current.id, m.root)) return;
    const id = randomUUID();
    const inserted = this.run(
      "INSERT OR IGNORE INTO inbox(id,link,root,ts,user,text,state,alert,files,handed) VALUES (?,?,?,?,?,?,?,?,?,?)",
      id,
      current.id,
      m.root,
      m.ts,
      m.user,
      m.text,
      alert ? "alert" : "new",
      +alert,
      JSON.stringify(m.files),
      +!alert,
    );
    if (inserted && !alert) this.onDiscussion?.(current, id);
  }
  /** Whether the job handles an alert. */
  alert(job: { id: string; source: string | null }) {
    return !!this.one<{ alert: number }>("SELECT alert FROM inbox WHERE id=?", job.source ?? job.id)?.alert;
  }
  row(id: string) {
    return this.one<Row>("SELECT * FROM inbox WHERE id=?", id);
  }
  contextRows(row: Row, precedingOnly = false) {
    const rows = this.all<Row>(
      `SELECT * FROM inbox WHERE link=? AND root=? AND ts${precedingOnly ? "<" : "<="}? ORDER BY ts DESC LIMIT 8`,
      row.link, row.root, row.ts,
    ).reverse();
    const lines = rows.map((r) => r.user + ": " + r.text);
    const text = lines.join("\n");
    const cutoff = Math.max(0, text.length - 8000);
    let position = 0;
    const represented = rows.filter((_, index) => {
      const end = position + lines[index].length;
      const included = end > cutoff;
      position = end + 1;
      return included;
    });
    return { text: text.slice(-8000), rows: represented };
  }
  context(row: Row, precedingOnly = false) {
    return this.contextRows(row, precedingOnly).text;
  }
  /**
   * A discussion as an answerer reads it for one message: what people wrote, the alert it is under, marked as a
   * bot's, and the bot's delivered answers.
   * Without `split`, `discussion` is what people wrote before the message with every answer to that. With it,
   * `discussion` is what appeared in the thread before the message and `later` what appeared after it.
   */
  discussion(row: Row, split: boolean) {
    // `at` is when a line appeared in Slack, `asked` the time of the message it is or answers. Both in ms.
    const lines = this.all<{ author: string; text: string; at: number; asked: number }>(
      `SELECT CASE WHEN alert THEN 'bot ' || user ELSE user END AS author,text,ts*1000 AS at,ts*1000 AS asked
       FROM inbox WHERE link=? AND root=?
       UNION ALL
       SELECT 'bot (this integration)',i.reply,j.posted,i.ts*1000 FROM jobs j
       JOIN inbox i ON i.id=coalesce(j.source,j.id)
       WHERE j.link=? AND j.root=? AND j.state='answered' AND i.reply IS NOT NULL
       ORDER BY at`,
      row.link,
      row.root,
      row.link,
      row.root,
    );
    const at = Number(row.ts) * 1000;
    const shown = (include: (line: (typeof lines)[number]) => boolean) => {
      const text = lines
        .filter(include)
        .slice(-8)
        .map((line) => line.author + ": " + indent(line.text))
        .join("\n");
      // A cut must not leave the rest of a line looking like the start of one.
      return text.length > 8000 ? "…" + text.slice(-7999) : text;
    };
    return {
      discussion: shown((line) => (split ? line.at : line.asked) < at),
      later: split ? shown((line) => line.at > at) : "",
    };
  }
  talk(id: string): Talk {
    const talk = this.row(id)?.talk;
    return talk ? (JSON.parse(talk) as Talk) : { asks: [] };
  }
  setTalk(id: string, talk: Talk) {
    this.run("UPDATE inbox SET talk=? WHERE id=?", JSON.stringify(talk), id);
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
      "INSERT OR IGNORE INTO outbox(id,link,root,kind,body,job) VALUES (?,?,?,?,?,?)",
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
  /** Give the message to the project manager. The dialogue and the job that carries it change together. */
  handover(job: Job, talk?: Talk) {
    this.db.transaction(() => {
      if (talk) this.setTalk(job.source ?? job.id, talk);
      this.reroute(job, 0);
    })();
  }
  fail(id: string, cancelled = false) {
    this.db.transaction(() => {
      const job = this.job(id);
      if (!job) return;
      const state = cancelled ? "cancelled" : "failed";
      // An alert's failure is never announced in its thread.
      const notify = !this.alert(job);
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
