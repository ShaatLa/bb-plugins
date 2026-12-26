import { intent } from "./routing";
import { ask } from "./actions";
import type { Board } from "./board";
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
    const job = s.one("SELECT 1 FROM jobs WHERE link=? AND root=?", row.link, row.root);
    const action = row.state === "new" ? intent(row.text, !!job && row.root !== row.ts, this.identity.bot) : row.state;
    const finish = () => s.run("UPDATE inbox SET state='done' WHERE id=?", row.id);
    if (action === "ignore") return finish();
    if (action === "clarify") return ask(s, row, "choice");
    if (action === "question") {
      s.db.transaction(() => {
        s.run(
          "INSERT OR IGNORE INTO jobs(id,link,root,project,state,deadline) VALUES(?,?,?,?,'waiting',?)",
          row.id,
          row.link,
          row.root,
          link.project,
          Date.now() + 10 * 60000,
        );
        finish();
      })();
      return;
    }
    const existing = s.card(row.link, row.root);
    if (existing) return finish();
    const requires = await this.board.requiresResult(link.project);
    if (!this.valid(link)) return;
    if (requires && !row.result) {
      if (s.one("SELECT 1 FROM inbox WHERE link=? AND root=? AND state='result'", row.link, row.root)) return finish();
      return ask(s, row, "result");
    }
    const url = await this.api.permalink(link, row.root);
    if (!this.valid(link)) return;
    const task = await this.board.create(link, row, s.context(row), url);
    if (!this.valid(link)) return;
    s.db.transaction(() => {
      if (!task) s.post(row, "refused" + row.id, "Не удалось создать задачу. Проверьте текст заявки.");
      else {
        s.run("INSERT OR IGNORE INTO cards(id,key,link,root) VALUES(?,?,?,?)", task.id, task.key, link.id, row.root);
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
      const manager = await this.board.manager(link.project).catch(() => null);
      if (!manager || manager.id !== job.manager) return s.fail(d.job);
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
      if (d.job) s.run("UPDATE jobs SET state='answered' WHERE id=? AND state='posting'", d.job);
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
      // Work Board omits the default role, while explicit null disables it.
      const { doneStatus: done = "done" } = project.workflowPolicy ?? {};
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
