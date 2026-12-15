import { describe, expect, it, vi } from "vitest";
import { diskFreeBytes } from "./runtime.js";
import { rawPresenceSchema } from "./presence.js";

describe("disk reading", () => {
  it("falls back through missing store directories to the home volume", async () => {
    const read = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOENT" }))
      .mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOENT" }))
      .mockResolvedValueOnce({ bavail: 12, bsize: 4096 });
    expect(await diskFreeBytes("/example", read)).toBe(49152);
    expect(read.mock.calls.map(([p]) => p)).toEqual(["/example/.bb-slots/work", "/example/.bb-slots", "/example"]);
  });
  it("returns unknown on a failed or unsafe reading", async () => {
    expect(await diskFreeBytes("/example", async () => { throw new Error("failed"); })).toBeNull();
    expect(await diskFreeBytes("/example", async () => ({ bavail: Number.MAX_SAFE_INTEGER, bsize: 4096 }))).toBeNull();
  });
  it("accepts old hosts without disk data and rejects invalid values", () => {
    const raw = { idleSeconds: null, displayAsleep: null, media: null, memFreePct: null, load1: null, cores: 1 };
    expect(rawPresenceSchema.safeParse(raw).success).toBe(true);
    expect(rawPresenceSchema.safeParse({ ...raw, diskFreeBytes: 123 }).success).toBe(true);
    expect(rawPresenceSchema.safeParse({ ...raw, diskFreeBytes: -1 }).success).toBe(false);
  });
});
