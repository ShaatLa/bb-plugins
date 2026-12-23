import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, fixtures } from "./fixture";
import { SCHEDULES_REMOVED } from "./store";

afterEach(async () => { delete process.env.BB_THREAD_ID; vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("the removed schedule commands", () => {
  it.each([
    ["schedule", "EXA-1"],
    ["schedule", "EXA-1", "--at", "+1h", "--gate", "--", "--card", "EXA-1"],
    ["schedule", "show", "EXA-1"],
    ["schedule", "change", "EXA-1", "--at", "+1h"],
    ["schedule", "cancel", "EXA-1", "--reason", "later"],
    ["schedule", "resolve", "EXA-1", "--launched", "thr_example"],
    ["schedule", "log", "--project", "EXA"],
    ["schedule", "--help"],
    ["help", "schedule"],
  ])("`%s %s …` refuses with a pointer to bb automations and the resolve form", async (...argv) => {
    const f = fixture();
    const result = await f.run(argv);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(SCHEDULES_REMOVED);
    expect(result.stderr).toContain("bb work-board start KEY --launched <thread> | --not-launched");
    expect(result.stderr).toContain("--stopped <thread>");
    expect(result.stderr).not.toMatch(/unknown option/i);
    expect(f.world.starts).toEqual([]);
  });

  it.each(["--start-at=+1h", "--start-at", "--start-gate", "--start-preset", "--start-agent", "--start-reasoning", "--start-permission", "--start-brief-file"])("`create %s` refuses and creates no card", async (flag) => {
    const f = fixture();
    const before = (await f.run(["list", "--json"])).stdout;
    const made = await f.run(["create", "--project", f.tracker.prefix, "--title", "Night job", flag, ...(flag.includes("=") ? [] : ["value"])]);
    expect(made.exitCode).not.toBe(0);
    expect(made.stderr).toContain(SCHEDULES_REMOVED);
    expect((await f.run(["list", "--json"])).stdout).toBe(before);
  });

  it("creates a card whose value merely starts with --start-", async () => {
    const f = fixture();
    const made = await f.run(["create", "--project", f.tracker.prefix, "--title", "Document the server flag", "--description", "--start-server"]);
    expect(made.stderr).toBe("");
    expect(made.exitCode).toBe(0);
    expect((await f.run(["list", "--json"])).stdout).toContain("Document the server flag");
  });

  it("leaves a title or a builder argument that only looks like it alone", async () => {
    const f = fixture();
    const made = await f.run(["create", "--project", f.tracker.prefix, "--title", "schedule the night job"]);
    expect(made.exitCode).toBe(0);
    expect((await f.run(["start", f.task.key, "--", "--start-at", "x"])).stderr).not.toContain(SCHEDULES_REMOVED);
    expect(f.world.starts.at(-1)!.args).toEqual(["--start-at", "x"]);
    expect((await f.run(["--help"])).stdout).not.toMatch(/^\s*schedule\b/m);
  });
});

describe("start", () => {
  it("takes --agent provider/model with reasoning and permission, and shows the agent", async () => {
    const f = fixture();
    f.world.installed = false;
    const at = ["start", f.task.key];
    expect((await f.run([...at, "--agent", "gpt-5"])).stderr).toContain("provider/model");
    expect((await f.run([...at, "--reasoning", "high"])).stderr).toContain("--agent");
    expect((await f.run([...at, "--brief-file", "brief.md"])).stderr).toContain("--brief-file applies to an --agent launch");
    expect((await f.run([...at, "--agent", "codex/gpt-5", "--permission", "root"])).stderr).toContain("accept-edits, auto or full");
    expect((await f.run([...at, "--agent", "codex/gpt-5", "--", "--card", "x"])).stderr).toContain("not to --agent");
    expect((await f.run([...at, "--agent", "codex/other-model"])).stderr).toContain("model_unknown");
    expect(f.start()).toBeUndefined();
    const started = await f.run([...at, "--agent", "codex/gpt-5", "--reasoning", "high", "--permission", "full", "--json"]);
    expect(started.exitCode).toBe(0);
    expect(JSON.parse(started.stdout).scheduledStart).toMatchObject({ mode: "preset", state: "launched", agent: { providerId: "codex", model: "gpt-5", reasoningLevel: "high", permissionMode: "full" } });
    expect((await f.run(["show", f.task.key])).stdout).toContain("agent codex/gpt-5, high");
    expect(JSON.parse((await f.run(["show", f.task.key, "--json"])).stdout).scheduledStart).toMatchObject({ agent: { model: "gpt-5" } });
  });

  it("resolves an unknown launch with --launched or --not-launched", async () => {
    const f = fixture();
    f.unknownStart();
    expect((await f.run(["start", f.task.key, "--launched", "thr_found", "--not-launched"])).exitCode).not.toBe(0);
    expect((await f.run(["start", f.task.key, "--not-launched", "--resolve", "sent"])).exitCode).not.toBe(0);
    expect((await f.run(["start", f.task.key, "--not-launched", "--agent", "codex/gpt-5"])).stderr).toContain("no launch options apply");
    expect((await f.run(["start", f.task.key, "--stopped", "thr_found"])).stderr).toContain("automatic start");
    const refused = await f.run(["start", f.task.key, "--not-launched"], { BB_THREAD_ID: "thr_stranger" });
    expect(refused.stderr).toContain("Only the setter");
    const done = await f.run(["start", f.task.key, "--launched", "thr_found"], { BB_THREAD_ID: "thr_setter" });
    expect(done.exitCode).toBe(0);
    expect(done.stdout).toContain("Launched thr_found");

    const g = fixture();
    g.unknownStart();
    const none = await g.run(["start", g.task.key, "--not-launched", "--json"]);
    expect(none.exitCode).toBe(0);
    expect(JSON.parse(none.stdout).scheduledStart.state).toBe("canceled");
  });
});

describe("config set scheduledStartArgs", () => {
  const stored = async (f: ReturnType<typeof fixture>) => (await f.call("config.get", { projectId: f.tracker.id, key: "scheduledStartArgs" })).values.scheduledStartArgs;

  it("takes a value that starts with -- after `--`, quoted arguments kept whole", async () => {
    const f = fixture();
    const set = await f.run(["config", "set", "scheduledStartArgs", "--project", f.tracker.prefix, "--", "--card", "{key}", "--role", "impl", "--reason", "night run"]);
    expect(set.exitCode).toBe(0);
    expect(await stored(f)).toBe("--card {key} --role impl --reason 'night run'");
    expect((await f.run(["config", "get", "scheduledStartArgs", "--project", f.tracker.prefix, "--json"])).stdout).toContain("--role impl");
    // The stored text is what a bare start launches with.
    await f.run(["start", f.task.key]);
    expect(f.world.starts.at(-1)!.args).toEqual(["--card", f.task.key, "--role", "impl", "--reason", "night run"]);
  });

  it("still takes the value as a JSON string or plain text, and refuses the ambiguous forms", async () => {
    const f = fixture();
    expect((await f.run(["config", "set", "scheduledStartArgs", JSON.stringify("--card {key} --role check"), "--project", f.tracker.prefix])).exitCode).toBe(0);
    expect(await stored(f)).toBe("--card {key} --role check");
    expect((await f.run(["config", "set", "scheduledStartArgs", "plain {key}", "--project", f.tracker.prefix])).exitCode).toBe(0);
    expect(await stored(f)).toBe("plain {key}");
    expect((await f.run(["config", "set", "scheduledStartArgs", "x", "--project", f.tracker.prefix, "--", "--card"])).exitCode).not.toBe(0);
    expect((await f.run(["config", "set", "autoArchiveAfterDays", "--project", f.tracker.prefix, "--", "7"])).stderr).toContain("scheduledStartArgs only");
    expect((await f.run(["config", "set", "scheduledStartArgs", "--project", f.tracker.prefix])).stderr).toContain("missing the value");
    expect(await stored(f)).toBe("plain {key}");
  });

  it("explains both forms in the help", async () => {
    const f = fixture();
    const help = await f.run(["config", "set", "--help"]);
    expect(help.stdout).toContain("config set scheduledStartArgs --project EXA -- --card {key} --role impl");
    expect(help.stdout).toContain("JSON string");
  });
});
