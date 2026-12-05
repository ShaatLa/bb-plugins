import { afterEach, describe, expect, it } from "vitest";
import { fixture, fixtures } from "../schedule/fixture";
import { inspectAdmission } from "./admission";
import { readTypePreparation, saveTypePreparation } from "./preparation";
import { getLimit, insertReservation, setProcessCard, writeLimit } from "./store";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("local card type preparation", () => {
  it("captures the revision and keeps legacy occupancy, receipts and admission unchanged", () => {
    const f = fixture();
    writeLimit(f.db, f.tracker.id, 5, 0);
    for (let i = 0; i < 5; i++) insertReservation(f.db, { projectId: f.tracker.id, taskId: f.card(`Held ${i}`).id, path: "test", actor: "test" });
    const candidate = f.card("Next");
    const before = inspectAdmission(f.db, candidate.id);
    expect(before).toMatchObject({ kind: "full", limit: 5, occupancy: { count: 5 } });
    if (before.kind !== "full") throw new Error("Expected a full project");
    const saved = saveTypePreparation(f.db, { projectId: f.tracker.id, name: "  Cafe\u0301  ", expectedLegacyRevision: 1, expectedPreparationRevision: 0 });
    expect(saved).toMatchObject({ name: "Café", legacyLimit: 5, legacyRevision: 1, revision: 1, exemptions: "none" });
    expect(readTypePreparation(f.db, f.tracker.id)).toEqual(saved);
    expect(inspectAdmission(f.db, candidate.id)).toEqual({ ...before, occupancy: { ...before.occupancy, readAt: expect.any(String) } });
    expect(getLimit(f.db, f.tracker.id)).toMatchObject({ limit: 5, revision: 1 });
    expect(saveTypePreparation(f.db, { projectId: f.tracker.id, name: "Café", expectedLegacyRevision: 1, expectedPreparationRevision: 1 })).toEqual(saved);
    const renamed = saveTypePreparation(f.db, { projectId: f.tracker.id, name: "Work", expectedLegacyRevision: 1, expectedPreparationRevision: 1 });
    expect(renamed).toMatchObject({ typeId: saved.typeId, revision: 2 });
  });

  it("rejects stale reads and exemptions without altering the handoff", () => {
    const f = fixture();
    writeLimit(f.db, f.tracker.id, 5, 0);
    const input = { projectId: f.tracker.id, name: "Work", expectedLegacyRevision: 1, expectedPreparationRevision: 0 };
    const saved = saveTypePreparation(f.db, input);
    expect(() => saveTypePreparation(f.db, input)).toThrow(/preparation changed/);
    writeLimit(f.db, f.tracker.id, 4, 1);
    expect(() => saveTypePreparation(f.db, { ...input, expectedPreparationRevision: 1 })).toThrow(/limit changed/);
    setProcessCard(f.db, f.task.id, true);
    expect(() => saveTypePreparation(f.db, { ...input, expectedLegacyRevision: 2, expectedPreparationRevision: 1 })).toThrow(/exemptions/);
    expect(readTypePreparation(f.db, f.tracker.id)).toEqual(saved);
    expect(getLimit(f.db, f.tracker.id)).toMatchObject({ limit: 4, revision: 2 });
  });

  it("rolls preparation back with the surrounding transaction", () => {
    const f = fixture();
    writeLimit(f.db, f.tracker.id, 5, 0);
    expect(() => f.db.transaction(() => {
      saveTypePreparation(f.db, { projectId: f.tracker.id, name: "Work", expectedLegacyRevision: 1, expectedPreparationRevision: 0 });
      throw new Error("rollback");
    })()).toThrow("rollback");
    expect(readTypePreparation(f.db, f.tracker.id)).toBeNull();
    expect(getLimit(f.db, f.tracker.id)).toMatchObject({ limit: 5, revision: 1 });
  });

  it("refuses plugin peers and caller claims on the app route", async () => {
    const f = fixture();
    const input = { projectId: f.tracker.id, name: "Work", expectedLegacyRevision: 0, expectedPreparationRevision: 0, confirmSoleDefault: true };
    await expect(f.call("saveTypePreparation", input, { kind: "plugin", pluginId: "example" })).rejects.toThrow(/owner/);
    await expect(f.call("saveTypePreparation", { ...input, actor: "owner" })).rejects.toThrow();
    expect(readTypePreparation(f.db, f.tracker.id)).toBeNull();
    await expect(f.call("saveTypePreparation", input)).resolves.toMatchObject({ name: "Work", revision: 1 });
    expect(await f.call("getTypePreparation", { projectId: f.tracker.id })).toMatchObject({ preparation: { name: "Work" }, receipts: [] });
  });

  it("includes launched scheduled starts until their child is attached", async () => {
    const f = fixture();
    const pending = f.card("Pending child"), attached = f.card("Attached child");
    const insert = f.db.prepare(`INSERT INTO scheduled_starts
      (id, task_id, project_id, start_at, mode, setter, state, attached, created_at, updated_at)
      VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', 'preset', 'owner', 'launched', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    insert.run("pending", pending.id, f.tracker.id, 0);
    insert.run("attached", attached.id, f.tracker.id, 1);
    const { receipts } = await f.call("getTypePreparation", { projectId: f.tracker.id });
    expect(receipts).toEqual([{ kind: "scheduled", id: "pending", taskId: pending.id, state: "launched" }]);
  });
});
