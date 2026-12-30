import { z } from "zod";
import type { Identity, Slack } from "./slack";
import type { Row, Store } from "./store";
import { credential } from "./routing";

const plain = (text: string) => ({ type: "plain_text", text });
const choice = {
  question: "Задать вопрос",
  task: "Создать задачу",
  ignore: "Просто обсуждаем",
  result: "Указать результат",
};
export function blocks(id: string, text: string, actions: (keyof typeof choice)[]) {
  return [
    { type: "section", text: plain(text) },
    {
      type: "actions",
      elements: actions.map((key) => ({ type: "button", text: plain(choice[key]), action_id: key, value: id })),
    },
  ];
}
export function proposalBlocks(id: string, text: string, title: string, criteria: string[], explicit: boolean, alert: boolean) {
  const options = criteria.map((criterion, index) => ({ text: plain(criterion), value: String(index) }));
  return [
    ...(alert ? [{ type: "section", text: plain(text) }] : []),
    { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: title, style: { bold: true } }] }] },
    { type: "section", block_id: "criteria-" + id, text: plain("Готово, когда"), accessory: {
      type: "checkboxes", action_id: "criteria", options, initial_options: options,
    } },
    { type: "actions", elements: (explicit && !alert ? ["task", "result"] : ["task", "result", "ignore"]).map((key) => ({
      type: "button", text: plain(choice[key as keyof typeof choice]), action_id: key, value: id, ...(key === "task" ? { style: "primary" } : {}),
    })) },
  ];
}
export function askResult(store: Store, row: Row) {
  const text = "Что должно измениться, чтобы задачу можно было закрыть?";
  store.db.transaction(() => {
    store.run("UPDATE inbox SET state='result' WHERE id=?", row.id);
    store.post(row, "result" + row.id, text, blocks(row.id, text, ["result"]));
  })();
}

const base = z.object({ team: z.object({ id: z.string() }), user: z.object({ id: z.string() }) });
const button = base.extend({
  type: z.literal("block_actions"),
  channel: z.object({ id: z.string() }),
  trigger_id: z.string(),
  message: z.object({ thread_ts: z.string(), ts: z.string().optional(), text: z.string().optional(), blocks: z.array(z.unknown()).optional() }),
  state: z.object({ values: z.record(z.string(), z.record(z.string(), z.object({ selected_options: z.array(z.object({ value: z.string() })).nullable().optional() }))) }).optional(),
  actions: z
    .array(z.object({ action_id: z.enum(["question", "task", "ignore", "result", "criteria"]), value: z.string().optional(), block_id: z.string().optional(), selected_options: z.array(z.object({ value: z.string() })).nullable().optional() }))
    .length(1),
});
const view = base.extend({
  type: z.literal("view_submission"),
  view: z.object({
    callback_id: z.literal("slack_result"),
    private_metadata: z.string(),
    state: z.object({ values: z.object({ result: z.object({ text: z.object({ value: z.string().nullable() }) }) }) }),
  }),
});

const slackMessage = z.object({ ts: z.string(), text: z.string().optional(), blocks: z.array(z.unknown()).optional() });
const block = z.object({ type: z.string(), block_id: z.string().optional(), accessory: z.unknown().optional(), elements: z.array(z.unknown()).optional() }).passthrough();
const element = z.object({ type: z.string(), action_id: z.string().optional(), options: z.array(z.object({ value: z.string(), text: z.object({ text: z.string() }) })).optional() }).passthrough();

function disable(api: Slack, channel: string, message: { ts?: string; text?: string; blocks?: unknown[] }, selected: string[], action: keyof typeof choice) {
  if (!message.ts || !message.blocks) return;
  const reason = plain("Выбрано: " + choice[action]);
  const marked = new Set(selected);
  const blocks = message.blocks.map((raw) => {
    const parsed = block.safeParse(raw);
    if (!parsed.success) return raw;
    const b = parsed.data;
    const accessory = element.safeParse(b.accessory);
    if (accessory.success && accessory.data.type === "checkboxes" && accessory.data.action_id === "criteria" && accessory.data.options) {
      const lines = accessory.data.options.map((option) => `${marked.has(option.value) ? "☑" : "☐"} ${option.text.text}`);
      const { accessory: _accessory, ...rest } = b;
      return { ...rest, text: plain("Готово, когда\n" + lines.join("\n")) };
    }
    if (b.type !== "actions" || !b.elements) return raw;
    return { ...b, elements: b.elements.map((item) => {
      const e = element.safeParse(item);
      return e.success && e.data.type === "button" ? { ...e.data, disabled: true, disabled_reason: reason } : item;
    }) };
  });
  void api.call("chat.update", { channel, ts: message.ts, text: message.text ?? "", blocks, mrkdwn: false, parse: "none" }, { once: true })
    .catch(() => {});
}

// A result prompt and an offer can coexist for the same row. Finish both, without touching
// controls belonging to other offers in this thread. The thread parent may have no blocks.
async function disableThread(api: Slack, channel: string, root: string, id: string, selected: string[], action: keyof typeof choice, skip?: string) {
  try {
    for await (const page of api.pages("conversations.replies", { channel, ts: root })) {
      const messages = z.object({ messages: z.array(slackMessage) }).parse(page).messages;
      for (const message of messages) {
        if (message.ts === skip || !message.blocks) continue;
        const ours = message.blocks.some((raw) => {
          const parsed = block.safeParse(raw);
          return parsed.success && parsed.data.type === "actions" && parsed.data.elements?.some((item) => {
            const e = element.safeParse(item);
            return e.success && e.data.type === "button" && e.data.value === id;
          });
        });
        if (ours) disable(api, channel, message, selected, action);
      }
    }
  } catch {
    // The task decision is already stored; an unavailable Slack message must not undo it.
  }
}

function selectedCriteria(row: Row, proposal: { criteria: string[] } | undefined): string[] {
  const saved = new Set(JSON.parse(row.selected ?? "[]") as string[]);
  return proposal?.criteria.flatMap((criterion, index) => saved.has(criterion) ? [String(index)] : []) ?? [];
}

export function interact(api: Slack, store: Store, self: Identity, payload: unknown, failed: () => void) {
  const { team } = self;
  const parsed = z.discriminatedUnion("type", [button, view]).safeParse(payload);
  if (!parsed.success) return;
  const data = parsed.data;
  const rowId = data.type === "block_actions" ? (data.actions[0].value ?? data.actions[0].block_id?.replace(/^criteria-/, "")) : data.view.private_metadata;
  const row = rowId ? store.row(rowId) : undefined;
  const link = row && store.current(row.link);
  if (!row || !link || data.team.id !== team || link.team !== team) return;
  // A discussion belongs to its author. An alert's author is a bot, so any person decides.
  if (row.alert ? data.user.id === self.bot : row.user !== data.user.id) return;
  if (data.type === "view_submission") {
    if (row.state !== "result" && !(row.state === "offer" && row.proposal)) return;
    const value = data.view.state.values.result.text.value?.trim().replace(/\s+/g, " ");
    if (!value || Buffer.byteLength(value) > 512 || credential(value)) {
      return {
        response_action: "errors",
        errors: { result: "Укажите короткий ожидаемый результат без секретов (до 512 байт)." },
      };
    }
    store.run("UPDATE inbox SET state='task', result=? WHERE id=?", value, row.id);
    const proposal = row.proposal ? JSON.parse(row.proposal) as { criteria: string[] } : undefined;
    void disableThread(api, link.channel, row.root, row.id, selectedCriteria(row, proposal), "result");
    return;
  }
  if (data.channel.id !== link.channel || data.message.thread_ts !== row.root) return;
  const action = data.actions[0].action_id;
  const proposal = row.proposal ? JSON.parse(row.proposal) as { criteria: string[]; explicit: boolean } : undefined;
  const options = data.state?.values["criteria-" + row.id]?.criteria?.selected_options;
  const selected = options !== undefined ? (options ?? []).map((option) => option.value) : selectedCriteria(row, proposal);
  const finish = (action: "task" | "ignore") => {
    disable(api, link.channel, data.message, selected, action);
    void disableThread(api, link.channel, row.root, row.id, selected, action,
      data.message.ts && data.message.blocks ? data.message.ts : undefined);
  };
  if ((row.state === "offer" || row.state === "result") && proposal) {
    if (action === "ignore" && proposal.explicit) return;
    if (action === "ignore") {
      store.run("UPDATE inbox SET state='ignore' WHERE id=? AND state IN ('offer','result')", row.id);
      finish("ignore");
      return;
    }
    if (action === "criteria" || action === "task") {
      const changed = action === "criteria" ? data.actions[0].selected_options : options;
      if (changed !== undefined) {
        const indices = new Set((changed ?? []).map((option) => option.value));
        store.run("UPDATE inbox SET selected=? WHERE id=? AND state IN ('offer','result')", JSON.stringify(proposal.criteria.filter((_, index) => indices.has(String(index)))), row.id);
      }
      if (action === "criteria") return;
      const chosen = JSON.parse(store.row(row.id)?.selected ?? "[]") as string[];
      if (!chosen.length) return askResult(store, row);
      store.run("UPDATE inbox SET state='task' WHERE id=? AND state IN ('offer','result')", row.id);
      finish("task");
      return;
    }
  }
  // Keep the three-way buttons that were posted before the upgrade working.
  if (
    (row.state === "choice" && (action === "question" || action === "task" || action === "ignore")) ||
    (row.state === "offer" && (action === "task" || action === "ignore"))
  ) {
    store.run("UPDATE inbox SET state=? WHERE id=?", action, row.id);
    if (action === "task" || action === "ignore") finish(action);
  } else if ((row.state === "result" || (row.state === "offer" && !!row.proposal)) && action === "result") {
    if (proposal && options !== undefined) {
      const indices = new Set(selected);
      store.run("UPDATE inbox SET selected=? WHERE id=? AND state IN ('offer','result')", JSON.stringify(proposal.criteria.filter((_, index) => indices.has(String(index)))), row.id);
    }
    void api
      .call("views.open", {
        trigger_id: data.trigger_id,
        view: {
          type: "modal",
          callback_id: "slack_result",
          private_metadata: row.id,
          title: plain("Ожидаемый результат"),
          submit: plain("Создать задачу"),
          close: plain("Отмена"),
          blocks: [
            {
              type: "input",
              block_id: "result",
              label: plain("Готово, когда"),
              element: { type: "plain_text_input", action_id: "text", max_length: 512 },
            },
          ],
        },
      })
      .catch(failed);
  }
}
