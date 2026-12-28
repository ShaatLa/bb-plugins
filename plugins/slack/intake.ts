import { createHash, randomUUID } from "node:crypto";
import { download, extracted, storedFiles } from "./files";
import { askResult } from "./actions";
import { title } from "./messages";
import { pastStart, taskState, type Board } from "./board";
import { z } from "zod";
import { SlackError, type Slack, type Identity } from "./slack";
import { botMessage } from "./routing";
import type { Card, Delivery, Link, Row, Store } from "./store";

const alertDelay = 5 * 60_000;
// Delayed reads per link and pass, so that due work still reaches dispatch.
const readLimit = 8;
const history = z.object({ messages: z.array(z.unknown()) });
const marks = { working: "workingonit", done: "white_check_mark", canceled: "" };
const notices = { working: "взята в работу", done: "выполнена", canceled: "отменена" };
// Why a file was not attached. The task's thread reads Russian; a tool result keeps the English reason.
const russianReasons: [RegExp, string][] = [
  [/^File count limit/, "больше 5 файлов в сообщении"],
  [/^File deleted$/, "файл удалён"],
  [/^File exceeds/, "файл больше 10 МиБ"],
  [/^File unavailable/, "файл недоступен или лежит вне Slack"],
  [/^Missing files:read/, "нет права files:read или нет доступа к файлу"],
  [/^Download failed \((\d+)\)$/, "не удалось скачать файл ($1)"],
  [/^Download failed$/, "не удалось скачать файл"],
  [/^Unable to read text safely$/, "не получается безопасно прочитать текст"],
  [/^Work Board rejected file \((\d+)\)$/, "Work Board не принял файл ($1)"],
];
const inRussian = (reason: string) => {
  const found = russianReasons.find(([pattern]) => pattern.test(reason));
  return found ? reason.replace(found[0], found[1]) : reason;
};
type Change = { link: Link; card: Card; mark: string };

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
      s.run("UPDATE inbox SET text=?,files=? WHERE id=?", now.text, JSON.stringify(now.files), row.id);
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
    if (requires && !row.result && !row.selected) {
      if (s.one("SELECT 1 FROM inbox WHERE link=? AND root=? AND state='result'", row.link, row.root)) return finish();
      return askResult(s, row);
    }
    const url = await this.api.permalink(link, row.root);
    const heading = row.proposal ? JSON.parse(row.proposal).title : await title(this.api, this.identity.bot, row);
    if (!this.valid(link)) return;
    const context = s.contextRows(row);
    const task = await this.board.create(link, row, heading, context.text, url, requires);
    if (!this.valid(link)) return;
    const failures: string[] = [];
    if (task) {
      for (const source of context.rows) for (const [index, file] of storedFiles(source.files).entries()) {
        const digest = createHash("sha256").update(file.id || `${source.id}/${index}`).digest("hex").slice(0, 16);
        const prefix = `slack-${digest}-`;
        const existingFiles = await this.board.attachments(task.id);
        if (!this.valid(link)) return;
        if (existingFiles.some((a) => a.fileName.startsWith(prefix))) continue;
        const result = await download(this.api, file, index);
        if (!this.valid(link)) return;
        if (result.transient) throw new Error("Slack file download deferred");
        if (!result.bytes) { failures.push(`${file.name}: ${inRussian(result.reason!)}`); continue; }
        let bytes = result.bytes, mime = file.mime, name = file.name;
        try {
          const content = await extracted(bytes, mime);
          if (content?.filtered) {
            bytes = Buffer.from(content.text, "utf8"); mime = "text/plain"; name += ".redacted.txt";
          }
        } catch {
          // Unreadable PDFs remain original; unreadable text cannot safely pass the credential filter.
          if (mime !== "application/pdf") { failures.push(`${file.name}: ${inRussian("Unable to read text safely")}`); continue; }
        }
        const safe = name.normalize("NFC").replace(/[\\/\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, "_").slice(0, 90);
        if (!this.valid(link)) return;
        if (!/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(mime)) mime = "application/octet-stream";
        const rejected = await this.board.upload(task.id, prefix + safe, mime, bytes, () => this.valid(link));
        if (!this.valid(link)) return;
        if (rejected) failures.push(`${file.name}: ${inRussian(rejected)}`);
      }
    }
    s.db.transaction(() => {
      if (!task) s.post(row, "refused" + row.id, "Не удалось создать задачу. Проверьте текст заявки.");
      else {
        const inserted = s.run(
          "INSERT OR IGNORE INTO cards(id,key,link,root,source,state) VALUES(?,?,?,?,?,'')",
          task.id,
          task.key,
          link.id,
          row.root,
          row.id,
        );
        if (inserted) {
          s.reactions.set(task.id, "");
          s.run("INSERT OR IGNORE INTO task_notices(task,project,key) VALUES(?,?,?)", task.id, link.project, task.key);
        }
        s.post(row, "created", "Задача " + task.key + " создана. Она ждёт разбора." + (failures.length ? " Не удалось приложить: " + failures.join("; ") : ""));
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
    const changes: Change[] = [];
    const links = s.links(this.identity.team);
    if (!links.length) return changes;
    const projects = await this.board.projects();
    for (const link of links) {
      const project = projects.find((p) => p.id === link.project);
      if (!project) continue;
      const linked = () => s.all<Card>("SELECT * FROM cards WHERE link=?", link.id);
      const tasks = await this.board.rows(linked().map((c) => c.id));
      if (!this.valid(link)) continue;
      // Read again: another pass may have told a thread something during the call.
      for (const card of linked()) {
        const task = tasks.get(card.id);
        if (!task || task.projectId !== link.project) continue;
        const state = taskState(project, task.status);
        const mark = state ? marks[state] : "";
        if (s.reactions.get(card.id) !== mark) changes.push({ link, card, mark });
        let known = card.state;
        if (known === null) {
          // A card linked before 0.7.0: what happened to it is past. Only a completion not yet told is still due.
          // A told completion stays the last thing its thread heard. Without one, a status that follows work means taken.
          const past = card.done ? "done" : pastStart(project, task.status) ? "working" : "";
          known = state === "done" ? past : (state ?? past);
        }
        const next = state ?? known;
        if (next === card.state) continue;
        s.db.transaction(() => {
          // A thread hears of a state once in a row, and again when the task returns to it from another one.
          if (state && state !== known)
            s.post(card, state + "-" + randomUUID(), "Задача " + task.key + " " + notices[state] + ".");
          s.run("UPDATE cards SET state=? WHERE id=?", next, card.id);
        })();
      }
    }
    return changes;
  }
  /** Run only after waking the delivery queue. Failed changes are recomputed next minute. */
  async react(changes: Change[]) {
    const known = this.store.reactions;
    // Leave room in the minute for the last remove and add (15s timeout each).
    const until = Date.now() + 25_000;
    for (const { link, card, mark } of changes) {
      if (Date.now() < this.api.reactionRetryAt || Date.now() >= until) return;
      if (!this.valid(link)) continue;
      const previous = known.get(card.id);
      if (previous === mark) continue;
      // On a restart or an ambiguous write, clear either stale reaction owned by this bot.
      known.delete(card.id);
      try {
        for (const name of previous === undefined ? Object.values(marks) : [previous]) {
          if (name && name !== mark && this.valid(link)) await this.api.reaction(link.channel, card.root, name, false);
        }
        if (mark && this.valid(link)) await this.api.reaction(link.channel, card.root, mark, true);
        if (this.valid(link)) known.set(card.id, mark);
      } catch (e) {
        if (!(e instanceof SlackError)) continue;
        if (e.code === "missing_scope") return;
        // Avoid spending every pass on a missing emoji or deleted parent. Try again on a role change or reload.
        if (["invalid_name", "message_not_found"].includes(e.code) && this.valid(link)) known.set(card.id, mark);
      }
    }
  }
  /** Reconcile the mark on the original message, including after a restart. */
  async reactWaiting() {
    const s = this.store;
    const until = Date.now() + 25_000;
    for (const link of s.links(this.identity.team)) {
      const rows = s.all<Row>("SELECT * FROM inbox WHERE link=? AND handed=1", link.id);
      for (const row of rows) {
        if (Date.now() < this.api.reactionRetryAt || Date.now() >= until || !this.valid(link)) return;
        const waiting = !!s.one("SELECT 1 FROM jobs WHERE coalesce(source,id)=? AND state IN ('waiting','queued','sent','read','posting')", row.id);
        if (s.waitingReactions.get(row.id) === waiting) continue;
        s.waitingReactions.delete(row.id);
        try {
          // Remove both possibilities after a restart or an ambiguous write.
          await this.api.reaction(link.channel, row.ts, "loading", false);
          await this.api.reaction(link.channel, row.ts, "hourglass_flowing_sand", false);
          if (waiting) {
            try { await this.api.reaction(link.channel, row.ts, "loading", true); }
            catch (e) {
              if (!(e instanceof SlackError && e.code === "invalid_name")) throw e;
              await this.api.reaction(link.channel, row.ts, "hourglass_flowing_sand", true);
            }
          }
          if (this.valid(link)) {
            s.waitingReactions.set(row.id, waiting);
            if (!waiting) s.run("UPDATE inbox SET handed=0 WHERE id=? AND NOT EXISTS (SELECT 1 FROM jobs WHERE coalesce(source,id)=? AND state IN ('waiting','queued','sent','read','posting'))", row.id, row.id);
          }
        } catch (e) {
          if (e instanceof SlackError && e.code === "message_not_found") s.run("UPDATE inbox SET handed=0 WHERE id=?", row.id);
          else if (e instanceof SlackError && e.code === "missing_scope") {
            s.waitingReactions.set(row.id, waiting);
            return;
          }
          // Other errors retry on the next pass.
        }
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
    for (const notice of s.all<{ task: string; project: string; key: string }>("SELECT * FROM task_notices ORDER BY rowid")) {
      try {
        const manager = await this.board.manager(notice.project);
        if (!manager || this.api.signal.aborted) continue;
        await this.board.bb.sdk.threads.send({
          threadId: manager.id,
          originPluginId: this.board.bb.pluginId,
          mode: "queue-if-active",
          input: [{ type: "text", text: "Slack: создана задача " + notice.key + ".", mentions: [] }],
        });
        s.run("DELETE FROM task_notices WHERE task=?", notice.task);
      } catch {
        failed();
      }
    }
    await this.reactWaiting();
    return more;
  }
}
