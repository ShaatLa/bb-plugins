import { askResult } from "./actions";
import { doneStatus, type Board } from "./board";
import { SlackError, type Slack, type Identity } from "./slack";
import type { Card, Delivery, Link, Row, Store } from "./store";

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
  async handle(link: Link, row: Row) {
    const s = this.store;
    const finish = () => s.run("UPDATE inbox SET state='done' WHERE id=?", row.id);
    if (row.state === "new" || row.state === "question") {
      s.db.transaction(() => {
        s.run(
          "INSERT OR IGNORE INTO jobs(id,link,root,project,state,deadline,notify) VALUES(?,?,?,?,'waiting',0,?)",
          row.id,
          row.link,
          row.root,
          link.project,
          +(row.state === "question" || row.text.includes("<@" + this.identity.bot + ">")),
        );
        finish();
      })();
      return;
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
    if (d.job) {
      const job = s.job(d.job);
      if (job?.state !== "posting") return;
      // A session's accepted answer goes out whenever the link stands, so nothing stays in posting.
      if (job.session !== 1) {
        const manager = await this.board.manager(link.project);
        if (!this.valid(link) || s.job(d.job)?.state !== "posting") return;
        if (!manager || manager.id !== job.manager) return s.fail(d.job);
      }
    }
    if (!this.valid(link)) return;
    try {
      await this.api.call("chat.postMessage", {
        ...JSON.parse(d.body),
        channel: link.channel,
        thread_ts: d.root,
        client_msg_id: d.id,
      });
    } catch (e) {
      if (!(e instanceof SlackError && e.code === "duplicate_message")) throw e;
    }
    s.db.transaction(() => {
      s.run("DELETE FROM outbox WHERE id=?", d.id);
      if (d.job) {
        const offer = d.kind.startsWith("offer-");
        if (offer)
          s.run(
            "UPDATE inbox SET state='offer' WHERE id=(SELECT coalesce(source,id) FROM jobs WHERE id=?) AND state='done'",
            d.job,
          );
        s.run(
          "UPDATE jobs SET state=?,posted=? WHERE id=? AND state='posting'",
          offer ? "offered" : "answered",
          Date.now(),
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
  async drain(failed: () => void) {
    const s = this.store;
    for (const link of s.links(this.identity.team)) {
      const blocked = new Set<string>();
      const rows = s.all<Row>(
        "SELECT * FROM inbox WHERE link=? AND state IN ('new','task','question','ignore') ORDER BY ts",
        link.id,
      );
      for (const row of rows) {
        if (!this.valid(link)) break;
        if (blocked.has(row.root)) continue;
        try {
          await this.handle(link, row);
        } catch {
          blocked.add(row.root);
          failed();
        }
      }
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
  }
}
