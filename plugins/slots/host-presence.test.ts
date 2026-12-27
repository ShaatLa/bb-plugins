import { beforeEach, expect, it, vi } from "vitest";

// What `statfs` and the memory probe answer in one case; every other system command prints nothing useful.
const machine = vi.hoisted(() => ({ statfs: vi.fn(), memory: vi.fn(async () => "System-wide memory free percentage: 50%") }));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), platform: () => "darwin", loadavg: () => [2, 2, 2] }));
vi.mock("node:fs/promises", async original => ({ ...await original<typeof import("node:fs/promises")>(), statfs: machine.statfs }));
vi.mock("node:child_process", async original => {
  const run = async (file: string) => ({ stdout: file.endsWith("memory_pressure") ? await machine.memory() : "", stderr: "" });
  const execFile = Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: run });
  return { ...await original<typeof import("node:child_process")>(), execFile };
});

const host = (await import("./host.js")).default as unknown as { handlers: { presence(input: object): Promise<Record<string, unknown>> } };
const { metrics } = await import("./runtime.js");
const fail = (code: string) => Object.assign(new Error(code), { code });

beforeEach(() => {
  machine.statfs.mockReset().mockResolvedValue({ bavail: 100, bsize: 4096 });
  machine.memory.mockReset().mockResolvedValue("System-wide memory free percentage: 50%");
});

it("measures the disk once per presence reading", async () => {
  expect(await host.handlers.presence({})).toMatchObject({ memFreePct: 50, load1: 2, diskFreeBytes: 409_600 });
  expect(machine.statfs).toHaveBeenCalledTimes(1);
});

it("walks to the parent once when the folder is missing", async () => {
  machine.statfs.mockRejectedValueOnce(fail("ENOENT"));
  expect(await host.handlers.presence({})).toMatchObject({ diskFreeBytes: 409_600 });
  expect(machine.statfs).toHaveBeenCalledTimes(2);
});

it("keeps the disk reading when memory fails, and memory and load when the disk fails", async () => {
  machine.memory.mockRejectedValueOnce(new Error("no answer"));
  expect(await host.handlers.presence({})).toMatchObject({ memFreePct: null, load1: null, diskFreeBytes: 409_600 });
  machine.statfs.mockRejectedValueOnce(fail("EIO"));
  expect(await host.handlers.presence({})).toMatchObject({ memFreePct: 50, load1: 2, diskFreeBytes: null });
});

it("still answers a direct metrics call with the disk", async () => {
  expect(await metrics()).toEqual({ memFreePct: 50, load1: 2, diskFreeBytes: 409_600 });
  expect(machine.statfs).toHaveBeenCalledTimes(1);
});
