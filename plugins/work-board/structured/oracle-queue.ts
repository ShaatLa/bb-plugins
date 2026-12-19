import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { historyLimits, isDefiniteSendFailure } from "../steer";
import { mergeOracleBlock, parseOracleEnvelope, type OracleBlock } from "./oracle-batch";

type Row = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["queuedMessages"]["list"]>>[number];
type TextPart = Extract<Row["content"][number], { type: "text" }>;

/** Jobs that can edit the same batch run one after another; every other batch has its own lane. */
const lanes = new Map<string, Promise<void>>();
function inLane<T>(key: string, job: () => Promise<T>): Promise<T> {
  const next = (lanes.get(key) ?? Promise.resolve()).then(job);
  const tail = next.then(() => undefined, () => undefined);
  lanes.set(key, tail);
  void tail.then(() => { if (lanes.get(key) === tail) lanes.delete(key); });
  return next;
}

/** What one packaging step settled, for the caller to record: the lane is already free by the time it returns. */
export type Packaging =
  /** The message was edited, or already held this exact copy (a test copy: this revision or a newer one): the host has the block, and nothing more is sent. */
  | { kind: "merged" }
  /** The caller's authorization failed at the write boundary: nothing was written or sent. */
  | { kind: "stale" }
  /** The edit may or may not have been applied: the caller must not send a second copy. */
  | { kind: "unknown" }
  /** A standalone message was started inside the lane; `completion` settles when the host answers; the caller awaits it outside the lane. */
  | { kind: "send"; completion: Promise<{ ok: true } | { ok: false; error: unknown }> };

export type PackageInput = {
  threadId: string;
  /** The single-question message for this revision, exactly as it would be sent alone. */
  text: string;
  /** Right before the first host write, after the queue was read: false abandons the copy. An autonomous route is claimed in flight here. */
  authorize(): boolean;
  /** After the host refused an edit and before the standalone send: true while the same authorization still holds. */
  recheck(): boolean;
};

/** The editable blocks of a queued row only when it is an unsent, plain, entirely valid Oracle message of this card and mode. */
function editableBlocks(bb: BbPluginApi, row: Row, incoming: OracleBlock): { blocks: OracleBlock[]; part: TextPart } | undefined {
  if (row.originPluginId !== bb.pluginId || (row.state !== "queued" && row.state !== "waiting") || !row.editable) return undefined;
  const part = row.content.length === 1 ? row.content[0] : undefined;
  if (!part || part.type !== "text" || (part.mentions?.length ?? 0) > 0) return undefined;
  const blocks = parseOracleEnvelope(part.text);
  return blocks && blocks[0]!.cardId === incoming.cardId && blocks[0]!.mode === incoming.mode ? { blocks, part } : undefined;
}

/**
 * Puts one Oracle revision into the target thread's queue. While an unsent message of the same card and mode is queued, the revision joins
 * it (a new question at the end, a newer revision of a question in its own slot); anything else, a refusal included, goes as its own message.
 * A test copy is covered by an equal or newer queued revision; an autonomous copy only by the identical block of the same revision.
 * Reading the queue, choosing the row, writing and starting a fallback send are one step per card and mode, so a competing edit never
 * starts while this one might still commit. No retries, timers or stored state.
 */
export function packageOracleCopy(bb: BbPluginApi, input: PackageInput): Promise<Packaging> {
  const incoming = parseOracleEnvelope(input.text)?.[0];
  const { threadId, text } = input;
  const sendApart = (): Packaging => ({
    kind: "send",
    completion: (async () => bb.sdk.threads.send({ threadId, originPluginId: bb.pluginId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] }))().then((): { ok: true } => ({ ok: true }), (error: unknown): { ok: false; error: unknown } => ({ ok: false, error })),
  });
  const alone = (): Packaging => input.authorize() ? sendApart() : { kind: "stale" };
  if (!incoming) return Promise.resolve().then(alone);
  return inLane(`${threadId}\u0000${incoming.cardId}\u0000${incoming.mode}`, async (): Promise<Packaging> => {
    let target: { row: Row; blocks: OracleBlock[]; part: TextPart } | undefined;
    try {
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId, signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
      // The last eligible row, even when an unrelated message follows it; the row keeps its place in the queue.
      for (let at = rows.length - 1; at >= 0 && !target; at--) {
        const found = editableBlocks(bb, rows[at]!, incoming);
        if (found) target = { row: rows[at]!, ...found };
      }
    } catch { return alone(); }
    const merge = target ? mergeOracleBlock(target.blocks, incoming) : undefined;
    if (!target || !merge) return alone();
    // The queued question is not the copy being packaged: it is left untouched and the copy goes as its own message.
    if (merge.kind === "apart") return alone();
    if (!input.authorize()) return { kind: "stale" };
    if (merge.kind === "covered") return { kind: "merged" };
    try {
      await bb.sdk.threads.queuedMessages.update({ threadId, queuedMessageId: target.row.id, expectedUpdatedAt: target.row.updatedAt, input: [{ ...target.part, text: merge.text }] });
    } catch (error) {
      // Only an explicit refusal proves nothing was written; anything else may have been applied by the host.
      if (!isDefiniteSendFailure(error)) return { kind: "unknown" };
      return input.recheck() ? sendApart() : { kind: "stale" };
    }
    return { kind: "merged" };
  });
}
