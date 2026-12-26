import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { idSchema } from "../shared/contract";
import { archiveProjectSchema, jsonText, type ArchiveTask } from "./contract";

export const PAGED_ARCHIVE_VERSION = 40;
export const TASK_MAX_BYTES = 1024 * 1024;
export const PLAN_TASK_MAX_BYTES = 8 * TASK_MAX_BYTES;
const MAX_RECORD_BYTES = 32 * TASK_MAX_BYTES;
const MAX_PARTS = 33;
export const PAGE_DIRECTORY = "task-pages";

export const pagedManifestSchema = archiveProjectSchema.extend({
  version: z.literal(PAGED_ARCHIVE_VERSION),
  recordVersion: archiveProjectSchema.shape.version,
});

const pointerSchema = z.object({
  layout: z.literal("paged-task.v1"),
  taskId: idSchema,
  bytes: z.number().int().positive().max(MAX_RECORD_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  partCount: z.number().int().min(1).max(MAX_PARTS),
}).strict();
type PagePointer = z.infer<typeof pointerSchema>;

export const partPath = (id: string, part: number) => `${PAGE_DIRECTORY}/${id}/${part}.part`;

export function ordinaryBytes(record: ArchiveTask): number {
  const { plan, planNotes: _notes, planReviews: _reviews, contextPacks: _packs, ...rest } = record;
  return Buffer.byteLength(jsonText(plan || _packs !== undefined ? rest : record));
}

export function recordSizes(record: ArchiveTask, wholeBytes: number) {
  return {
    wholeBytes,
    wholeLimit: record.plan || record.contextPacks !== undefined ? PLAN_TASK_MAX_BYTES : TASK_MAX_BYTES,
    ordinaryBytes: record.plan || record.contextPacks !== undefined ? ordinaryBytes(record) : wholeBytes,
    ordinaryLimit: TASK_MAX_BYTES,
  };
}

export function exceedsTaskLimits(sizes: ReturnType<typeof recordSizes>) {
  return sizes.ordinaryBytes > sizes.ordinaryLimit || sizes.wholeBytes > sizes.wholeLimit;
}

export function pageTask(taskId: string, bytes: Buffer) {
  if (bytes.length > MAX_RECORD_BYTES) {
    throw new Error(`Task ${taskId} is ${bytes.length} bytes and exceeds the paged archive limit of ${MAX_RECORD_BYTES} bytes`);
  }
  const parts: Buffer[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + TASK_MAX_BYTES, bytes.length);
    // A continuation byte cannot be the first byte of a page.
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end));
    start = end;
  }
  const pointer = pointerSchema.parse({
    layout: "paged-task.v1",
    taskId,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    partCount: parts.length,
  });
  return { pointer, parts };
}

export async function readPages(id: string, text: string, value: unknown, read: (path: string) => Promise<Buffer>) {
  const checked = pointerSchema.safeParse(value);
  // All five valid fields are flat and their values contain no colons. Extra delimiters mean duplicate keys.
  if (!checked.success || checked.data.taskId !== id || Buffer.byteLength(text) > TASK_MAX_BYTES ||
      (text.match(/:/g)?.length ?? 0) !== 5) {
    throw new Error(`Invalid page pointer for task ${id} (limit: ${MAX_RECORD_BYTES} bytes and ${MAX_PARTS} parts)`);
  }
  const pointer: PagePointer = checked.data;
  if (pointer.bytes < pointer.partCount || pointer.bytes > pointer.partCount * TASK_MAX_BYTES) {
    throw new Error(`Inconsistent page count and byte length for task ${id}`);
  }
  const bytes = Buffer.alloc(pointer.bytes);
  const hash = createHash("sha256");
  let offset = 0;
  let previousBytes = TASK_MAX_BYTES;
  for (let part = 1; part <= pointer.partCount; part++) {
    const data = await read(partPath(id, part));
    const remaining = bytes.length - offset;
    if (data.length === 0 || data.length > TASK_MAX_BYTES || data.length > remaining || !isUtf8(data)) {
      throw new Error(`Invalid archive page ${part} for task ${id}`);
    }
    const first = data[0]!;
    const firstCharacterBytes = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    if (previousBytes + firstCharacterBytes <= TASK_MAX_BYTES) {
      throw new Error(`Archive page ${part - 1} is not filled to its UTF-8 boundary for task ${id}`);
    }
    previousBytes = data.length;
    data.copy(bytes, offset);
    offset += data.length;
    hash.update(data);
  }
  if (offset !== bytes.length || hash.digest("hex") !== pointer.sha256) {
    throw new Error(`Archive page byte count or SHA-256 mismatch for task ${id}`);
  }
  return { text: bytes.toString("utf8"), partCount: pointer.partCount };
}
