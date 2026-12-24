// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComment, createStore } from "../../api/index.js";
import type { Attachment, DisplayComment } from "../../shared/contract.js";
import { EvidenceSection } from "../detail/evidence.js";
import {
  SystemEvent,
  activityFeedEntries,
  AgentNotificationControl,
  AttachmentTracks,
  agentNotificationTarget,
  CommentCard,
  CommentComposer,
  fetchActivityFeed,
  type FeedLoadState,
} from "./task-activity.js";

// One object: session titles are cached per SDK connection.
const { rpcCall, sdk } = vi.hoisted(() => ({ rpcCall: vi.fn(), sdk: { threads: { list: vi.fn(async () => [{ id: "thr_known", title: "Example manager" }]) } } }));

vi.mock("../../shell/data.js", () => ({
  useMentionItems: () => [],
  useTasksQuery: () => ({ data: [] }),
  useTasksRpc: () => ({ call: rpcCall }),
}));

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
  useBbNavigate: () => ({ toThread: vi.fn() }),
  useSdk: () => sdk,
  useSettings: () => ({ values: undefined, isLoading: false }),
  // The host renders Markdown; the stub exposes the source it was given.
  Markdown: ({ content }: { content: string }) => (
    <div data-testid="markdown">{content}</div>
  ),
}));

vi.mock("../../editor/tasks-editor.js", () => ({
  TasksEditor: (props: {
    value: string;
    onChange: (value: string) => void;
    onSubmit?: () => void;
  }) => (
    <textarea
      aria-label="Comment body"
      value={props.value}
      onChange={(event) => props.onChange(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || !props.onSubmit) return;
        event.preventDefault();
        props.onSubmit();
      }}
    />
  ),
}));

afterEach(() => {
  cleanup();
  rpcCall.mockReset();
});

function comment(
  kind: DisplayComment["kind"],
  threadId: string | null = null,
  threadTitle: string | null = null,
): DisplayComment {
  return {
    id: `01HZZZZZZZZZZZZZZZZZZZZZ${kind === "agent" ? "A" : "U"}`,
    taskId: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    kind,
    authorName: kind === "agent" ? "Agent" : "You",
    presetName: null,
    threadId,
    threadTitle,
    body: "Reply",
    notifiedCount: 0,
    createdAt: "2026-07-15T00:00:00.000Z",
    provider: null,
  };
}

describe("CommentCard thread links", () => {
  it("marks and unmarks decisions, showing pending, errors and persisted delivery", async () => {
    let release!: () => void;
    rpcCall.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ delivery: { outcome: "sent", targetThreadId: "thr_lead", reason: null } }); }));
    const entry = { ...comment("user"), decision: true as const, notifiedCount: 1, decisionDelivery: { outcome: "sent" as const, targetThreadId: "thr_lead", reason: null } };
    render(<CommentCard entry={{ comment: entry, attachments: [] }} nowMs={Date.now()} />);
    expect(screen.getByText(/Decision delivery: sent to thr_lead/)).toBeTruthy();
    expect(screen.queryByText(/last responding agent/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Unmark decision" }));
    expect(screen.getByText("Saving…")).toBeTruthy();
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Unmark decision" })).toBeTruthy());
    expect(screen.queryByText("Delivery: sent")).toBeNull();
  });
  it("shows a mark error inline and disables notification for unavailable threads", async () => {
    rpcCall.mockRejectedValueOnce(new Error("Could not mark"));
    render(<CommentCard entry={{ comment: comment("user"), attachments: [] }} nowMs={Date.now()} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark decision" }));
    await waitFor(() => expect(screen.getByText("Could not mark")).toBeTruthy());
    expect(agentNotificationTarget([{ ...comment("agent", "thr_old", "Old"), threadAvailable: false }])).toEqual({ kind: "unavailable" });
  });
  it("hands the host Markdown a native thread mention for a same-origin thread URL only", () => {
    const body = [
      `${window.location.origin}/projects/proj_example1/threads/thr_example1`,
      "https://example.com/projects/proj_example1/threads/thr_example1",
      "https://example.com/docs",
    ].join("\n");
    render(
      <CommentCard
        entry={{ comment: { ...comment("user"), body }, attachments: [] }}
        nowMs={Date.parse("2026-07-15T00:01:00.000Z")}
      />,
    );
    expect(screen.getByTestId("markdown").textContent).toBe(
      [
        "@thread:thr_example1",
        "https://example.com/projects/proj_example1/threads/thr_example1",
        "https://example.com/docs",
      ].join("\n"),
    );
  });
});

describe("AttachmentTracks", () => {
  const attachment = (
    id: string,
    fileName: string,
    isImage: boolean,
  ): Attachment => ({
    id,
    taskId: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    commentId: "01HZZZZZZZZZZZZZZZZZZZZZC1",
    fileName,
    mime: isImage ? "image/png" : "text/plain",
    sizeBytes: 1024,
    isImage,
    createdAt: "2026-07-15T00:00:00.000Z",
  });

  it("renders file cards before images regardless of input order", () => {
    const screen = render(
      <AttachmentTracks
        attachments={[
          attachment("01HZZZZZZZZZZZZZZZZZZZZ1I1", "shot-a.png", true),
          attachment("01HZZZZZZZZZZZZZZZZZZZZ1F1", "notes.md", false),
          attachment("01HZZZZZZZZZZZZZZZZZZZZ1I2", "shot-b.png", true),
        ]}
        onOpenImage={() => {}}
      />,
    );
    const file = screen.getByText("notes.md");
    const image = screen.getByAltText("shot-a.png");
    expect(
      file.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps each caption inside its own image figure", () => {
    const screen = render(
      <AttachmentTracks
        attachments={[
          attachment("01HZZZZZZZZZZZZZZZZZZZZ1I1", "shot.png", true),
        ]}
        onOpenImage={() => {}}
      />,
    );
    const figure = screen.getByRole("figure");
    expect(figure.contains(screen.getByAltText("shot.png"))).toBe(true);
    expect(figure.contains(screen.getByText("shot.png"))).toBe(true);
  });
});

describe("activity feed entries", () => {
  it("renders outcome evidence", () => {
    const entry = { ...comment("agent"), evidence: { kind: "outcome" as const }, body: "Completed without a PR" };
    const view = render(<EvidenceSection comments={[entry]} />);
    expect(view.getByText("outcome")).toBeDefined();
    expect(view.getByText("Completed without a PR")).toBeDefined();
  });

  it("shows the latest 15 evidence records and reveals older history without losing superseded markers", () => {
    const comments: DisplayComment[] = Array.from({ length: 40 }, (_, index) => ({
      ...comment("agent"),
      id: `evidence_${String(index).padStart(3, "0")}`,
      body: `Evidence note ${index + 1}`,
      createdAt: new Date(Date.UTC(2026, 9, 27, 0, index)).toISOString(),
      evidence: { kind: "review", pr: index % 2 + 1, head: (index < 20 ? "a" : "b").repeat(40), verdict: "approve", thread: "thr_review" },
    }));
    const view = render(<EvidenceSection comments={[...comments].reverse()} />);
    expect(view.getAllByRole("row")).toHaveLength(16);
    expect(view.getByText("Showing 15 of 40")).toBeDefined();
    expect(view.getByText("Evidence note 40")).toBeDefined();
    expect(view.getByText("Evidence note 26")).toBeDefined();
    expect(view.queryByText("Evidence note 25")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Show earlier evidence" }));
    expect(view.getAllByRole("row")).toHaveLength(31);
    expect(view.getByText("Showing 30 of 40")).toBeDefined();
    fireEvent.click(view.getByRole("button", { name: "Show earlier evidence" }));
    expect(view.getAllByRole("row")).toHaveLength(41);
    expect(view.getByText("Showing 40 of 40")).toBeDefined();
    expect(view.getAllByText("superseded")).toHaveLength(20);
    expect(view.queryByRole("button", { name: "Show earlier evidence" })).toBeNull();
  });

  it("groups one task-wide attachment listing under the comments that own each file", () => {
    const first = { ...comment("user"), id: "01HZZZZZZZZZZZZZZZZZZZZZC1" };
    const second = { ...comment("agent"), id: "01HZZZZZZZZZZZZZZZZZZZZZC2" };
    const file = (id: string, commentId: string | null): Attachment => ({
      id,
      taskId: commentId === null ? first.taskId : null,
      commentId,
      fileName: `${id}.txt`,
      mime: "text/plain",
      sizeBytes: 1,
      isImage: false,
      createdAt: "2026-07-15T00:00:00.000Z",
    });

    const entries = activityFeedEntries(
      [first, second],
      [
        file("a", second.id),
        file("b", first.id),
        file("c", second.id),
        file("task-file", null),
        file("orphan", "01HZZZZZZZZZZZZZZZZZZZZZC9"),
      ],
    );

    expect(
      entries.map((entry) => [
        entry.comment.id,
        entry.attachments.map((attachment) => attachment.id),
      ]),
    ).toEqual([
      [first.id, ["b"]],
      [second.id, ["a", "c"]],
    ]);
  });
});

describe("agent notification target", () => {
  it("uses the last agent reply rather than the last activity entry", () => {
    expect(
      agentNotificationTarget([
        comment("agent", "thr_first", "First agent"),
        comment("agent", "thr_latest", "Latest agent"),
        comment("user"),
      ]),
    ).toEqual({ kind: "ready", title: "Latest agent" });
  });

  it("distinguishes no prior reply from an unavailable latest responder", () => {
    expect(agentNotificationTarget([comment("user")])).toEqual({
      kind: "none",
    });
    expect(
      agentNotificationTarget([comment("agent", "thr_private", null)]),
    ).toEqual({ kind: "unavailable" });
  });
});

describe("AgentNotificationControl", () => {
  it("exposes an enabled, on-by-default switch named for the latest responder", () => {
    const onCheckedChange = vi.fn();
    render(
      <AgentNotificationControl
        target={{ kind: "ready", title: "Fix the login bug" }}
        checked
        onCheckedChange={onCheckedChange}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "Notify Fix the login bug",
    });
    expect(toggle.getAttribute("aria-disabled")).toBe("false");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(onCheckedChange).toHaveBeenCalledWith(false);
  });

  it("reads as off and toggles on when the opt-in is unchecked", () => {
    const onCheckedChange = vi.fn();
    render(
      <AgentNotificationControl
        target={{ kind: "ready", title: "Fix the login bug" }}
        checked={false}
        onCheckedChange={onCheckedChange}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "Notify Fix the login bug",
    });
    expect(toggle.getAttribute("aria-disabled")).toBe("false");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(onCheckedChange).toHaveBeenCalledWith(true);
  });

  it("never reads as on and cannot be toggled while unavailable", () => {
    const onCheckedChange = vi.fn();
    render(
      <AgentNotificationControl
        target={{ kind: "unavailable" }}
        checked
        onCheckedChange={onCheckedChange}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "Latest responding agent can’t be notified",
    });
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(onCheckedChange).not.toHaveBeenCalled();
  });

  it("disables and explains the control when no agent has replied", () => {
    const onCheckedChange = vi.fn();
    render(
      <AgentNotificationControl
        target={{ kind: "none" }}
        checked
        onCheckedChange={onCheckedChange}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "No prior agent reply to notify",
    });
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(toggle);
    expect(onCheckedChange).not.toHaveBeenCalled();
  });
});

async function renderComposerWithTask(options?: {
  body?: string;
  holdSend?: boolean;
}) {
  let releaseSend!: () => void;
  const sendGate = options?.holdSend
    ? new Promise<void>((resolve) => {
        releaseSend = resolve;
      })
    : Promise.resolve();
  if (!options?.holdSend) {
    releaseSend = () => {};
  }
  const { bb, harness } = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({ id: threadId, status: "active" }),
        send: async () => sendGate,
      },
    },
  });
  const store = createStore(bb);
  const project = store.tasks.createProject({
    name: "Composer",
    prefix: "CMP",
    color: "blue",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    title: "Submit once",
  });
  store.tasks.createComment({
    taskId: task.id,
    kind: "agent",
    authorName: "Worker",
    threadId: "thr_worker",
    body: "Ready for input",
  });
  rpcCall.mockImplementation(async (method, input) => {
    if (method !== "createComment") {
      throw new Error(`Unexpected RPC method: ${String(method)}`);
    }
    const request = input as {
      taskId: string;
      body: string;
      notify: boolean;
    };
    return {
      comment: await createComment(bb, store, {
        taskId: request.taskId,
        kind: "user",
        authorName: "You",
        presetName: null,
        threadId: null,
        body: request.body,
        notify: request.notify,
        awaitDelivery: false,
      }),
    };
  });

  render(
    <CommentComposer
      taskId={task.id}
      notificationTarget={{ kind: "ready", title: "Worker" }}
    />,
  );
  if (options?.body !== undefined) {
    fireEvent.change(screen.getByRole("textbox", { name: "Comment body" }), {
      target: { value: options.body },
    });
  }
  return { store, task, harness, releaseSend };
}

describe("CommentComposer", () => {
  it("creates a decision and shows its lead and delivery", async () => {
    rpcCall.mockImplementation(async (method: string) => method === "getDecisionTarget" ? { kind: "ready", threadId: "thr_lead", title: "Lead" } : { comment: comment("user"), delivery: { outcome: "sent", targetThreadId: "thr_lead", reason: null } });
    render(<CommentComposer taskId="task" notificationTarget={{ kind: "none" }} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Comment body" }), { target: { value: "A decision" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Decision" }));
    await waitFor(() => expect(screen.getByText("Notify lead: Lead")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(screen.getByText("Delivery: sent")).toBeTruthy());
    expect((screen.getByRole("checkbox", { name: "Decision" }) as HTMLInputElement).checked).toBe(false);
    expect(rpcCall).toHaveBeenCalledWith("createOwnerDecisionComment", { taskId: "task", body: "A decision" });
  });
  it("single-flights rapid submit activation into one comment and send", async () => {
    const { store, task, harness, releaseSend } = await renderComposerWithTask({
      body: "Only once",
      holdSend: true,
    });
    try {
      const submit = screen.getByRole("button", { name: "Comment" });
      fireEvent.click(submit);
      fireEvent.click(submit);

      await waitFor(() => expect(rpcCall).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(harness.sdk.callsTo("threads.send")).toHaveLength(1),
      );
      expect(
        store.tasks
          .listComments(task.id)
          .filter((entry) => entry.body === "Only once"),
      ).toHaveLength(1);

      releaseSend();
      await waitFor(() =>
        expect(
          store.tasks
            .listComments(task.id)
            .find((entry) => entry.body === "Only once")?.notifiedCount,
        ).toBe(1),
      );
    } finally {
      releaseSend();
      await harness.dispose();
    }
  });

  it("submits on Enter and single-flights rapid Enter presses", async () => {
    const { store, task, harness, releaseSend } = await renderComposerWithTask({
      body: "From keyboard",
      holdSend: true,
    });
    try {
      const body = screen.getByRole("textbox", { name: "Comment body" });
      fireEvent.keyDown(body, { key: "Enter" });
      fireEvent.keyDown(body, { key: "Enter" });

      await waitFor(() => expect(rpcCall).toHaveBeenCalledTimes(1));
      expect(
        store.tasks
          .listComments(task.id)
          .filter((entry) => entry.body === "From keyboard"),
      ).toHaveLength(1);
      releaseSend();
    } finally {
      releaseSend();
      await harness.dispose();
    }
  });

  it("does not submit when the comment is empty", async () => {
    const { harness, releaseSend } = await renderComposerWithTask({ body: "" });
    try {
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Comment body" }), {
        key: "Enter",
      });
      expect(rpcCall).not.toHaveBeenCalled();
      expect(
        (screen.getByRole("button", { name: "Comment" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    } finally {
      releaseSend();
      await harness.dispose();
    }
  });
});

describe("fetchActivityFeed", () => {
  const stored = (body: string) => ({ ...comment("agent", "thr_a"), body });
  function fakeRpc(handlers: Record<string, (input: unknown) => unknown>) {
    const calls: string[] = [];
    return {
      calls,
      call: async (method: string, input: unknown) => {
        calls.push(method);
        return handlers[method]!(input);
      },
    };
  }
  const freshState = (): FeedLoadState => ({ cache: null, seq: 0, force: false });
  const threads = (title: string) => ({ threads: [{ threadId: "thr_a", threadTitle: title, provider: null }], complete: true });

  it("returns the cached entries while the token is unchanged and keeps system rows free of thread metadata", async () => {
    const state = freshState();
    const system = { ...comment("system", "thr_a"), id: "01HZZZZZZZZZZZZZZZZZZZZZS1" };
    const rpc = fakeRpc({
      listComments: () => ({ comments: [stored("one"), system], revision: "c1" }),
      listAttachments: () => ({ attachments: [], revision: "a1" }),
      listCommentThreads: () => threads("Worker"),
      commentsRevision: () => ({ revision: "c1|a1" }),
    });
    const published: unknown[] = [];
    const first = await fetchActivityFeed(rpc, (entries) => published.push(entries), "T1", state);
    expect(first.map((entry) => entry.comment.threadTitle)).toEqual(["Worker", null]);
    expect(published).toHaveLength(1);
    const again = await fetchActivityFeed(rpc, () => undefined, "T1", state);
    expect(again).toBe(first);
    expect(rpc.calls).toEqual(["listComments", "listAttachments", "listCommentThreads", "commentsRevision"]);
  });

  it("reloads on a new token and on a forced load, and drops the snapshot when a forced load fails", async () => {
    const state = freshState();
    let token = "c1";
    let failAttachments = false;
    const rpc = fakeRpc({
      listComments: () => ({ comments: [stored(`body ${token}`)], revision: token }),
      listAttachments: () => { if (failAttachments) throw new Error("down"); return { attachments: [], revision: "a1" }; },
      listCommentThreads: () => threads("Worker"),
      commentsRevision: () => ({ revision: `${token}|a1` }),
    });
    await fetchActivityFeed(rpc, () => undefined, "T1", state);
    token = "c2";
    expect((await fetchActivityFeed(rpc, () => undefined, "T1", state))[0]!.comment.body).toBe("body c2");
    state.force = true;
    failAttachments = true;
    await expect(fetchActivityFeed(rpc, () => undefined, "T1", state)).rejects.toThrow("down");
    expect(state.cache).toBeNull();
    failAttachments = false;
    expect((await fetchActivityFeed(rpc, () => undefined, "T1", state))[0]!.comment.body).toBe("body c2");
  });

  it("retries only the metadata while it is incomplete", async () => {
    const state = freshState();
    let complete = false;
    const rpc = fakeRpc({
      listComments: () => ({ comments: [stored("one")], revision: "c1" }),
      listAttachments: () => ({ attachments: [], revision: "a1" }),
      listCommentThreads: () => ({ ...threads("Worker"), threads: complete ? threads("Worker").threads : [], complete }),
      commentsRevision: () => ({ revision: "c1|a1" }),
    });
    expect((await fetchActivityFeed(rpc, () => undefined, "T1", state))[0]!.comment.threadTitle).toBeNull();
    complete = true;
    expect((await fetchActivityFeed(rpc, () => undefined, "T1", state))[0]!.comment.threadTitle).toBe("Worker");
    expect(rpc.calls).toEqual(["listComments", "listAttachments", "listCommentThreads", "commentsRevision", "listCommentThreads"]);
  });

  it("does not let an older load restore a snapshot a newer load replaced", async () => {
    const state = freshState();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let generation = 0;
    const rpc = fakeRpc({
      listComments: () => ({ comments: [stored(`body ${generation}`)], revision: `c${generation}` }),
      listAttachments: () => ({ attachments: [], revision: "a1" }),
      listCommentThreads: async () => { if (generation === 1) await gate; return threads("Worker"); },
      commentsRevision: () => ({ revision: `c${generation}|a1` }),
    });
    generation = 1;
    const older = fetchActivityFeed(rpc, () => undefined, "T1", state); // stalls on its metadata
    await vi.waitFor(() => expect(rpc.calls).toContain("listCommentThreads"));
    generation = 2;
    state.force = true;
    await fetchActivityFeed(rpc, () => undefined, "T1", state);
    release();
    await older;
    expect(state.cache?.token).toBe("c2|a1");
    expect(state.cache?.entries[0]!.comment.body).toBe("body 2");
  });
});


describe("DoD system journal", () => {
  it.each(["evidence", "reason"])("keeps a long %s and its timestamp readable", (kind) => {
    const evidence = `https://example.com/${"run".repeat(100)}`;
    const body = `Definition of done ${kind === "evidence" ? "checked" : "unchecked"} by @thread:thr_example: item id ${"text".repeat(100)}; ${kind}: ${evidence}`;
    const createdAt = "2026-07-15T00:00:00.000Z";
    const { container } = render(<SystemEvent comment={{ ...comment("system"), body, createdAt }} nowMs={Date.parse(createdAt) + 60000} />);
    expect(container.textContent).toContain(evidence);
    expect(container.querySelector(".truncate")).toBeNull();
    expect(container.querySelector("time")?.getAttribute("datetime")).toBe(createdAt);
  });
});

describe("system event presentation", () => {
  it.each([
    "Definition of done add by You: item 2 itemid \"Second\"",
    "Dependency added by You",
  ])("uses muted text and a relative timestamp for %s", (body) => {
    const createdAt = "2026-07-15T00:00:00.000Z";
    const { container } = render(<SystemEvent comment={{ ...comment("system"), body, createdAt }} nowMs={Date.parse(createdAt) + 360000} />);
    const row = container.querySelector("[data-comment-id]")!;
    expect(row.className).toContain("text-xs");
    expect(row.className).toContain("text-muted-foreground");
    expect(row.querySelector(".font-medium")).toBeNull();
    const time = row.querySelector("time")!;
    expect(time.textContent).toBe("6m ago");
    expect(time.title).toBe(new Date(createdAt).toLocaleString());
    expect(time.parentElement?.className).not.toContain("text-muted-foreground/70");
    if (body.startsWith("Definition")) expect(screen.getByText("Second").parentElement?.className).toContain("text-foreground");
  });
});

describe("short system notes", () => {
  const row = (body: string, authorName = "You") => render(<SystemEvent comment={{ ...comment("system"), authorName, body }} nowMs={Date.parse("2026-07-15T00:01:00.000Z")} />);

  it("opens the text of a smoke test in place", () => {
    row("Smoke test for check 01ABC rev 1: PASS: opened the screen.");
    expect(screen.queryByText("PASS: opened the screen.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "details" }));
    expect(screen.getByText("PASS: opened the screen.")).toBeTruthy();
  });

  it("shows a session by its title, and an unavailable one without its id", async () => {
    const { container } = row("Definition of done add by @thread:thr_known: item 2 itemid \"Second\"", "@thread:thr_known");
    expect(await screen.findByRole("button", { name: "Example manager" })).toBeTruthy();
    expect(container.textContent).not.toContain("thr_");
    cleanup();
    const missing = row("Thread attached · thr_missing");
    await waitFor(() => expect(sdk.threads.list).toHaveBeenCalledWith(expect.objectContaining({ threadIds: ["thr_missing"] })));
    expect(missing.container.textContent).toContain("Thread attached · a session");
    expect(missing.container.textContent).not.toContain("thr_");
  });
});
