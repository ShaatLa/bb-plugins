import { STAFFING_SUCCESSOR_ARCHIVE_VERSION, STAFFING_V2_ARCHIVE_VERSION } from "./staffing/archive";

/** v39 always carries staffing v2 history, so it reads with the plan-task limit and is size checked up front. A v41 archive is size checked only when its history has staffing v2 rounds (after all records are read); v1-only successor history keeps v38 sizes. */
const hasStaffingV2 = (records: Array<{ staffing?: { rounds: Array<{ protocol?: number }> } | null }>) => records.some(record => record.staffing?.rounds.some(round => round.protocol === 2));
import { dodOrdinaryBytes, normalizedArchiveTask, parseArchiveJson } from "./legacy-normalization";
import { journalProofId } from "./dod-replay";
import { protectBlob } from "../storage/active-blobs";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  publishCommentsChanged,
  publishProjectsChanged,
  publishTasksChanged,
  type TasksApiStore,
} from "../api";
import { publishThreadsChanged } from "../delegate";
import { readAttachmentContent } from "../attachments";
import { errorMessage } from "../shared/errors";
import {
  archiveProjectSchema,
  archiveTaskSchema,
  jsonText,
  validateArchive,
  type ArchiveTask,
  type ProjectArchive,
} from "./contract";
import type { Comment } from "../shared/contract";
import {
  archiveRecords,
  captureProject,
  restoreProject,
  sha256,
} from "./storage";

import {
  exceedsTaskLimits,
  ordinaryBytes,
  PAGE_DIRECTORY,
  PAGED_ARCHIVE_VERSION,
  pagedManifestSchema,
  pageTask,
  partPath,
  PLAN_TASK_MAX_BYTES,
  readPages,
  recordSizes,
  TASK_MAX_BYTES,
} from "./paging";

const exportsInProgress = new Set<string>();
const missing = (error: unknown) =>
  /\bENOENT\b|does not exist|not found/i.test(errorMessage(error));

const largerSizes = (a: ReturnType<typeof recordSizes>, b: ReturnType<typeof recordSizes>) => ({
  ...a, ordinaryBytes: Math.max(a.ordinaryBytes, b.ordinaryBytes), wholeBytes: Math.max(a.wholeBytes, b.wholeBytes),
});

function clientFiles(bb: BbPluginApi, hostId: string | undefined, retryExport = false) {
  const host = hostId ? { hostId } : {};
  async function call<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); } catch (error) {
      const cause = error instanceof TypeError && error.message === "fetch failed" ? error.cause : null;
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      if (!retryExport || typeof code !== "string" || !["UND_ERR_SOCKET", "ECONNRESET", "EPIPE", "ECONNABORTED"].includes(code)) throw error;
      return operation();
    }
  }
  return {
    async read(path: string, rootPath: string, limit?: number) {
      const file = await call(() => bb.sdk.files.read({ ...host, path, rootPath }));
      if (limit !== undefined && file.sizeBytes > limit) throw new Error(`Archive file exceeds ${limit} bytes: ${path}`);
      const bytes = Buffer.from(
        file.content,
        file.contentEncoding === "base64" ? "base64" : "utf8",
      );
      if (limit !== undefined && bytes.length > limit) throw new Error(`Archive file exceeds ${limit} bytes: ${path}`);
      return bytes;
    },
    async write(path: string, bytes: Buffer) {
      const result = await call(() => bb.sdk.files.write({
        ...host,
        path,
        content: bytes.toString("base64"),
        contentEncoding: "base64",
        createParents: true,
      }));
      if (result.outcome !== "written")
        throw new Error(`File write conflict: ${path}`);
    },
    async move(sourcePath: string, destinationPath: string) {
      await bb.sdk.files.move({ ...host, sourcePath, destinationPath });
    },
    async remove(path: string) {
      await bb.sdk.files.remove({ ...host, path, recursive: true });
    },
    async list(path: string) {
      return call(() => bb.sdk.files.listPaths({
        ...host,
        path,
        includeHidden: true,
        includeDirectories: true,
        includeFiles: true,
        excludeNames: [],
        limit: 10000,
      }));
    },
    async mkdir(path: string) {
      await call(() => bb.sdk.files.mkdir({ ...host, path, recursive: true }));
    },
  };
}

// Limit metadata I/O and drain failed batches before staging cleanup.
async function mapJson<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 4) {
    const batch = await Promise.allSettled(items.slice(i, i + 4).map(fn));
    const failure = batch.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    for (const result of batch) if (result.status === "fulfilled") results.push(result.value);
  }
  return results;
}

type ArchiveFiles = ReturnType<typeof clientFiles>;
type PagePaths = Map<string, "file" | "directory">;

async function readArchive(files: ArchiveFiles, root: string, retainedProofFor: (taskId: string) => ReadonlySet<string> = () => new Set()) {
  const header = parseArchiveJson((await files.read(join(root, "project.json"), root)).toString("utf8"));
  const paged = typeof header === "object" && header !== null && "version" in header && header.version === PAGED_ARCHIVE_VERSION;
  let manifest: ProjectArchive["manifest"];
  if (paged) {
    const { recordVersion, ...wrapper } = pagedManifestSchema.parse(header);
    manifest = { ...wrapper, version: recordVersion };
  } else {
    manifest = archiveProjectSchema.parse(header);
  }
  const pagePaths: PagePaths = new Map();
  const wholeBytes = new Map<string, number>();
  const rawSizes = new Map<string, ReturnType<typeof recordSizes>>();
  const sizeChecked = manifest.version === STAFFING_V2_ARCHIVE_VERSION;
  const readTask = async (id: string) => {
    const retainedProof = retainedProofFor(id);
    const bytes = await files.read(join(root, "tasks", `${id}.json`), root, paged || sizeChecked ? PLAN_TASK_MAX_BYTES : undefined);
    const text = bytes.toString("utf8");
    let rawText = text;
    let value = paged ? JSON.parse(text) as unknown : parseArchiveJson(text, manifest.version < 17, retainedProof);
    if (paged && value !== null && typeof value === "object" && "layout" in value) {
      const result = await readPages(id, text, value, async path => {
        try {
          return await files.read(join(root, path), root, TASK_MAX_BYTES);
        } catch (error) {
          if (missing(error)) throw new Error(`Missing archive page: ${path}`);
          throw error;
        }
      });
      rawText = result.text;
      pagePaths.set(PAGE_DIRECTORY, "directory");
      pagePaths.set(`${PAGE_DIRECTORY}/${id}`, "directory");
      for (let part = 1; part <= result.partCount; part++) pagePaths.set(partPath(id, part), "file");
      // The serialized task is already canonical. Normalize legacy links without reserializing the record.
      value = parseArchiveJson(result.text, manifest.version < 17, retainedProof);
    } else if (paged) {
      const record = archiveTaskSchema.parse(value);
      const projected = manifest.version >= 43 ? archiveTaskSchema.parse(parseArchiveJson(text, false, retainedProof)) : record;
      const projectedBytes = manifest.version >= 43 ? Buffer.byteLength(jsonText(projected)) : bytes.length;
      if (exceedsTaskLimits(largerSizes(recordSizes(record, bytes.length), recordSizes(projected, projectedBytes)))) throw new Error(`Unpaged archive task exceeds its size limit: ${id}`);
      value = parseArchiveJson(text, manifest.version < 17, retainedProof);
    }
    const record = archiveTaskSchema.parse(value);
    if (manifest.version >= 45 && record.contextPacks?.length && Buffer.byteLength(rawText) > PLAN_TASK_MAX_BYTES) throw new Error(`Context Pack whole record exceeds 8 MiB: ${id}`);
    const raw = manifest.version >= 43 ? archiveTaskSchema.parse(JSON.parse(rawText)) : undefined;
    if (record.definitionOfDone && Math.max(raw ? ordinaryBytes(raw) : 0, dodOrdinaryBytes(record)) > 2 * 1024 * 1024) throw new Error(`Definition of done ordinary record exceeds its size limit: ${id}`);
    if (!paged && sizeChecked && exceedsTaskLimits(recordSizes(record, bytes.length))) {
      throw new Error(`Archive v${manifest.version} task exceeds its size limit: ${id}`);
    }
    if ([STAFFING_SUCCESSOR_ARCHIVE_VERSION, 42, 43, 44, 45, 46, 47, 48].includes(manifest.version) && !paged) wholeBytes.set(id, bytes.length);
    if (raw && !paged) rawSizes.set(id, recordSizes(raw, bytes.length));
    if (record.task.id !== id) throw new Error(`Task ID does not match its filename: ${id}`);
    return record;
  };
  // Only one paged record is assembled at a time; ordinary archives keep their existing parallelism.
  let records: ArchiveTask[];
  if (paged) {
    records = [];
    for (const id of manifest.taskIds) records.push(await readTask(id));
    if (pagePaths.size === 0) throw new Error("Paged archive contains no paged records");
    const listing = await files.list(root);
    if (listing.truncated) throw new Error("Archive page listing was truncated");
    const unseen = new Map(pagePaths);
    for (const entry of listing.paths) {
      const path = relative(root, resolve(root, entry.path)).split(sep).join("/");
      if (path !== PAGE_DIRECTORY && !path.startsWith(`${PAGE_DIRECTORY}/`)) continue;
      if (unseen.get(path) !== entry.kind || !unseen.delete(path)) throw new Error(`Unexpected archive page path: ${path}`);
    }
    if (unseen.size) throw new Error(`Missing archive page path: ${unseen.keys().next().value}`);
  } else {
    records = await mapJson(manifest.taskIds, readTask);
    // The v41 size rule follows the data, so it is decided once the history is known, from the sizes already measured.
    if ([STAFFING_SUCCESSOR_ARCHIVE_VERSION, 42, 43, 44, 45, 46, 47, 48].includes(manifest.version) && hasStaffingV2(records)) {
      for (const record of records) {
        const bytes = manifest.version >= 43 ? Buffer.byteLength(jsonText(record)) : wholeBytes.get(record.task.id) ?? 0;
        const sizes = recordSizes(record, bytes);
        if (exceedsTaskLimits(manifest.version >= 43 ? largerSizes(sizes, rawSizes.get(record.task.id)!) : sizes)) {
          throw new Error(`Archive v${manifest.version} task exceeds its size limit: ${record.task.id}`);
        }
      }
    }
  }
  const archive = { manifest, records };
  validateArchive(archive);
  return { archive, pagePaths };
}

export async function readProjectArchive(
  bb: BbPluginApi,
  hostId: string | undefined,
  root: string,
): Promise<ProjectArchive> {
  return (await readArchive(clientFiles(bb, hostId), root)).archive;
}

function compactionReport(records: ArchiveTask[], omitted: Map<string, Comment[]>) {
  const cards = records.flatMap((record) => {
    const gone = omitted.get(record.task.id);
    if (!gone?.length) return [];
    const original = { ...record, comments: [...record.comments, ...gone].sort((a, b) => a.id.localeCompare(b.id)) };
    return [{ key: record.task.key, omitted: gone.length, ordinaryBytesBefore: ordinaryBytes(original), ordinaryBytesAfter: ordinaryBytes(record) }];
  });
  return { omitted: cards.reduce((n, card) => n + card.omitted, 0), cards };
}

export async function exportProject(
  bb: BbPluginApi,
  store: TasksApiStore,
  projectId: string,
  out: string,
  hostId?: string,
  options: { compactAutoPauseComments?: boolean; compactAgentComments?: boolean; compactReviewComments?: boolean; compactPlanVersions?: boolean; pageLargeTaskRecords?: boolean; taskRecordHeadroom?: boolean; staffingV2?: boolean } = {},
) {
  const key = `${hostId ?? "server"}:${out}`;
  if (exportsInProgress.has(key))
    throw new Error("An export to this directory is already running");
  exportsInProgress.add(key);
  const files = clientFiles(bb, hostId, true);
  const suffix = randomUUID();
  const staged = `${out}.staging-${suffix}`;
  const backup = `${out}.previous-${suffix}`;
  let movedPrevious = false;
  let promoted = false;
  try {
    let previous: Awaited<ReturnType<typeof readArchive>> | null = null;
    try {
      previous = await readArchive(files, out);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (previous && previous.archive.manifest.project.id !== projectId) {
      throw new Error("Export directory belongs to another project");
    }
    // A snapshot owns its directory; refuse to replace unrelated files or a Git repository.
    const allowed = new Set(
      previous
        ? [
            "project.json",
            "tasks",
            "attachments",
            ...previous.archive.manifest.taskIds.map((id) => `tasks/${id}.json`),
            ...previous.pagePaths.keys(),
            ...previous.archive.records.flatMap((r) =>
              r.attachments.map((a) => `attachments/${a.id}`),
            ),
          ]
        : [],
    );
    const checkDirectory = async () => {
      let entries;
      try {
        entries = await files.list(out);
      } catch (error) {
        if (missing(error)) return;
        throw error;
      }
      if (entries.truncated)
        throw new Error(
          "Export directory listing was truncated; refusing to replace it",
        );
      for (const entry of entries.paths) {
        const path = relative(out, resolve(out, entry.path))
          .split(sep)
          .join("/");
        if (!allowed.has(path))
          throw new Error(`Unmanaged file in export directory: ${path}`);
      }
    };
    await checkDirectory();
    const capture = captureProject(bb, store, projectId, options);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The flag follows the data, not the version: a v41 archive may carry only v1 staffing history.
    const staffingV2 = hasStaffingV2(capture.records);
    // Every v39 archive and every v41 archive with v2 rounds is size checked; a v1-only v41 chain keeps v38 sizes.
    const limited = staffingV2;
    if (staffingV2 && !options.staffingV2) {
      throw new Error("This tracker has staffing v2 history. Use --staffing-v2 after confirming the archive reader supports v39.");
    }
    await files.mkdir(staged);
    const records = await archiveRecords(store, capture, (id, bytes) =>
      files.write(join(staged, "attachments", id), bytes),
    );
    const archive = { manifest: capture.manifest, records };
    validateArchive(archive);
    const headroom: Array<ReturnType<typeof recordSizes> & {
      key: string; ordinaryRemaining: number; wholeRemaining: number;
      pageCount: number; largestPageBytes: number | null; pageRemaining: number | null;
    }> = [];
    let paged = false;
    const writeTask = async (record: ArchiveTask) => {
      const id = record.task.id;
      const path = join(staged, "tasks", `${id}.json`);
      const bytes = Buffer.from(jsonText(record));
      if (record.contextPacks?.length && bytes.length > PLAN_TASK_MAX_BYTES) throw new Error(`Context Pack whole record exceeds 8 MiB: ${record.task.key}`);
      if (record.definitionOfDone && dodOrdinaryBytes(record) > 2 * 1024 * 1024) throw new Error(`Definition of done ordinary record exceeds its size limit: ${record.task.key}`);
      if (!limited && !options.pageLargeTaskRecords && !options.taskRecordHeadroom) return files.write(path, bytes);
      const projected = capture.manifest.version >= 43 ? normalizedArchiveTask(record) : record;
      const projectedBytes = capture.manifest.version >= 43 ? Buffer.byteLength(jsonText(projected)) : bytes.length;
      const sizes = largerSizes(recordSizes(record, bytes.length), recordSizes(projected, projectedBytes));
      if (limited && exceedsTaskLimits(sizes) && !options.pageLargeTaskRecords) {
        throw new Error(`The v${capture.manifest.version} record for ${record.task.key} exceeds the task size limit. Use a reader that supports --page-large-task-records.`);
      }
      const pages = options.pageLargeTaskRecords && exceedsTaskLimits(sizes) ? pageTask(id, bytes) : null;
      if (pages) {
        paged = true;
        await files.write(path, Buffer.from(jsonText(pages.pointer)));
        for (const [index, part] of pages.parts.entries()) {
          await files.write(join(staged, partPath(id, index + 1)), part);
        }
      } else {
        await files.write(path, bytes);
      }
      if (options.taskRecordHeadroom && (sizes.ordinaryBytes > sizes.ordinaryLimit / 2 || sizes.wholeBytes > sizes.wholeLimit / 2)) {
        const largestPageBytes = pages ? Math.max(...pages.parts.map(part => part.length)) : null;
        headroom.push({
          key: record.task.key, ...sizes,
          ordinaryRemaining: sizes.ordinaryLimit - sizes.ordinaryBytes,
          wholeRemaining: sizes.wholeLimit - sizes.wholeBytes,
          pageCount: pages?.parts.length ?? 0, largestPageBytes,
          pageRemaining: largestPageBytes === null ? null : TASK_MAX_BYTES - largestPageBytes,
        });
      }
    };
    if (options.pageLargeTaskRecords) {
      for (const record of records) await writeTask(record);
    } else {
      await mapJson(records, writeTask);
    }
    const outputManifest = paged ? { ...archive.manifest, version: PAGED_ARCHIVE_VERSION, recordVersion: archive.manifest.version } : archive.manifest;
    await files.write(join(staged, "project.json"), Buffer.from(jsonText(outputManifest)));
    // The SDK lists missing directories as empty, so ensure even the first target exists.
    await files.mkdir(out);
    await checkDirectory();
    await files.move(out, backup);
    movedPrevious = true;
    await files.move(staged, out);
    promoted = true;
    if (movedPrevious) {
      try {
        await files.remove(backup);
      } catch (error) {
        bb.log.warn(
          `Export succeeded; previous copy remains at ${backup}: ${errorMessage(error)}`,
        );
      }
    }
    const usedShare = (row: typeof headroom[number]) => Math.max(row.ordinaryBytes / row.ordinaryLimit, row.wholeBytes / row.wholeLimit);
    return {
      projectId,
      out,
      tasks: records.length,
      attachments: records.reduce((n, r) => n + r.attachments.length, 0),
      ...(options.compactAutoPauseComments ? { compactAutoPauseComments: compactionReport(records, capture.omittedByTask) } : {}),
      ...(options.taskRecordHeadroom ? { taskRecordHeadroom: {
        projection: options.compactAutoPauseComments || options.compactAgentComments || options.compactReviewComments || options.compactPlanVersions ? "compacted" : "full",
        cards: headroom.sort((a, b) => usedShare(b) - usedShare(a) || a.key.localeCompare(b.key)),
      } } : {}),
    };
  } catch (error) {
    if (movedPrevious && !promoted) {
      try {
        await files.move(backup, out);
      } catch (restoreError) {
        throw new Error(
          `Export failed: ${errorMessage(error)}. Previous export is safe at ${backup}; restoring its path failed: ${errorMessage(restoreError)}`,
        );
      }
    }
    throw error;
  } finally {
    exportsInProgress.delete(key);
    if (!promoted) {
      try {
        await files.remove(staged);
      } catch (error) {
        if (!missing(error))
          bb.log.warn(
            `Temporary export remains at ${staged}: ${errorMessage(error)}`,
          );
      }
    }
  }
}

export async function importProject(
  bb: BbPluginApi,
  store: TasksApiStore,
  from: string,
  overwrite: boolean,
  hostId?: string,
) {
  const files = clientFiles(bb, hostId);
  const journal = bb.storage.database().prepare<[string], { id: string; body: string }>("SELECT c.id,c.body FROM comments c JOIN task_dod d ON d.task_id=c.task_id WHERE c.task_id=? AND c.kind='system' AND c.body LIKE 'Definition of done %'");
  const archive = (await readArchive(files, from, taskId => {
    const ids = new Set<string>();
    for (const { id, body } of journal.all(taskId)) {
      ids.add(id);
      const proof = journalProofId(body);
      if (proof) ids.add(proof);
    }
    return ids;
  })).archive;
  const database = bb.storage
    .database()
    .prepare<[], { name: string; file: string }>("PRAGMA database_list")
    .all()
    .find((entry) => entry.name === "main");
  if (!database?.file)
    throw new Error("Project import requires file-backed plugin storage");
  const root = dirname(database.file);
  const token = randomUUID();
  const staged: string[] = [];
  const releases: Array<() => void> = [];
  const blobs = new Map<
    string,
    { path: string; previousPath: string | null; previousHash: string | null }
  >();
  let committed = false;
  try {
    for (const record of archive.records) {
      for (const attachment of record.attachments) {
        const bytes = await files.read(
          join(from, "attachments", attachment.id),
          from,
        );
        if (
          bytes.length !== attachment.sizeBytes ||
          sha256(bytes) !== attachment.sha256
        )
          throw new Error(
            `Attachment integrity check failed: ${attachment.id}`,
          );
        const current = store.tasks.getAttachment(attachment.id);
        let previousHash: string | null = null;
        if (current) {
          try {
            previousHash = sha256(
              (await readAttachmentContent(store.tasks, current.id)).content,
            );
          } catch (error) {
            if (!missing(error)) throw error;
          }
        }
        const path = join("blobs", attachment.id, `import-${token}`);
        releases.push(protectBlob(resolve(root, path)));
        await mkdir(dirname(join(root, path)), { recursive: true });
        // Replacements get a new path: overwriting a deduplicated inode would change other attachments.
        await writeFile(join(root, path), bytes, { flag: "wx" });
        staged.push(path);
        blobs.set(attachment.id, {
          path,
          previousPath: current?.blobPath ?? null,
          previousHash,
        });
      }
    }
    restoreProject(bb, store, archive, blobs, overwrite);
    committed = true;
    publishProjectsChanged(bb, archive.manifest.project.id);
    for (const { task } of archive.records) {
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      publishThreadsChanged(bb, task.id);
    }
    return {
      projectId: archive.manifest.project.id,
      tasks: archive.records.length,
      attachments: blobs.size,
    };
  } finally {
    try {
      if (committed) {
        // Check all references together so shared blobs survive replacement.
        const previousPaths = new Set([...blobs.values()].flatMap(({ previousPath }) => previousPath ? [previousPath] : []));
        try {
          if (previousPaths.size) {
            const referenced = new Set(bb.storage.database()
              .prepare<[], { blob_path: string }>("SELECT DISTINCT blob_path FROM attachments")
              .all().map((row) => row.blob_path));
            for (const path of previousPaths) {
              if (referenced.has(path)) continue;
              try {
                await rm(join(root, path), { force: true });
              } catch (error) {
                bb.log.warn(`Could not remove replaced import blob ${path}: ${errorMessage(error)}`);
              }
            }
          }
        } catch (error) {
          bb.log.warn(`Could not check replaced import blobs: ${errorMessage(error)}`);
        }
      }
      // Keep newly referenced blobs; failed imports never alter the previous blob files.
      for (const path of staged) {
        const id = path.split(sep)[1]!;
        if (committed && store.tasks.getAttachment(id)?.blobPath === path)
          continue;
        try {
          await rm(join(root, path), { force: true });
        } catch (error) {
          bb.log.warn(
            `Could not remove unused import blob ${path}: ${errorMessage(error)}`,
          );
        }
      }
    } finally { for (const release of releases) release(); }
  }
}
