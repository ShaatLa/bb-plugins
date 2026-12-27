import { askResult } from "./actions";
import { doneStatus, type Board } from "./board";
import { z } from "zod";
import { SlackError, type Slack, type Identity } from "./slack";
import { botMessage } from "./routing";
import type { Card, Delivery, Link, Row, Store } from "./store";

const alertDelay = 5 * 60_000;
// Delayed reads per link and pass, so that due work still reaches dispatch.
const readLimit = 8;
const history = z.object({ messages: z.array(z.unknown()) });

export class Intake {
  constructor(
    readonly store: Store,
    readonly board: Board,
    readonly api: Slack,
    readonly identity: Identity,
  ) {}
  valid(link: Link) {
    return !this.api.signal.aborted && link.team === this.identity.team && !!this.store.current(link.id);
  }
  private job(link: Link, row: Row, notify: boolean) {
    const s = this.store;
    s.db.transaction(() => {
      s.run(
        "INSERT OR IGNORE INTO jobs(id,link,root,project,state,deadline,notify) VALUES(?,?,?,?,'waiting',0,?)",
        row.id,
        row.link,
        row.root,
        link.project,
        +notify,
      );
      s.run("UPDATE inbox SET state='done' WHERE id=?", row.id);
    })();
  }
  /** Read the delayed alert as it is now. A deleted one gets no job. */
  private async readAlert(link: Link, row: Row) {
    const s = this.store;
    const found = history.parse(
      await this.api.call("conversations.history", {
        channel: link.channel,
        latest: row.ts,
        oldest: row.ts,
        inclusive: true,
        limit: 1,
      }),
    );
    // The channel may have changed during the call.
    if (!this.valid(link) || s.current(link.id)!.purpose !== "alerts" || s.row(row.id)?.state !== "alert") return;
    const now = found.messages.map((raw) => botMessage(raw, this.identity)).find((m) => m?.ts === row.ts);
    if (!now) return void s.run("UPDATE inbox SET state='deleted' WHERE id=?", row.id);
    s.db.transaction(() => {
      s.run("UPDATE inbox SET text=? WHERE id=?", now.text, row.id);
      this.job(link, row, false);
    })();
  }
  async handle(link: Link, row: Row) {
    const s = this.store;
    const finish = () => s.run("UPDATE inbox SET state='done' WHERE id=?", row.id);
    if (row.state === "new" || row.state === "question")
      return this.job(link, row, row.state === "question" || row.text.includes("<@" + this.identity.bot + ">"));
    if (row.state === "alert") {
      // The channel may have stopped being Alerts since the rows were listed.
      if (s.row(row.id)?.state !== "alert") return;
      return s.current(link.id)?.delay ? this.readAlert(link, row) : this.job(link, row, false);
    }
    if (row.state !== "task") return finish();
    const existing = s.card(row.link, row.root);
    if (existing) return finish();
    const requires = await this.board.requiresResult(link.project);
    if (!this.valid(link)) return;
    if (requires && !row.result) {
      if (s.one("SELECT 1 FROM inbox WHERE link=? AND root=? AND state='result'", row.link, row.root)) return finish();
      return askResult(s, row);
    }
    const url = await this.api.permalink(link, row.root);
    if (!this.valid(link)) return;
    const task = await this.board.create(link, row, s.context(row), url);
    if (!this.valid(link)) return;
    s.db.transaction(() => {
      if (!task) s.post(row, "refused" + row.id, "Не удалось создать задачу. Проверьте текст заявки.");
      else {
        s.run(
          "INSERT OR IGNORE INTO cards(id,key,link,root,source) VALUES(?,?,?,?,?)",
          task.id,
          task.key,
          link.id,
          row.root,
          row.id,
        );
        s.post(row, "created", "Задача " + task.key + " создана. Она ждёт разбора.");
      }
      finish();
    })();
  }
  async deliver(link: Link, d: Delivery) {
    const s = this.store;
    let alert = false;
    if (d.job) {
      const job = s.job(d.job);
      if (job?.state !== "posting") return;
      alert = s.alert(job);
      // Slack promises no deduplication: a post of an alert that was tried is never sent again.
      if (d.tried) return this.settle(d, "unconfirmed");
      // A session's accepted answer goes out whenever the link stands, so nothing stays in posting.
      if (job.session !== 1) {
        const manager = await this.board.manager(link.project);
        if (!this.valid(link) || s.job(d.job)?.state !== "posting") return;
        if (!manager || manager.id !== job.manager) return s.fail(d.job);
      }
    }
    if (!this.valid(link)) return;
    if (alert) s.run("UPDATE outbox SET tried=1 WHERE id=?", d.id);
    try {
      await this.api.call("chat.postMessage", {
        ...JSON.parse(d.body),
        channel: link.channel,
        thread_ts: d.root,
        client_msg_id: d.id,
      });
    } catch (e) {
      if (!(e instanceof SlackError && e.code === "duplicate_message")) {
        if (alert) this.settle(d, "unconfirmed");
        throw e;
      }
    }
    this.settle(d, "posted");
  }
  /** Remove the delivery and close its job. */
  private settle(d: Delivery, result: "posted" | "unconfirmed") {
    const s = this.store;
    s.db.transaction(() => {
      s.run("DELETE FROM outbox WHERE id=?", d.id);
      if (d.job) {
        const offer = d.kind.startsWith("offer-");
        // Buttons of an unconfirmed offer may have arrived, so they must work.
        if (offer)
          s.run(
            "UPDATE inbox SET state='offer' WHERE id=(SELECT coalesce(source,id) FROM jobs WHERE id=?) AND state='done'",
            d.job,
          );
        const posted = result === "posted";
        s.run(
          "UPDATE jobs SET state=?,posted=? WHERE id=? AND state='posting'",
          posted ? (offer ? "offered" : "answered") : "unconfirmed",
          posted ? Date.now() : null,
          d.job,
        );
      }
    })();
  }
  async complete() {
    const s = this.store;
    const links = s.links(this.identity.team);
    if (!links.length) return;
    const projects = await this.board.projects();
    for (const link of links) {
      const project = projects.find((p) => p.id === link.project);
      if (!project) continue;
      const done = doneStatus(project);
      if (!done || (project.statuses?.length && !project.statuses.some((s) => s.id === done))) continue;
      for (const card of s.all<Card>("SELECT * FROM cards WHERE link=? AND done=0", link.id)) {
        const task = await this.board.get(card.id);
        if (!this.valid(link)) break;
        if (!task || task.projectId !== link.project || task.status !== done) continue;
        s.db.transaction(() => {
          s.post(card, "completed", "Задача " + task.key + " выполнена.");
          s.run("UPDATE cards SET done=1 WHERE id=?", card.id);
        })();
      }
    }
  }
  /** True when delayed alerts are still due and another pass can read them. */
  async drain(failed: () => void) {
    const s = this.store;
    let more = false;
    for (const link of s.links(this.identity.team)) {
      const blocked = new Set<string>();
      const rows = s.all<Row>(
        "SELECT * FROM inbox WHERE link=? AND state IN ('new','task','question','ignore','alert') ORDER BY ts",
        link.id,
      );
      let reads = 0,
        due = false,
        unread = false;
      for (const row of rows) {
        if (!this.valid(link)) break;
        if (blocked.has(row.root)) continue;
        if (row.state === "alert" && s.current(link.id)?.delay) {
          if (Date.now() < Number(row.ts) * 1000 + alertDelay) continue;
          if (reads === readLimit) {
            due = true;
            continue;
          }
          reads++;
        }
        try {
          await this.handle(link, row);
        } catch {
          // A failed read waits for the next minute instead of asking for another pass.
          if (row.state === "alert") unread = true;
          blocked.add(row.root);
          failed();
        }
      }
      more ||= due && !unread;
      blocked.clear();
      for (const d of s.all<Delivery>("SELECT * FROM outbox WHERE link=? ORDER BY rowid", link.id)) {
        if (blocked.has(d.root)) continue;
        try {
          await this.deliver(link, d);
        } catch {
          blocked.add(d.root);
          failed();
        }
      }
    }
    return more;
  }
}
