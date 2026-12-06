import { isUtf8 } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { jsonText, type ArchiveTask } from "./contract";
import { exceedsTaskLimits, pageTask, readPages, recordSizes, PLAN_TASK_MAX_BYTES, TASK_MAX_BYTES } from "./paging";

const taskId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("archive page bounds", () => {
  it("uses the legacy whole and ordinary size ceilings for unpaged records", () => {
    const noPlan = { plan: null } as ArchiveTask;
    const withPlan = { ...noPlan, comments: [], plan: {} } as unknown as ArchiveTask;
    for (const delta of [-1, 0, 1]) {
      expect(exceedsTaskLimits(recordSizes(noPlan, TASK_MAX_BYTES + delta))).toBe(delta > 0);
      expect(exceedsTaskLimits(recordSizes(withPlan, PLAN_TASK_MAX_BYTES + delta))).toBe(delta > 0);
      const ordinary = { ...withPlan, comments: [" ".repeat(TASK_MAX_BYTES - Buffer.byteLength(jsonText({ comments: [""] })) + delta)] } as unknown as ArchiveTask;
      const sizes = recordSizes(ordinary, TASK_MAX_BYTES + 100);
      expect(sizes.ordinaryBytes).toBe(TASK_MAX_BYTES + delta);
      expect(exceedsTaskLimits(sizes)).toBe(delta > 0);
    }
  });

  it("round trips 32 MiB over 33 UTF-8 pages and rejects either overflow before reading pages", async () => {
    const length = 32 * TASK_MAX_BYTES;
    const bytes = Buffer.alloc(length, " ");
    Buffer.from("é").copy(bytes, TASK_MAX_BYTES - 1);
    const { pointer, parts } = pageTask(taskId, bytes);
    expect(pointer).toMatchObject({ bytes: length, partCount: 33 });
    expect(parts.every(part => part.length <= TASK_MAX_BYTES && isUtf8(part))).toBe(true);
    expect(parts[0]).toHaveLength(TASK_MAX_BYTES - 1);
    const read = vi.fn(async (path: string) => parts[Number(path.split("/").at(-1)?.split(".")[0]) - 1]!);
    const result = await readPages(taskId, jsonText(pointer), pointer, read);
    expect(Buffer.byteLength(result.text)).toBe(length);
    expect(Buffer.from(result.text).equals(bytes)).toBe(true);
    expect(read).toHaveBeenCalledTimes(33);
    read.mockClear();
    for (const invalid of [{ ...pointer, bytes: length + 1 }, { ...pointer, partCount: 34 }]) {
      await expect(readPages(taskId, jsonText(invalid), invalid, read)).rejects.toThrow(/Invalid page pointer/);
    }
    expect(read).not.toHaveBeenCalled();
    expect(() => pageTask(taskId, Buffer.alloc(length + 1))).toThrow(/exceeds the paged archive limit/);
  });
});
