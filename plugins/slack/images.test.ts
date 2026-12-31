import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { fixture, project } from "./fixture";
import { maxFile } from "./files";
import { messages } from "./messages";
import { Slack, SlackError } from "./slack";
import { Store, type Job } from "./store";

afterEach(() => vi.unstubAllGlobals());
const png = (size = 16) => {
  const bytes = Buffer.alloc(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
};
const folder = "/work/example";
const storage = "/storage/example";

async function setup(mode: "manager" | "session" = "manager") {
  const f = fixture();
  const files = new Map<string, Buffer>([
    [folder + "/a.png", png()],
    [storage + "/b.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1])],
    [folder + "/notes.png", Buffer.from("not a picture")],
    [folder + "/huge.png", png(maxFile + 1)],
    ["/elsewhere/secret.png", png()],
  ]);
  const read = vi.fn(async ({ path, rootPath }: { path: string; rootPath?: string }) => {
    const content = files.get(path);
    if (!content || !path.startsWith(rootPath + "/")) throw new Error("path_outside_root");
    return { content: content.toString("base64"), contentEncoding: "base64" };
  });
  f.harness.sdk.stub("files.read", read as never);
  f.harness.sdk.stub("threads.get", async ({ threadId }) =>
    makeThreadResponse({ id: threadId, projectId: project.linkedBbProjectId, environmentId: "env" }),
  );
  f.harness.sdk.stub("environments.get", async () => ({ id: "env", hostId: "host", path: folder }) as never);
  f.harness.sdk.stub("threads.storageLocation", async () => ({ hostId: "host", storageRootPath: storage }));
  const upload = vi.spyOn(f.api, "upload").mockResolvedValue(undefined);
  let uploads = 0;
  const completions: Record<string, unknown>[] = [];
  const share = { error: undefined as unknown };
  f.call.mockImplementation(async (method, args) => {
    if (method === "files.getUploadURLExternal")
      return { ok: true, upload_url: "https://files.slack.com/upload/v1/example", file_id: "F" + ++uploads };
    if (method === "files.completeUploadExternal") {
      completions.push(args!);
      if (share.error) throw share.error;
    }
    return { ok: true };
  });
  const job = await f.question();
  let threadId = f.state.manager;
  if (mode === "session") {
    threadId = "thr_session";
    f.sessions.set(project.id, "answerer", "session");
    f.store.run("UPDATE answerers SET thread=?,used=? WHERE project=?", threadId, Date.now(), project.id);
    f.store.run("UPDATE jobs SET manager=?,session=1 WHERE id=?", threadId, job.id);
  }
  await f.tool(job.id, undefined, threadId);
  const answer = (images: string[], text = "Here is <!channel> *the* screen") =>
    f.harness.callAgentTool(
      "slack_answer",
      { action: "answer", id: job.id, text, images },
      { threadId, projectId: project.linkedBbProjectId },
    );
  const state = () => f.store.job(job.id)!.state;
  return { ...f, job, threadId, files, read, upload, completions, share, answer, state };
}

it.each(["manager", "session"] as const)("shares the %s's images with the literal text in one message", async (mode) => {
  const f = await setup(mode);
  const text = "Here is <!channel> *the* screen";
  expect(await f.answer([folder + "/a.png", storage + "/b.jpg"])).toContain("posted");
  expect(f.upload).toHaveBeenCalledTimes(2);
  expect(f.completions).toEqual([
    {
      files: [
        { id: "F1", title: "a.png" },
        { id: "F2", title: "b.jpg" },
      ],
      channel_id: f.link.channel,
      thread_ts: f.job.root,
      blocks: expect.any(String),
    },
  ]);
  expect(JSON.parse(f.completions[0].blocks as string)).toEqual([
    { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] },
  ]);
  expect(f.call).toHaveBeenCalledWith("files.completeUploadExternal", expect.anything(), { once: true });
  expect(f.store.job(f.job.id)).toMatchObject({ state: "answered", posted: expect.any(Number) });
  // Agent Hub shows the stored reply.
  const shown = await messages(f.store, null, f.job.id);
  expect(shown.messages[0].reply?.text).toBe(text + "\n📎 a.png, b.jpg");
  // A second call and the delivery pass publish nothing more.
  await f.answer([folder + "/a.png"]);
  await f.drain();
  expect(f.completions).toHaveLength(1);
  expect(f.call.mock.calls.map(([method]) => method)).not.toContain("chat.postMessage");
});

it("refuses what is not an image from the answerer's folders, before any upload", async () => {
  const f = await setup();
  for (const [paths, why] of [
    [["/elsewhere/secret.png"], "cannot read it"],
    [["a.png"], "absolute path"],
    [[folder + "/notes.png"], "not a PNG"],
    [[folder + "/a.png", folder + "/huge.png"], "10 MiB"],
    [Array(6).fill(folder + "/a.png"), "At most 5"],
    [[folder + "/password=example123.png"], "Credential-like"],
  ] as const) {
    const result = await f.answer([...paths]);
    expect(result).toContain("Nothing was posted");
    expect(result).toContain(why);
  }
  expect(f.call.mock.calls.filter(([method]) => method === "chat.postMessage")).toHaveLength(0);
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.state()).toBe("read");
  expect(
    await f.harness.callAgentTool(
      "slack_answer",
      { action: "skip", id: f.job.id, images: [folder + "/a.png"] },
      { threadId: f.threadId, projectId: project.linkedBbProjectId },
    ),
  ).toContain("only with answer");
});

it("lets the answerer reply with text after a failed upload", async () => {
  const f = await setup();
  f.upload.mockRejectedValueOnce(new SlackError("http_500"));
  expect(await f.answer([folder + "/a.png"])).toBe("Nothing was posted. a.png: Slack API: http_500.");
  f.call.mockRejectedValueOnce(new SlackError("missing_scope"));
  expect(await f.answer([folder + "/a.png"])).toContain("files:write");
  expect(f.state()).toBe("read");
  await f.tool(f.job.id, "Text only");
  await f.drain();
  expect(f.completions).toHaveLength(0);
  expect(f.call).toHaveBeenCalledWith("chat.postMessage", expect.objectContaining({ text: "Text only" }));
  expect(f.state()).toBe("answered");
});

it("returns the job to the answerer only when Slack surely published nothing", async () => {
  const f = await setup();
  f.share.error = new SlackError("ratelimited");
  expect(await f.answer([folder + "/a.png"])).toBe("Nothing was posted. Slack API: ratelimited.");
  expect(f.state()).toBe("read");
  f.share.error = undefined;
  expect(await f.answer([folder + "/a.png"])).toContain("posted with images");
  expect(f.completions).toHaveLength(2);
});

it.each([new SlackError("fatal_error"), new SlackError("http_502"), new Error("timeout")])(
  "never publishes again after an ambiguous completion: %s",
  async (error) => {
    const f = await setup();
    f.share.error = error;
    expect(await f.answer([folder + "/a.png"])).toContain("Delivery unconfirmed");
    expect(f.state()).toBe("unconfirmed");
    f.share.error = undefined;
    expect(await f.answer([folder + "/a.png"])).toContain("This answer was not sent to Slack.");
    await f.tool(f.job.id, "Text only");
    await f.drain();
    expect(f.completions).toHaveLength(1);
    expect(f.call.mock.calls.map(([method]) => method)).not.toContain("chat.postMessage");
  },
);

it("shares once when two calls upload at the same time", async () => {
  const f = await setup();
  const results = await Promise.all([f.answer([folder + "/a.png"]), f.answer([folder + "/a.png"])]);
  expect(results.filter((r) => String(r).includes("posted with images"))).toHaveLength(1);
  expect(f.completions).toHaveLength(1);
});

it("does not share into a channel unlinked during the upload", async () => {
  const f = await setup();
  f.upload.mockImplementationOnce(async () => {
    f.store.bind("TEXAMPLE", "CONE", null);
  });
  expect(await f.answer([folder + "/a.png"])).toContain("This answer was not sent to Slack.");
  expect(f.completions).toHaveLength(0);
});

it("marks a publication cut off by a reload as unconfirmed, and leaves a queued delivery", async () => {
  const f = await setup();
  f.store.run("UPDATE jobs SET state='posting' WHERE id=?", f.job.id);
  let reopened!: Store;
  const reload = async () => {
    const { harness } = await f.harness.lifecycle.reload((bb) => {
      reopened = new Store(bb);
    });
    onTestFinished(() => harness.lifecycle.dispose());
  };
  await reload();
  expect(reopened.job(f.job.id)?.state).toBe("unconfirmed");
  const queued = fixture();
  const job = await queued.question();
  await queued.tool(job.id);
  await queued.tool(job.id, "Queued text");
  const { harness } = await queued.harness.lifecycle.reload((bb) => {
    reopened = new Store(bb);
  });
  onTestFinished(() => harness.lifecycle.dispose());
  expect(reopened.one<Job>("SELECT * FROM jobs WHERE id=?", job.id)?.state).toBe("posting");
});

it("asks Slack for an upload URL as a form and completes once on 429", async () => {
  const fetcher = vi.fn(async (url: URL | string, _init?: RequestInit) =>
    String(url).includes("complete")
      ? new Response(null, { status: 429, headers: { "retry-after": "1" } })
      : new Response(JSON.stringify({ ok: true })),
  );
  vi.stubGlobal("fetch", fetcher);
  const api = new Slack("bot", "app", new AbortController().signal);
  await api.call("files.getUploadURLExternal", { filename: "a.png", length: 16 });
  expect(String(fetcher.mock.calls[0][1]?.body)).toBe("filename=a.png&length=16");
  await expect(api.call("files.completeUploadExternal", {}, { once: true })).rejects.toMatchObject({ code: "ratelimited" });
  expect(fetcher).toHaveBeenCalledTimes(2);
  await api.upload("https://files.slack.com/upload/v1/example", png());
  expect(fetcher.mock.calls[2][1]).toMatchObject({ method: "POST", redirect: "error" });
  expect(JSON.stringify(fetcher.mock.calls[2][1]?.headers)).not.toContain("Authorization");
  await expect(api.upload("https://example.com/upload", png())).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("answers with text where a Slack Connect channel blocks file uploads", async () => {
  const f = await setup();
  f.share.error = new SlackError("slack_connect_file_upload_sharing_blocked");
  const result = await f.answer([folder + "/a.png"]);
  expect(result).toContain("Nothing was posted");
  expect(result).toContain("does not allow file uploads, so answer with text only");
  expect(f.state()).toBe("read");
  await f.tool(f.job.id, "Text only");
  await f.drain();
  expect(f.call).toHaveBeenCalledWith("chat.postMessage", expect.objectContaining({ text: "Text only" }));
  expect(f.state()).toBe("answered");
});

it("takes a screenshot from a Windows working folder", async () => {
  const f = await setup();
  const root = "C:\\work\\example";
  f.files.set(root + "\\screen.png", png());
  f.harness.sdk.stub("environments.get", async () => ({ id: "env", hostId: "host", path: root }) as never);
  f.read.mockImplementation(async ({ path, rootPath }) => {
    const content = f.files.get(path);
    if (!content || !path.startsWith(rootPath + "\\")) throw new Error("path_outside_root");
    return { content: content.toString("base64"), contentEncoding: "base64" };
  });
  expect(await f.answer([root + "\\screen.png"])).toContain("posted with images");
  expect(f.completions[0].files).toEqual([{ id: "F1", title: "screen.png" }]);
});
