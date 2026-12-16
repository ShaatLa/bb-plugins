import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { createOnceNotices, type NoticeRow } from "./once";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(disposers.splice(0).map(dispose => dispose())); });

it("claims a row with one conditional write, so two drains of the same table never both send it", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sends: string[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: {
    // The recipient read of both drains is pending while each has already selected the row.
    get: async ({ threadId }: { threadId: string }) => { await held; return makeThreadResponse({ id: threadId, status: "idle" }); },
    send: async ({ threadId }: { threadId: string }) => { sends.push(threadId); return { delivery: "queued", queuedMessage: { id: "queued_example" } }; },
  } } });
  disposers.push(() => harness.dispose());
  const db = bb.storage.database();
  db.exec(`CREATE TABLE example_notices (
    notice_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, setter TEXT NOT NULL DEFAULT 'owner',
    state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, created_at TEXT NOT NULL)`);
  db.prepare("INSERT INTO example_notices (notice_id,project_id,task_id,task_key,recipient,created_at) VALUES ('n1','proj_example','task_example','EXA-1','thr_example',?)").run(new Date().toISOString());
  const config = {
    table: "example_notices", key: "notice_id", order: "created_at", label: "Example", direct: true,
    marker: (row: NoticeRow) => `<!-- example:${String(row.notice_id)} -->`, text: () => "Example notice",
  };
  const first = createOnceNotices(config)(bb), second = createOnceNotices(config)(bb);
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  await Promise.all([first, second]);
  expect(sends).toEqual(["thr_example"]);
  expect(db.prepare("SELECT state,attempts FROM example_notices").get()).toEqual({ state: "sent", attempts: 1 });
});
