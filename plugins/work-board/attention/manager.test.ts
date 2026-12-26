import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { MANAGER, setup } from "./fixtures";

type Fixture = ReturnType<typeof setup>;
const fixtures: Fixture[] = [];
const make = () => {
  const f = setup();
  fixtures.push(f);
  return f;
};
const settings = (f: Fixture) => f.call("getAttentionSettings", { projectId: f.tracker.id });
const setManager = (f: Fixture, manager: string | null) => f.call("updateAttentionManager", { projectId: f.tracker.id, manager });
const event = (f: Fixture, type: "thread.archived" | "thread.unarchived" | "thread.deleted", id = MANAGER) =>
  f.harness.emitThreadEvent(type, { thread: makeThreadResponse({ id }) as never });
const notFound = () => Object.assign(new Error("no such thread"), { code: "thread_not_found" });
const signals = (f: Fixture, channel = "settings:changed") => f.harness.realtimeSignals.filter((signal: { channel: string }) => signal.channel === channel).length;
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const gate = () => { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; };
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("deletion evidence", () => {
  it("records a deletion seen by a successful read like an event's, once, with its time", async () => {
    const f = make();
    f.threads.threads.set(MANAGER, { deleted: true });
    const first = (await settings(f)).managerLookup;
    expect(first).toMatchObject({ status: "unusable", cause: "deleted", detectedAt: expect.any(String) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    f.threads.threads.delete(MANAGER);
    f.threads.getError = new Error("backend unavailable");
    expect((await settings(f)).managerLookup).toEqual(first);
  });

  it("keeps the time a deletion was established across settings reads", async () => {
    const f = make();
    await event(f, "thread.deleted");
    const first = (await settings(f)).managerLookup;
    await new Promise((resolve) => setTimeout(resolve, 10));
    f.threads.getError = new Error("backend unavailable");
    const second = (await settings(f)).managerLookup;
    expect(first).toMatchObject({ status: "unusable", cause: "deleted", detectedAt: expect.any(String) });
    expect(second).toEqual(first);
    await event(f, "thread.deleted");
    expect((await settings(f)).managerLookup).toEqual(first);
  });

  it("reports deleted after a deletion event even when a later read throws, and unavailable for a transient failure alone", async () => {
    const f = make();
    f.threads.getError = new Error("backend unavailable");
    expect((await settings(f)).managerLookup).toEqual({ status: "unavailable" });
    await event(f, "thread.deleted");
    expect((await settings(f)).managerLookup).toMatchObject({ status: "unusable", cause: "deleted" });
  });

  it("reports deleted when the deletion event arrives while a read that then throws is outstanding", async () => {
    const f = make();
    const held = gate();
    f.threads.getGateOnce = held.promise;
    f.threads.getError = new Error("backend unavailable");
    const lookup = f.service.lookupManager(MANAGER);
    while (f.threads.getGateOnce) await tick();
    await event(f, "thread.deleted");
    held.release();
    expect(await lookup).toMatchObject({ status: "unusable", cause: "deleted" });
  });

  it("names a not-found answer as such, never as archived", async () => {
    const f = make();
    f.threads.getError = notFound();
    expect((await settings(f)).managerLookup).toMatchObject({ status: "unusable", cause: "not_found" });
  });

  it.each([{ deleted: true }, { deleted: true, archived: true }])("reports a manager the read shows as deleted (%j) after a reconcile pass", async (info) => {
    const f = await make();
    f.threads.threads.set(MANAGER, info);
    await f.service.reconcileAll();
    expect((await settings(f)).managerLookup).toMatchObject({ status: "unusable", cause: "deleted" });
  });

  it("words stopping, side-chat and unverified managers separately", async () => {
    const f = make();
    f.threads.threads.set(MANAGER, { status: "stopping" });
    expect((await settings(f)).managerWarning).toBe("The manager session is stopping");
    f.threads.threads.set(MANAGER, { sideChat: true });
    expect((await settings(f)).managerWarning).toBe("The manager is a side chat");
    f.threads.threads.set(MANAGER, { archived: true });
    expect((await settings(f)).managerWarning).toBe("The manager session is archived");
    f.threads.threads.delete(MANAGER);
    f.threads.getError = new Error("backend unavailable");
    expect((await settings(f)).managerWarning).toBe("Could not verify the manager session");
    f.threads.getError = undefined;
    expect((await settings(f)).managerWarning).toBeNull();
    await setManager(f, null);
    expect((await settings(f)).managerWarning).toBe("No manager chosen");
  });
});

describe("settings refresh", () => {
  it("publishes when an unlinked manager is deleted, and the warning follows even if a later read fails", async () => {
    const f = make();
    expect((await settings(f)).managerWarning).toBeNull();
    const before = signals(f);
    await event(f, "thread.deleted");
    f.threads.getError = new Error("backend unavailable");
    expect(signals(f)).toBeGreaterThan(before);
    expect((await settings(f)).managerWarning).toBe("The manager session was deleted");
  });

  it("ignores an event for A after the switch to B", async () => {
    const f = make();
    f.threads.threads.set("thr_b", {});
    await setManager(f, "thr_b");
    const before = signals(f);
    await event(f, "thread.deleted");
    await event(f, "thread.archived");
    expect(signals(f)).toBe(before);
    expect((await settings(f)).managerWarning).toBeNull();
  });

  it("clears the warning when the selected manager is unarchived", async () => {
    const f = make();
    f.threads.threads.set(MANAGER, { archived: true });
    await event(f, "thread.archived");
    expect((await settings(f)).managerWarning).toContain("archived");
    f.threads.threads.set(MANAGER, {});
    const before = signals(f);
    await event(f, "thread.unarchived");
    expect(signals(f)).toBeGreaterThan(before);
    expect((await settings(f)).managerWarning).toBeNull();
  });

  it("publishes on every reconciliation pass, so a view that diverged from another view's load is corrected", async () => {
    const f = make();
    await f.service.reconcileAll();
    const first = signals(f);
    await f.service.reconcileAll();
    const second = signals(f);
    expect(second).toBeGreaterThan(first);
    await f.service.reconcileAll();
    expect(signals(f)).toBeGreaterThan(second);
    // The background pass and the manager-thread events never reach the board's wide channel; the owner's own edit still does.
    const wide = signals(f, "projects:changed");
    await f.service.reconcileAll();
    await event(f, "thread.archived");
    expect(signals(f, "projects:changed")).toBe(wide);
    await setManager(f, null);
    expect(signals(f, "projects:changed")).toBe(wide + 1);
  });

  it("publishes nothing for a pass whose manager was replaced while its read was outstanding", async () => {
    const f = make();
    const held = gate();
    f.threads.getGateOnce = held.promise;
    const pass = f.service.reconcileAll();
    while (f.threads.getGateOnce) await tick();
    f.threads.threads.set("thr_b", {});
    await setManager(f, "thr_b");
    const before = signals(f);
    held.release();
    await pass;
    expect(signals(f)).toBe(before);
  });
});

describe("settings during a manager change", () => {
  it("reads the manager again once when it changed during the lookup", async () => {
    const f = make();
    f.threads.threads.set("thr_b", { archived: true });
    const held = gate();
    f.threads.getGateOnce = held.promise;
    const load = settings(f);
    while (f.threads.getGateOnce) await tick();
    f.db.prepare("UPDATE attention_manager SET manager='thr_b'").run();
    held.release();
    const result = await load;
    expect(result.manager).toBe("thr_b");
    expect(result.managerLookup).toMatchObject({ status: "unusable", cause: "archived" });
  });

  it("reports no manager when the setting is empty after the retry, not an unverified one", async () => {
    const f = make();
    f.threads.threads.set("thr_b", {});
    const first = gate();
    f.threads.getGateOnce = first.promise;
    const load = settings(f);
    while (f.threads.getGateOnce) await tick();
    f.db.prepare("UPDATE attention_manager SET manager='thr_b'").run();
    const second = gate();
    f.threads.getGateOnce = second.promise;
    first.release();
    while (f.threads.getGateOnce) await tick();
    f.db.prepare("UPDATE attention_manager SET manager=NULL").run();
    second.release();
    const result = await load;
    expect(result.manager).toBeNull();
    expect(result.managerLookup).toMatchObject({ status: "unusable", cause: "none" });
    expect(result.managerWarning).toBe("No manager chosen");
  });
});
