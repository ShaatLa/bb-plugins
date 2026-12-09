// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listScrollScopeKey } from "./scroll-restoration.js";
import { isTransitionDay, resolveTransitionDay, transitionDayLabel, transitionInterval, useNow } from "./transition-day.js";

const realZone = process.env.TZ;
afterEach(() => {
  if (realZone === undefined) delete process.env.TZ; else process.env.TZ = realZone;
  vi.useRealTimers();
});
const zone = (name: string) => { process.env.TZ = name; };

describe("transitionInterval", () => {
  it("runs from local midnight to the next local midnight", () => {
    zone("UTC");
    expect(transitionInterval("2026-12-05")).toEqual({ from: "2026-12-05T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" });
  });

  it("follows a zone with a part-hour offset", () => {
    zone("Asia/Kolkata");
    expect(transitionInterval("2026-12-05")).toEqual({ from: "2026-12-04T18:30:00.000Z", to: "2026-12-05T18:30:00.000Z" });
  });

  it("keeps the edges of the 23 and 25 hour days of a clock change", () => {
    zone("America/New_York");
    expect(transitionInterval("2026-03-08")).toEqual({ from: "2026-03-08T05:00:00.000Z", to: "2026-03-09T04:00:00.000Z" });
    expect(transitionInterval("2026-11-01")).toEqual({ from: "2026-11-01T04:00:00.000Z", to: "2026-11-02T05:00:00.000Z" });
  });

  it("changes with the zone in summer", () => {
    zone("UTC");
    const utc = transitionInterval("2026-07-10");
    zone("Europe/Berlin");
    const berlin = transitionInterval("2026-07-10");
    expect(utc.from).toBe("2026-07-10T00:00:00.000Z");
    expect(berlin).toEqual({ from: "2026-07-09T22:00:00.000Z", to: "2026-07-10T22:00:00.000Z" });
  });

  it("includes local midnight and excludes the next one", () => {
    zone("Asia/Kolkata");
    const { from, to } = transitionInterval("2026-12-05");
    const inside = (instant: string) => instant >= from && instant < to;
    expect(inside(new Date(2026, 11, 5, 0, 0, 0, 0).toISOString())).toBe(true);
    expect(inside(new Date(2026, 11, 5, 23, 59, 59, 999).toISOString())).toBe(true);
    expect(inside(new Date(2026, 11, 6, 0, 0, 0, 0).toISOString())).toBe(false);
    expect(inside(new Date(2026, 11, 4, 23, 59, 59, 999).toISOString())).toBe(false);
  });
});

describe("resolveTransitionDay", () => {
  it("follows the local calendar day", () => {
    zone("Asia/Kolkata");
    expect(resolveTransitionDay("today", new Date(2026, 11, 9, 0, 0, 0))).toBe("2026-12-09");
    expect(resolveTransitionDay("today", new Date(2026, 11, 9, 23, 59, 59))).toBe("2026-12-09");
    expect(resolveTransitionDay("yesterday", new Date(2026, 11, 9, 0, 0, 0))).toBe("2026-12-08");
    expect(resolveTransitionDay("yesterday", new Date(2026, 0, 1, 12))).toBe("2025-12-31");
    expect(resolveTransitionDay("2026-12-05", new Date(2026, 11, 9))).toBe("2026-12-05");
  });

  it("labels the choice", () => {
    expect(transitionDayLabel("today", new Date())).toBe("Today");
    expect(transitionDayLabel("yesterday", new Date())).toBe("Yesterday");
    expect(transitionDayLabel("2026-12-05", new Date(2026, 5, 1))).toBe("Dec 5");
  });

  it("accepts real days only", () => {
    expect(isTransitionDay("2026-12-31")).toBe(true);
    expect(isTransitionDay("2026-02-29")).toBe(false);
    expect(isTransitionDay("2028-02-29")).toBe(true);
  });
});

describe("useNow", () => {
  it("renders again at the next local midnight", () => {
    zone("UTC");
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 9, 23, 59, 0));
    const { result } = renderHook(() => useNow());
    expect(resolveTransitionDay("today", result.current)).toBe("2026-12-09");
    act(() => { vi.advanceTimersByTime(61_000); });
    expect(resolveTransitionDay("today", result.current)).toBe("2026-12-10");
    expect(resolveTransitionDay("yesterday", result.current)).toBe("2026-12-09");
  });

  it("reads the clock again when the tab comes back", () => {
    zone("UTC");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(2026, 11, 9, 10));
    const { result } = renderHook(() => useNow());
    vi.setSystemTime(new Date(2026, 11, 11, 10));
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(resolveTransitionDay("today", result.current)).toBe("2026-12-11");
  });
});

describe("scroll key", () => {
  const filters = { statuses: ["done"], priorities: [], labelNames: [] };
  const key = (transitionDay?: string, transitionDate?: string | null) => listScrollScopeKey({ projectId: null, activeOnly: false, sort: "manual", filters: { ...filters, ...(transitionDay ? { transitionDay } : {}) }, transitionDate });
  it("differs for different days and from no day", () => {
    expect(key("2026-12-05")).not.toBe(key("2026-12-06"));
    expect(key("2026-12-05")).not.toBe(key());
    expect(key("today", "2026-12-09")).not.toBe(key("today", "2026-12-10"));
    expect(key("today", "2026-12-09")).toBe(key("today", "2026-12-09"));
  });
});
