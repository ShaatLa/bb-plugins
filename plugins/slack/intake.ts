import { createHash, randomInt, randomUUID } from "node:crypto";
import { download, extracted, storedFiles } from "./files";
import { askResult } from "./actions";
import { channelName, title } from "./messages";
import { describeError, pastStart, queuePlaces, taskState, type Board, type TaskSource } from "./board";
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
export const statusEmojis = {
  waiting: [":waiting:", ":sonic-im-waiting:", ":stopwatch:", ":alarm_clock:"],
  working: [
    ":loading:",
    ":work_in_progress:",
    ":male-technologist:",
    ":shovel:",
    ":adventure_time:",
    ":cat-roomba:",
    ":sticker:",
    ":cat_salute:",
    ":elmofire:",
    ":pepesaber:",
    ":startyem:",
  ],
  done: [
    ":done:",
    ":heavy_check_mark:",
    ":ballot_box_with_check:",
    ":sticker:",
    ":cat_salute:",
    ":pepesaber:",
    ":cat-roomba:",
  ],
  canceled: [":heavy_multiplication_x:", ":no_entry:", ":no_entry_sign:", ":man-gesturing-no:"],
} as const;
const pickEmoji = (kind: keyof typeof statusEmojis) => statusEmojis[kind][randomInt(statusEmojis[kind].length)];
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
const permanentSlackErrors = new Set([
  "message_not_found",
  "channel_not_found",
  "thread_not_found",
  "not_in_channel",
  "is_archived",
  "missing_scope",
]);
const isPermanentSlackError = (error: unknown) =>
  (error instanceof SlackError && permanentSlackErrors.has(error.code)) || error instanceof z.ZodError;
const validSourceUrl = (url: string) =>
  url.length <= 2048 && /^https:\/\/[^\s\p{Cc}]+$/u.test(url) && URL.canParse(url);
const sourceLabel = (channel: string) => {
  const clean = channel.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").replace(/^#/, "").trim();
  return (clean ? `Slack · #${clean}` : "Slack").slice(0, 120).trim();
};
const errorDetail = (error: unknown) => (error instanceof SlackError ? error.code : describeError(error));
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
    const linkInfo = await this.readPermalink(link, row.root, "create");
    const heading = row.proposal ? JSON.parse(row.proposal).title : await title(this.api, this.identity.bot, row);
    if (!this.valid(link)) return;
    let source: TaskSource | undefined;
    if (linkInfo.sourceUrl) {
      const label = await this.readChannelLabel(link, false);
      if (!this.valid(link)) return;
      if (label) source = { label, url: linkInfo.sourceUrl };
    }
    const context = s.contextRows(row);
    const created = await this.board.create(link, row, heading, context.text, linkInfo.url, requires, source);
    if (!this.valid(link)) return;
    const task = created?.task ?? null;
    const sourced = created?.sourced || linkInfo.permanent ? 1 : 0;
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
          "INSERT OR IGNORE INTO cards(id,key,link,root,source,state,sourced) VALUES(?,?,?,?,?,'',?)",
          task.id,
          task.key,
          link.id,
          row.root,
          row.id,
          sourced,
        );
        if (inserted) {
          s.reactions.set(task.id, "");
          if (s.one<{cardRole: string}>("SELECT cardRole FROM answerers WHERE project=?", link.project)?.cardRole)
            s.run("INSERT OR IGNORE INTO fills(task,project,key) VALUES(?,?,?)", task.id, link.project, task.key);
          else s.run("INSERT OR IGNORE INTO task_notices(task,project,key) VALUES(?,?,?)", task.id, link.project, task.key);
        }
        s.post(
          row,
          "created",
          "Задача " +
            task.key +
            " создана. Она ждёт разбора" +
            (failures.length ? ". Не удалось приложить: " + failures.join("; ") : "") +
            " " +
            pickEmoji("waiting"),
        );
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
      const posted = await this.api.call("chat.postMessage", {
        ...JSON.parse(d.body),
        channel: link.channel,
        thread_ts: d.root,
        client_msg_id: d.id,
      });
      if (d.kind === "created") {
        const ts = (posted as { ts?: unknown })?.ts;
        if (typeof ts === "string" && ts)
          s.run("UPDATE cards SET created_ts=?,created_body=? WHERE link=? AND root=?", ts, d.body, d.link, d.root);
      }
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
            s.post(card, state + "-" + randomUUID(), "Задача " + task.key + " " + notices[state] + " " + pickEmoji(state));
          s.run("UPDATE cards SET state=? WHERE id=?", next, card.id);
        })();
      }
    }
    return changes;
  }
  /** Refresh only creation messages for which Slack returned a timestamp. */
  async syncQueue() {
    const s = this.store;
    for (const link of s.links(this.identity.team)) {
      const cards = s.all<{ id: string; key: string; created_ts: string; created_body: string; queue_position: number | null }>(
        "SELECT id,key,created_ts,created_body,queue_position FROM cards WHERE link=? AND created_ts IS NOT NULL", link.id,
      );
      if (!cards.length) continue;
      let queue: Awaited<ReturnType<Board["queue"]>>;
      try {
        queue = await this.board.queue(link.project);
      } catch (error) {
        this.board.bb.log.warn(`Could not read Work Board queue for ${link.project}: ${errorDetail(error)}`);
        continue;
      }
      if (!this.valid(link)) continue;
      const places = queuePlaces(queue);
      for (const card of cards) {
        if (!this.valid(link)) break;
        const position = places.get(card.id) ?? null;
        if (position === card.queue_position) continue;
        const body = JSON.parse(card.created_body) as { text: string };
        const waiting = body.text.replace(/Она ждёт разбора\.(?= [^ ]+$)/, "Она ждёт разбора");
        const text = position === null ? waiting : waiting.replace("Она ждёт разбора", `В очереди ${position}-я`);
        try {
          await this.api.call("chat.update", { channel: link.channel, ts: card.created_ts, text, mrkdwn: false, parse: "none" });
          if (this.valid(link)) s.run("UPDATE cards SET queue_position=? WHERE id=? AND created_ts=?", position, card.id, card.created_ts);
        } catch (error) {
          this.board.bb.log.warn(`Could not update Slack creation message for ${card.key}: ${errorDetail(error)}`);
          if (this.valid(link) && (isPermanentSlackError(error) || (error instanceof SlackError && error.code === "cant_update_message")))
            s.run("UPDATE cards SET created_ts=NULL WHERE id=? AND created_ts=?", card.id, card.created_ts);
        }
      }
    }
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
  reactWaitingRow(link: Link, id: string): Promise<void> {
    const s = this.store;
    const running = s.waitingWrites.get(id);
    if (running) return running;
    const write = async () => {
      while (this.valid(link)) {
        const row = s.row(id);
        if (!row) return;
        const waiting = row.state === "new" || !!s.one("SELECT 1 FROM jobs WHERE coalesce(source,id)=? AND state IN ('waiting','queued','sent','read','posting')", id);
        if (s.waitingReactions.get(id) === waiting) return;
        s.waitingReactions.delete(id);
        try {
          if (waiting) {
            try { await this.api.reaction(link.channel, row.ts, "loading", true); }
            catch (e) {
              if (!(e instanceof SlackError && e.code === "invalid_name")) throw e;
              await this.api.reaction(link.channel, row.ts, "hourglass_flowing_sand", true);
            }
          } else {
            await this.api.reaction(link.channel, row.ts, "loading", false);
            await this.api.reaction(link.channel, row.ts, "hourglass_flowing_sand", false);
          }
          if (!this.valid(link)) return;
          s.waitingReactions.set(id, waiting);
          if (!waiting) s.run("UPDATE inbox SET handed=0 WHERE id=? AND state!='new' AND NOT EXISTS (SELECT 1 FROM jobs WHERE coalesce(source,id)=? AND state IN ('waiting','queued','sent','read','posting'))", id, id);
        } catch (e) {
          if (e instanceof SlackError && e.code === "message_not_found") s.run("UPDATE inbox SET handed=0 WHERE id=?", id);
          else if (e instanceof SlackError && e.code === "missing_scope") s.waitingReactions.set(id, waiting);
          return;
        }
      }
    };
    const result = write().finally(() => s.waitingWrites.delete(id));
    s.waitingWrites.set(id, result);
    return result;
  }
  async reactWaiting() {
    const s = this.store;
    const until = Date.now() + 25_000;
    for (const link of s.links(this.identity.team)) {
      const rows = s.all<Row>("SELECT * FROM inbox WHERE link=? AND handed=1", link.id);
      for (const row of rows) {
        if (Date.now() < this.api.reactionRetryAt || Date.now() >= until || !this.valid(link)) return;
        await this.reactWaitingRow(link, row.id);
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
    for (const notice of s.all<{ task: string; project: string; key: string; text: string | null }>("SELECT * FROM task_notices ORDER BY rowid")) {
      try {
        const manager = await this.board.manager(notice.project);
        if (!manager || this.api.signal.aborted) continue;
        await this.board.bb.sdk.threads.send({
          threadId: manager.id,
          originPluginId: this.board.bb.pluginId,
          mode: "queue-if-active",
          input: [{ type: "text", text: notice.text ?? "Slack: создана задача " + notice.key + ".", mentions: [] }],
        });
        s.run("DELETE FROM task_notices WHERE task=?", notice.task);
      } catch {
        failed();
      }
    }
    await this.reactWaiting();
    return more;
  }
  private async readPermalink(
    link: Link,
    root: string,
    mode: "create" | "backfill",
  ): Promise<{ url: string; sourceUrl: string; permanent: boolean }> {
    let url = "";
    try {
      url = await this.api.permalink(link, root);
    } catch (e) {
      if (!this.valid(link)) return { url: "", sourceUrl: "", permanent: false };
      const permanent = isPermanentSlackError(e);
      if (permanent || mode === "create") {
        this.board.bb.log.warn(`Could not get Slack permalink for ${link.channel}/${root}: ${errorDetail(e)}`);
      }
      return { url: "", sourceUrl: "", permanent };
    }
    if (!this.valid(link)) return { url: "", sourceUrl: "", permanent: false };
    if (!validSourceUrl(url)) {
      this.board.bb.log.warn(`Slack permalink for ${link.channel}/${root} cannot be used as a task source.`);
      return { url, sourceUrl: "", permanent: true };
    }
    return { url, sourceUrl: url, permanent: false };
  }
  private async readChannelLabel(link: Link, requireChannel: boolean): Promise<string | null> {
    try {
      return sourceLabel(await channelName(this.api, link.channel));
    } catch (e) {
      if (!this.valid(link)) return null;
      if (!requireChannel || isPermanentSlackError(e)) {
        this.board.bb.log.warn(`Could not read Slack channel name for ${link.channel}: ${errorDetail(e)}`);
        return sourceLabel("");
      }
      return null;
    }
  }
  /** Backfill Work Board source once for cards created before source tracking existed. */
  async syncSources(failed: () => void = () => {}) {
    const s = this.store;
    for (const link of s.links(this.identity.team)) {
      const pending = s.all<Card>("SELECT * FROM cards WHERE link=? AND sourced=0", link.id);
      if (!pending.length) continue;
      let tasks: Awaited<ReturnType<Board["rows"]>>;
      try {
        tasks = await this.board.rows(pending.map((c) => c.id));
      } catch {
        failed();
        return;
      }
      if (!this.valid(link)) continue;
      for (const card of pending) {
        if (!this.valid(link)) break;
        const current = s.one<Card>("SELECT * FROM cards WHERE id=?", card.id);
        if (!current || current.sourced) continue;
        const task = tasks.get(card.id);
        if (!task || task.projectId !== link.project || task.source) {
          s.run("UPDATE cards SET sourced=1 WHERE id=?", card.id);
          continue;
        }
        const linkInfo = await this.readPermalink(link, card.root, "backfill");
        if (!this.valid(link)) break;
        if (!linkInfo.sourceUrl) {
          if (linkInfo.permanent) s.run("UPDATE cards SET sourced=1 WHERE id=?", card.id);
          else failed();
          continue;
        }
        const label = await this.readChannelLabel(link, true);
        if (!this.valid(link)) break;
        if (!label) {
          failed();
          continue;
        }
        let result;
        try {
          result = await this.board.setSource(card.id, { label, url: linkInfo.sourceUrl });
        } catch {
          failed();
          continue;
        }
        if (!this.valid(link)) break;
        if (result.outcome === "updated") {
          s.run("UPDATE cards SET sourced=1 WHERE id=?", card.id);
        } else if (result.outcome === "refused") {
          this.board.bb.log.warn(`Could not backfill source for ${card.key}: ${result.reason}`);
          s.run("UPDATE cards SET sourced=1 WHERE id=?", card.id);
        } else {
          if (!this.board.warnedUnsupportedSource) {
            this.board.warnedUnsupportedSource = true;
            this.board.bb.log.warn(
              `Work Board does not accept task source yet (${result.reason}); will retry existing cards later.`,
            );
          }
          return;
        }
      }
    }
  }
}
