import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeOccupancy } from "../active-limit/occupancy";
import { fixtures } from "../schedule/fixture";
import { LEAD_A, autoFixture, resetAuto, restoreAuto } from "./auto-fixture";

beforeEach(() => resetAuto());
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("a held send to a lead that is still queued on the host", () => {
  it("keeps its claim and the lead busy across a restart, and keeps counting once the host starts the card's work", async () => {
    const { recoverQueueStarts } = await import("./queue-starts");
    const f = autoFixture();
    f.limit(2);
    f.threads.sendMode = "queue";
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_A);
    f.auto(true);
    await f.dispatch();
    expect(f.starts()).toHaveLength(1);
    expect(f.threads.rows.filter((row) => row.threadId === LEAD_A)).toHaveLength(1);
    // The row is only queued: its identity is kept, the delivery counts, and a restart changes neither.
    expect(f.db.prepare<[], { queued_message_id: string | null }>("SELECT queued_message_id FROM queue_starts").get()!.queued_message_id).toBe(f.threads.rows[0]!.id);
    expect(recoverQueueStarts(f.db)).toBe(0);
    await f.sweep(); await f.sweep();
    expect(f.starts().map((row) => row.hold)).toEqual(["open"]);
    expect(f.sentTo(LEAD_A)).toBe(1);
    expect(computeOccupancy(f.db, f.tracker.id).holders.find((holder) => holder.taskId === a.id)!.reasons).toContain("delivery");
    // The host takes the input into a turn: the hold is still there (the turn has not completed), so there is no gap.
    f.threads.dispatchRow(f.threads.rows[0]!);
    await f.sweep();
    expect(f.starts().map((row) => row.hold)).toEqual(["open"]);
    expect(computeOccupancy(f.db, f.tracker.id).holders.map((holder) => holder.taskId)).toContain(a.id);
  });
});
