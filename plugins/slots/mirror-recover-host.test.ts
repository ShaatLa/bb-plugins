import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REAP_PERL } from "./reap-script.js";
import { RECOVER_STDOUT_MAX, mirrorRecover, runRecover, type RecoverRun } from "./mirror-recover.js";
import { RECOVER_TIMEOUT_TEXT, mirrorRecoverInputSchema, recoverHelperMs, recoverHostCallMs, recoverServerMs } from "./mirror-recover-schema.js";
import { slotsHostContract } from "./host-contract.js";
import { inputs, rpcContract } from "./schemas.js";

const here = (f: string) => readFile(join(import.meta.dirname, f), "utf8");
const KEY = "0123456789abcdef";
const run = (stdout: string, over: Partial<Awaited<ReturnType<RecoverRun>>> = {}): RecoverRun => async () => ({ code: 0, stdout, timedOut: false, ...over });

describe("the host method", () => {
  it("passes the helper the mode and the key and nothing else, with the helper deadline of the mode", async () => {
    const seen: [string[], number][] = [];
    const spy: RecoverRun = async (args, ms) => { seen.push([args, ms]); return { code: 0, stdout: JSON.stringify({ result: "list", total: 0, markers: [] }), timedOut: false }; };
    await mirrorRecover({ mode: "list" }, spy); await mirrorRecover({ mode: "plan", key: KEY }, spy); await mirrorRecover({ mode: "apply", key: `${KEY}-git` }, spy);
    expect(seen).toEqual([[["list"], 60_000], [["plan", KEY], 60_000], [["apply", `${KEY}-git`], 600_000]]);
  });
  it("never runs the helper for a request that is not strictly valid", async () => {
    let ran = 0; const spy: RecoverRun = async () => { ran++; return { code: 0, stdout: "", timedOut: false }; };
    for (const bad of [{ mode: "apply" }, { mode: "list", key: KEY }, { mode: "apply", key: "x; rm -rf /" }, { mode: "other" }, { mode: "list", extra: 1 }]) {
      expect(await mirrorRecover(bad as never, spy)).toMatchObject({ result: "refused", code: "helper-failed" });
      expect(mirrorRecoverInputSchema.safeParse(bad).success).toBe(false);
    }
    expect(ran).toBe(0);
  });
  it("turns a timeout into the partial-folder words for apply and a plain one for the read-only modes, and bad answers into helper-failed", async () => {
    expect(await mirrorRecover({ mode: "apply", key: KEY }, run("", { code: null, timedOut: true }))).toEqual({ result: "refused", code: "timeout", detail: RECOVER_TIMEOUT_TEXT, backup: null });
    expect(RECOVER_TIMEOUT_TEXT).toContain("`PARTIAL`"); expect(RECOVER_TIMEOUT_TEXT).toContain("markers may be partly removed"); expect(RECOVER_TIMEOUT_TEXT).toContain("dry run (plan) and then the command again");
    expect(await mirrorRecover({ mode: "plan", key: KEY }, run("", { code: null, timedOut: true }))).toMatchObject({ code: "timeout", detail: "timed out; nothing was changed; run again" });
    for (const [name, r] of [["exit 1", run("", { code: 1 })], ["not json", run("nope")], ["unknown shape", run('{"result":"list"}')], ["unknown field", run('{"result":"refused","code":"busy","detail":"x","backup":null,"x":1}')],
      ["unknown code", run('{"result":"refused","code":"nope","detail":"x","backup":null}')], ["throws", async () => { throw new Error("boom"); }]] as const) {
      expect(await mirrorRecover({ mode: "list" }, r), name).toMatchObject({ result: "refused", code: "helper-failed" });
    }
  });
  it("nests the deadlines so the innermost fires first", () => {
    for (const mode of ["list", "plan", "apply"] as const) {
      expect(recoverHostCallMs(mode)).toBe(recoverHelperMs(mode) + 5_000); expect(recoverServerMs(mode)).toBe(recoverHostCallMs(mode) + 10_000);
      expect(recoverHelperMs(mode)).toBeLessThan(recoverHostCallMs(mode)); expect(recoverHostCallMs(mode)).toBeLessThan(recoverServerMs(mode));
    }
    expect([recoverHelperMs("list"), recoverHelperMs("plan"), recoverHelperMs("apply")]).toEqual([60_000, 60_000, 600_000]);
    expect(RECOVER_STDOUT_MAX).toBe(64 * 1024);
  });
  it("runs the real helper on this machine's home, kills it at the deadline and reports it", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-recover-host-"))); const saved = process.env.HOME; process.env.HOME = dir;
    try {
      await mkdir(join(dir, ".bb-slots", "work"), { recursive: true });
      const ok = await runRecover(["list"], 30_000); expect(ok).toMatchObject({ code: 0, timedOut: false }); expect(JSON.parse(ok.stdout)).toEqual({ markers: [], result: "list", total: 0 });
      expect(await runRecover(["list"], 1)).toMatchObject({ code: null, timedOut: true });
      expect(await runRecover(["bogus"], 30_000)).toMatchObject({ timedOut: false }); expect((await runRecover(["bogus"], 30_000)).code).not.toBe(0);
    } finally { process.env.HOME = saved; await rm(dir, { recursive: true, force: true }); }
  });
});

describe("the contract", () => {
  it("has the strict host method and the CLI-only RPC", () => {
    expect(Object.keys(slotsHostContract)).toContain("mirrorRecover");
    expect(Object.keys(rpcContract)).toContain("mirrorRecover");
    expect(inputs.mirrorRecover.safeParse({ hostId: "h", mode: "apply", key: KEY }).success).toBe(true);
    expect(inputs.mirrorRecover.safeParse({ hostId: "h", mode: "apply", key: KEY, force: true }).success).toBe(false);
  });
});

describe("the bundled helper and the documents", () => {
  it("carries the recover mode, byte for byte the runner's helper", async () => {
    const wrapper = await here("slots-run.sh");
    expect(REAP_PERL).toBe(wrapper.match(/^PL='\n([\s\S]*?)\n'$/m)![1]); expect(REAP_PERL).toContain('if ($mode eq "recover")');
    expect(REAP_PERL).not.toContain("'");   // it travels inside a single-quoted shell block
  });
  it("still fits the terminal limits with the recover mode: the helper is sent on every remote run", async () => {
    const wrapper = await here("slots-run.sh");
    const num = (name: string) => Number(new RegExp(`^${name}=(\\d+)$`, "m").exec(wrapper)![1]);
    const chunk = num("CHUNK_CHARS"), argMax = num("TERMINAL_ARG_MAX"), argsMax = num("TERMINAL_ARGS_MAX");
    const runner = wrapper.match(/^RUNNER='\n([\s\S]*?)\n'$/m)![1]!;
    const chunks = (text: string) => Math.ceil(Buffer.from(text).toString("base64").length / chunk);
    expect(chunk).toBeLessThanOrEqual(argMax); expect(argsMax).toBe(256); expect(argMax).toBe(10_000);
    // 4 + 4 loader and sums, the chunks, 18 fixed runner arguments (as terminal_command_fits counts), and room for 60 arguments of the command
    expect(4 + 4 + chunks(runner) + chunks(REAP_PERL) + 18 + 60).toBeLessThanOrEqual(argsMax);
  });
  it("is named by the README, the Slots skill and the mirror-unreturned refusal; no sentence is left that says the command is only planned", async () => {
    const [readme, skill, wrapper] = await Promise.all([here("README.md"), here("skills/slots/SKILL.md"), here("slots-run.sh")]);
    for (const [name, text] of [["README", readme], ["skill", skill]] as const) {
      expect(text, name).toContain("bb slots mirror recover --host <machine> --worktree <path> --dry-run"); expect(text, name).not.toMatch(/recovery command is planned/);
    }
    expect(readme).toContain("Recovering an unreturned mirror"); expect(readme).toContain("~/.bb-slots/recovery"); expect(readme).toContain("Residual risk");
    expect(readme).toMatch(/Nothing under `~\/\.bb-slots\/recovery` is ever cleaned/);
    const refusal = wrapper.split("\n").find(l => l.includes("an earlier run left files only in the mirror on that machine"))!;
    expect(refusal).toContain("bb slots mirror recover --host $host --worktree"); expect(refusal).toContain("--dry-run"); expect(refusal).toContain("without --dry-run"); expect(refusal).not.toContain("ask the Slots operator");
  });
  it("never offers a recovery in parts, and says in the README what a timeout or a kill between removals leaves", async () => {
    const [readme, skill, render] = await Promise.all([here("README.md"), here("skills/slots/SKILL.md"), here("mirror-recover-render.ts")]);
    for (const text of [readme, skill, render]) expect(text).not.toMatch(/or in parts/);
    expect(readme).toContain("`timeout-risk`"); expect(readme).toContain("`too-many-markers`"); expect(readme).toContain("markers may be partly removed"); expect(readme).toContain("every marker that is gone has a verified backup");
  });
  it("keeps the runner's own marker and refusal wording, which the wrapper classifies, unchanged", async () => {
    const wrapper = await here("slots-run.sh");
    expect(wrapper).toContain('*"an earlier run from this worktree on this machine left files that exist only in the mirror "*) printf mirror-unreturned ;;');
  });
});
