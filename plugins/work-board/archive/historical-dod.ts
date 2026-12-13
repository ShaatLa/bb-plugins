import { z } from "zod";

// Contract of the historical versioned DoD record, retained for archive validation.
const DOD_MAX_ITEMS = 10, DOD_MAX_SUBCHECKS = 24, DOD_TEXT_MAX = 400;
const DOD_RECOMMENDATION_MAX = 1000, DOD_FACT_MAX = 500, DOD_RESULT_MAX = 500;
const DOD_SUBCHECK_LABEL_MAX = 200, DOD_SUBCHECK_RESULT_MAX = 300;
const DOD_SUMMARY_MAX = 300, DOD_NOTE_BODY_MAX = 4000;
const DOD_CATEGORIES = ["untouched", "extended", "new", "done-when"] as const;
const DOD_ENVIRONMENTS = ["development", "production", "local"] as const;
const DOD_METHODS = ["browser_read_only", "test", "release_record", "owner_check"] as const;
const DOD_NOTE_KINDS = ["accept", "reject", "comment", "general"] as const;
const isItemId = (value: string) => /^C[1-9]\d{0,5}$/.test(value);
const itemNumber = (id: string) => Number(id.slice(1));

const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
const id = z.string().min(1).max(200);
const name = z.string().min(1).max(200);
const text = (max: number) => z.string().max(max);
const count = z.number().int().min(0);
const position = z.number().int().min(1);
const itemId = z.string().refine(isItemId, "is not an item id like C1");

const item = z
  .object({
    id: itemId,
    text: z.string().min(1).max(DOD_TEXT_MAX),
    category: z.enum(DOD_CATEGORIES),
    recommendation: text(DOD_RECOMMENDATION_MAX),
    facts: z.object({ fact: text(DOD_FACT_MAX), result: text(DOD_RESULT_MAX) }).strict().nullable(),
    environment: z.enum(DOD_ENVIRONMENTS).nullable(),
    method: z.enum(DOD_METHODS).nullable(),
    subchecks: z.array(z.object({ label: z.string().min(1).max(DOD_SUBCHECK_LABEL_MAX), result: text(DOD_SUBCHECK_RESULT_MAX) }).strict()).max(DOD_MAX_SUBCHECKS),
  })
  .strict();

const author = z.object({ kind: z.enum(["agent", "person"]), threadId: id.nullable(), name }).strict();

const version = z
  .object({
    version: position,
    baseVersion: count,
    op: z.enum(["set", "edit"]),
    summary: z.string().min(1).max(DOD_SUMMARY_MAX),
    added: count,
    removed: count,
    author,
    createdAt: iso,
    items: z.array(item).min(1).max(DOD_MAX_ITEMS),
    submittedAt: iso.nullable(),
    submittedBy: name.nullable(),
    outcome: z.enum(["returned", "formed"]).nullable(),
    closedAt: iso.nullable(),
  })
  .strict();

const batch = z
  .object({
    id,
    version: position,
    key: z.string().min(1).max(200),
    outcome: z.enum(["pending", "returned", "formed"]),
    numbers: z.array(position).max(DOD_MAX_ITEMS + 1),
    comment: text(DOD_NOTE_BODY_MAX).nullable(),
    by: name,
    createdAt: iso,
  })
  .strict();

const note = z
  .object({
    id,
    number: position,
    version: position,
    itemId: itemId.nullable(),
    kind: z.enum(DOD_NOTE_KINDS),
    body: text(DOD_NOTE_BODY_MAX),
    batchId: id,
    by: name,
    createdAt: iso,
    reply: z.string().max(DOD_NOTE_BODY_MAX).nullable(),
    replyBy: name.nullable(),
    repliedAt: iso.nullable(),
    addressedInVersion: position.nullable(),
  })
  .strict();

const earlierReply = z
  .object({ id, noteId: id, body: text(DOD_NOTE_BODY_MAX), replyBy: z.string().max(200), repliedAt: iso, addressedInVersion: position.nullable(), supersededAt: iso })
  .strict();

export const archiveDodSchema = z
  .object({
    head: z
      .object({
        version: position,
        nextItemNumber: position,
        formedVersion: position.nullable(),
        formedAt: iso.nullable(),
        firstFormedAt: iso.nullable(),
        startedAt: iso,
        updatedAt: iso,
      })
      .strict(),
    versions: z.array(version).min(1),
    batches: z.array(batch),
    notes: z.array(note),
    replyHistory: z.array(earlierReply),
  })
  .strict();
export type ArchiveDod = z.infer<typeof archiveDodSchema>;

const unique = (values: readonly (string | number)[]) => new Set(values).size === values.length;

/** A problem with how one card's Historical versioned DoD records refer to each other, else undefined. Pure: no stored data is consulted. */
export function dodRecordProblem(dod: ArchiveDod): string | undefined {
  const { head, versions, batches, notes, replyHistory } = dod;
  if (versions.some((entry, index) => entry.version !== index + 1)) return `Historical versioned DoD versions must be numbered 1..${versions.length}`;
  if (head.version !== versions.length) return "The Historical versioned DoD head does not name its latest version";
  let highest = 0;
  for (const entry of versions) {
    if (entry.baseVersion >= entry.version || (entry.version === 1 && (entry.op !== "set" || entry.baseVersion !== 0))) return `Historical versioned DoD v${entry.version} has an impossible base version`;
    if ((entry.submittedAt === null) !== (entry.submittedBy === null)) return `Historical versioned DoD v${entry.version} has a send time without a sender, or the reverse`;
    if (entry.outcome !== null && entry.submittedAt === null) return `Historical versioned DoD v${entry.version} has an outcome but was never sent`;
    if ((entry.outcome === null) !== (entry.closedAt === null)) return `Historical versioned DoD v${entry.version} has an outcome without a close time, or the reverse`;
    if (!unique(entry.items.map((entryItem) => entryItem.id))) return `Historical versioned DoD v${entry.version} repeats an item id`;
    for (const entryItem of entry.items) highest = Math.max(highest, itemNumber(entryItem.id));
  }
  if (head.nextItemNumber <= highest) return "The Historical versioned DoD head would reuse an item id";
  if ((head.formedVersion === null) !== (head.formedAt === null) || (head.formedVersion === null) !== (head.firstFormedAt === null)) return "The Historical versioned DoD head has an incomplete formed record";
  if (head.formedVersion !== null) {
    if (head.formedVersion > head.version || versions[head.formedVersion - 1]!.outcome !== "formed") return "The Historical versioned DoD head names a formed version that was not formed";
  }
  if (versions.some((entry) => entry.outcome === "formed") && head.formedVersion === null) return "A Historical versioned DoD version was formed but the head records none";
  if (!unique(batches.map((entry) => entry.id)) || !unique(batches.map((entry) => entry.key))) return "Historical versioned DoD batches repeat an id or a key";
  if (!unique(notes.map((entry) => entry.id)) || !unique(notes.map((entry) => entry.number))) return "Historical versioned DoD notes repeat an id or a number";
  const batchById = new Map(batches.map((entry) => [entry.id, entry] as const));
  for (const entry of batches) if (entry.version > head.version) return "A Historical versioned DoD batch refers to a version the list does not have";
  const noteById = new Map(notes.map((entry) => [entry.id, entry] as const));
  for (const entry of notes) {
    const owner = batchById.get(entry.batchId);
    if (!owner || owner.version !== entry.version) return `Historical versioned DoD note N${entry.number} does not fit its batch`;
    if (!owner.numbers.includes(entry.number)) return `Historical versioned DoD batch ${owner.id} does not list its note N${entry.number}`;
    if ((entry.kind === "general") !== (entry.itemId === null)) return `Historical versioned DoD note N${entry.number} has a kind that does not fit its item`;
    if (entry.itemId !== null && !versions[entry.version - 1]!.items.some((entryItem) => entryItem.id === entry.itemId)) return `Historical versioned DoD note N${entry.number} names an item its version does not have`;
    if ((entry.reply === null) !== (entry.replyBy === null) || (entry.reply === null) !== (entry.repliedAt === null)) return `Historical versioned DoD note N${entry.number} has an incomplete reply`;
    if (entry.addressedInVersion !== null && (entry.addressedInVersion > head.version || entry.addressedInVersion <= entry.version)) return `Historical versioned DoD note N${entry.number} was addressed in a version it does not follow`;
  }
  const noteByNumber = new Map(notes.map((entry) => [entry.number, entry] as const));
  for (const entry of batches) {
    if (!unique(entry.numbers) || entry.numbers.some((number) => noteByNumber.get(number)?.batchId !== entry.id)) return `Historical versioned DoD batch ${entry.id} lists a note it does not own`;
  }
  for (const entry of replyHistory) {
    const owner = noteById.get(entry.noteId);
    if (!owner) return "A Historical versioned DoD earlier reply refers to a note the card does not have";
    if (owner.reply === null) return `Historical versioned DoD note N${owner.number} has earlier replies and no current one`;
  }
  if (!unique(replyHistory.map((entry) => entry.id))) return "Historical versioned DoD earlier replies repeat an id";
  return undefined;
}
