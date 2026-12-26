import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { gitSyncService } from "./service";
import { GithubError } from "./github";
import { gitSyncConfigSchema, prSnapshotSchema } from "../shared/git-sync";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.harness.dispose())); });

const sha = "a".repeat(40);
const snapshot = (repository: string, number: number) => prSnapshotSchema.parse({
  repository, number, remoteId: `PR_${number}`, url: `https://github.com/${repository}/pull/${number}`, title: "Work", state: "open",
  headSha: sha, mergeSha: null, mergedAt: null, baseBranch: "trunk", updatedAt: "2026-10-25T12:00:00.000Z", observedAt: new Date().toISOString(),
  checks: [], requirementsKnown: false, ci: "no_checks", mergeState: "CLEAN", mergeable: true, review: null, unresolvedThreads: null, coverage: [],
});
const config = (extra: Record<string, unknown> = {}) => gitSyncConfigSchema.parse({ repositories: ["example/service"], ...extra });
const url = (number: number) => `https://github.com/example/service/pull/${number}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** A project that is enabled and has PR `held` linked; reads of a number in `gates` wait for its release. */
async function setup() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const store = createStore(host.bb);
  const gates = new Map<number, Promise<void>>();
  const failing = new Map<number, Error>();
  const client = {
    discover: vi.fn(async () => []),
    referenceText: vi.fn(async () => ""),
    snapshot: vi.fn(async (repository: string, number: number) => {
      await gates.get(number);
      const error = failing.get(number);
      if (error) throw error;
      return snapshot(repository, number);
    }),
  };
  const service = gitSyncService(host.bb, store, client);
  registerTasksApi(host.bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "ABC", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Work" });
  const link = (number: number) => service.handlers.linkPr({ taskId: task.id, url: url(number), role: "related", part: null });
  const state = async (number: number) => (await service.handlers.listPrLinks({ taskId: task.id })).links.find((entry) => entry.link.number === number)!;
  const gate = (number: number) => { let open!: () => void; gates.set(number, new Promise<void>((resolve) => { open = resolve; })); return () => { gates.delete(number); open(); }; };
  const reads = (number: number) => client.snapshot.mock.calls.filter(([, value]) => value === number).length;
  // Linked while disabled, so no pass starts on its own.
  await service.handlers.setGitSyncConfig({ projectId: project.id, config: config() });
  const enable = (extra: Record<string, unknown> = {}) => service.handlers.setGitSyncConfig({ projectId: project.id, config: config({ enabled: true, ...extra }) });
  return { ...host, store, project, task, service, client, link, state, gate, failing, reads, enable };
}

it("reads a relinked failed PR at priority, past its backoff, and clears its error and stale state", async () => {
  const f = await setup();
  await f.link(42);
  f.failing.set(42, new GithubError(503, "GitHub request failed (HTTP 503)"));
  await f.enable();
  await f.service.syncProject(f.project.id);
  expect(await f.state(42)).toMatchObject({ error: expect.any(String), stale: true });
  f.failing.delete(42);
  await f.service.syncProject(f.project.id);
  expect(f.reads(42)).toBe(1); // the 5 minute backoff still holds for an ordinary pass
  await f.link(42);
  await vi.waitFor(async () => expect(await f.state(42)).toMatchObject({ error: null, stale: false }));
  expect(f.reads(42)).toBe(2);
});

it("leaves a link made during a pass for one follow-up pass that reads it", async () => {
  const f = await setup();
  await f.link(41);
  await f.enable();
  const release = f.gate(41);
  const first = f.service.syncProject(f.project.id);
  await vi.waitFor(() => expect(f.reads(41)).toBe(1));
  await f.link(42);
  expect(f.reads(42)).toBe(0);
  release();
  await first;
  await vi.waitFor(async () => expect(await f.state(42)).toMatchObject({ error: null, stale: false }));
  expect(f.reads(42)).toBe(1);
});

it("drops a request whose link was unlinked, or whose project was disabled, without a read", async () => {
  const f = await setup();
  await f.link(41);
  await f.enable();
  const release = f.gate(41);
  const first = f.service.syncProject(f.project.id);
  await vi.waitFor(() => expect(f.reads(41)).toBe(1));
  await f.link(42);
  await f.service.handlers.unlinkPr({ taskId: f.task.id, url: url(42) });
  release();
  await first;
  await settle();
  expect(f.reads(42)).toBe(0);
  const before = f.reads(41);
  const again = f.gate(41);
  const second = f.service.syncProject(f.project.id, true);
  // The forced pass is inside its own read, so the link below comes after it chose what to read.
  await vi.waitFor(() => expect(f.reads(41)).toBe(before + 1));
  await f.link(43);
  await f.service.handlers.setGitSyncConfig({ projectId: f.project.id, config: config() });
  again();
  await second;
  await settle();
  expect(f.reads(43)).toBe(0);
});

it("expedites a request for one pass only, even when its read fails, and keeps a request made during that pass", async () => {
  const f = await setup();
  await f.link(41);
  await f.enable();
  const release = f.gate(41);
  const first = f.service.syncProject(f.project.id);
  await vi.waitFor(() => expect(f.reads(41)).toBe(1));
  await f.link(42);
  f.failing.set(42, new GithubError(503, "GitHub request failed (HTTP 503)"));
  const releaseFollowUp = f.gate(42);
  release();
  await first;
  await vi.waitFor(() => expect(f.reads(42)).toBe(1));
  await f.link(43); // arrives during the follow-up pass
  releaseFollowUp();
  await vi.waitFor(() => expect(f.reads(43)).toBe(1));
  await settle();
  expect(f.reads(42)).toBe(1); // its failed read is left to ordinary backoff, not requested again
  expect(f.reads(43)).toBe(1);
  await f.service.syncProject(f.project.id);
  expect(f.reads(42)).toBe(1);
});

it("logs the cause of a failed read once per failure streak", async () => {
  const f = await setup();
  await f.link(42);
  await f.enable();
  const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" });
  f.failing.set(42, new Error("fetch failed", { cause }));
  const lines = () => f.harness.logEntries.filter((entry) => entry.level === "warn" && entry.message.includes("fetch failed: getaddrinfo ENOTFOUND api.github.com"));
  await f.service.syncProject(f.project.id, true);
  await f.service.syncProject(f.project.id, true);
  expect(lines()).toHaveLength(1);
  expect(lines()[0]!.message).toContain("example/service#42");
  expect(await f.state(42)).toMatchObject({ error: "example/service: GitHub synchronization unavailable; retry later" });
  f.failing.delete(42);
  await f.service.syncProject(f.project.id, true);
  f.failing.set(42, new Error("fetch failed", { cause }));
  await f.service.syncProject(f.project.id, true);
  expect(lines()).toHaveLength(2);
});
