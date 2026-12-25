import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { turnHoldText, LIMIT_CODE, type TurnHold } from "../active-limit/admission";
import { boundWaitDecision, clampWaitReason, WAIT_REASON_MAX_LENGTH } from "../shared/wait-reason";
import { RECOVERY_WAIT_REASONS } from "./recovery-wait";

// The host's QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH (a wait decision whose reason is empty or longer is dropped and the message fails with dispatch_hook_failed).
// Kept as its own literal so that raising the plugin's own constant cannot hide a mismatch with the host.
const HOST_MAX = 200;

const hold = (keys: string[], occupied = 3, limit = 3): TurnHold => ({ projectId: "proj_example", occupied, limit, keys });
const keysOf = (count: number, width = 6) => Array.from({ length: count }, (_, index) => `${"K".repeat(Math.max(1, width - 3))}-${index + 1}`);

describe("the plugin's wait reason limit", () => {
  it("equals the host's", () => expect(WAIT_REASON_MAX_LENGTH).toBe(HOST_MAX));

  // SDK 0.6.132 does not export the host's constant or its decision schema, so the guard reads the contract the installed SDK ships (the one its test harness and the host are built from)
  // and fails when the limit or its length semantics (a plain Zod string, so UTF-16 code units, at least one character) change.
  it("matches the contract of the installed SDK", () => {
    const bundle = readFileSync(join(dirname(createRequire(import.meta.url).resolve("@get-bb/plugin-sdk/testing")), "app.js"), "utf8");
    expect(/QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH = (\d+);/.exec(bundle)?.[1]).toBe(String(HOST_MAX));
    expect(/queuedMessageWaitReasonSchema = \w+\.string\(\)\.min\(1\)\.max\(QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH\);/.test(bundle)).toBe(true);
  });

  it("keeps a reason that fits and cuts one that does not at exactly the limit", () => {
    expect(clampWaitReason("x".repeat(HOST_MAX))).toBe("x".repeat(HOST_MAX));
    const cut = clampWaitReason("x".repeat(HOST_MAX + 1));
    expect(cut).toHaveLength(HOST_MAX);
    expect(cut.endsWith("…")).toBe(true);
    expect(clampWaitReason("x".repeat(100_000))).toHaveLength(HOST_MAX);
  });

  it("never leaves a reason empty or splits a surrogate pair, and leaves one that the host accepts as it is", () => {
    expect(clampWaitReason("").length).toBeGreaterThan(0);
    expect(clampWaitReason("   ")).toBe("   ");
    const emoji = `${"x".repeat(HOST_MAX - 2)}😀😀`;
    const cut = clampWaitReason(emoji);
    expect(cut.length).toBeLessThanOrEqual(HOST_MAX);
    expect(/[\ud800-\udbff]$/.test(cut.slice(0, -1))).toBe(false);
  });

  it("changes only a wait decision that is out of bounds", () => {
    const proceed = { action: "proceed" } as const;
    const reject = { action: "reject", message: "x".repeat(1_000) } as const;
    const ok = { action: "wait", reason: "short", sendAt: 5 } as const;
    expect(boundWaitDecision(proceed)).toBe(proceed);
    expect(boundWaitDecision(reject)).toBe(reject);
    expect(boundWaitDecision(ok)).toBe(ok);
    const bounded = boundWaitDecision({ action: "wait", reason: "x".repeat(5_000), sendAt: 5 });
    expect(bounded).toMatchObject({ action: "wait", sendAt: 5 });
    expect((bounded as { reason: string }).reason).toHaveLength(HOST_MAX);
  });
});

describe("the reason of a held turn", () => {
  it("shows the limit code, every key when they fit, and the counts", () => {
    const text = turnHoldText(hold(["EXA-12"], 4, 4));
    expect(text).toMatch(new RegExp(`^${LIMIT_CODE}: EXA-12 would take a new slot; 4 of 4 in use`));
    expect(text.length).toBeLessThanOrEqual(HOST_MAX);
  });

  it("stays within the host's limit for the worst inputs", () => {
    const bigNumber = Number.MAX_SAFE_INTEGER;
    const cases: Array<[string, TurnHold]> = [
      ["one card", hold(["EXA-1"])],
      ["one very long key", hold(["K".repeat(500) + "-1"])],
      ["many short keys", hold(keysOf(500, 6))],
      ["many long keys", hold(keysOf(200, 60))],
      ["large counts", hold(keysOf(3), bigNumber, bigNumber)],
      ["large counts with a very long key", hold(["K".repeat(500) + "-1"], bigNumber, bigNumber)],
      ["many long keys with large counts", hold(keysOf(1_000, 40), bigNumber, bigNumber)],
      ["no keys", hold([])],
    ];
    for (const [label, input] of cases) {
      const text = turnHoldText(input);
      expect(text.length, label).toBeLessThanOrEqual(HOST_MAX);
      expect(text.length, label).toBeGreaterThan(0);
      expect(text, label).toContain(LIMIT_CODE);
    }
  });

  it("names as many keys as fit and counts the rest", () => {
    const keys = keysOf(100, 6);
    const text = turnHoldText(hold(keys));
    const match = /: (.*) would take a new slot/.exec(text)!;
    const named = match[1]!.replace(/ \+\d+$/, "").split(", ");
    const rest = Number(/ \+(\d+)$/.exec(match[1]!)?.[1] ?? 0);
    expect(named.length).toBeGreaterThan(1);
    expect(named).toEqual(keys.slice(0, named.length));
    expect(named.length + rest).toBe(keys.length);
    // One more key would not have fit.
    const naive = `${LIMIT_CODE}: ${keys.slice(0, named.length + 1).join(", ")} +${rest - 1} would take a new slot; 3 of 3 in use. The message stays queued; card returns do not wait for it`;
    expect(naive.length).toBeGreaterThan(HOST_MAX);
  });

  it("falls back to a count of cards when not even the first key fits", () => {
    expect(turnHoldText(hold(["K".repeat(400)]))).toMatch(/: 1 card would take a new slot/);
    expect(turnHoldText(hold(["K".repeat(400), "K".repeat(400)]))).toMatch(/: 2 cards would take a new slot/);
    // The first key fits alone but a second does not: it is named, and the rest are counted.
    expect(turnHoldText(hold(["K".repeat(60), "L".repeat(120), "M-3"]))).toMatch(/: K{60} \+2 would take a new slot/);
  });

  // The reason a reader would build by trying every prefix, independently of the implementation: the longest list of leading keys that fits, with its own " +N".
  const expected = (keys: string[], occupied: number, limit: number) => {
    const sentence = (cards: string) => `${LIMIT_CODE}: ${cards} would take a new slot; ${occupied} of ${limit} in use. The message stays queued; card returns do not wait for it`;
    if (keys.length <= HOST_MAX) {
      const all = sentence(keys.join(", "));
      if (all.length <= HOST_MAX) return all;
    }
    // No more than HOST_MAX keys can fit, so the search starts there.
    for (let fit = Math.min(keys.length - 1, HOST_MAX); fit >= 1; fit--) {
      const text = sentence(`${keys.slice(0, fit).join(", ")} +${keys.length - fit}`);
      if (text.length <= HOST_MAX) return text;
    }
    return sentence(`${keys.length} card${keys.length === 1 ? "" : "s"}`);
  };

  it("takes exactly the longest list that fits when the width of +N changes with the number of keys", () => {
    for (const total of [2, 3, 9, 10, 11, 12, 99, 100, 101, 102, 999, 1_000, 1_001, 10_000, 100_000]) {
      for (const width of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 20, 40, 70]) {
        const keys = Array.from({ length: total }, (_, index) => String.fromCharCode(97 + (index % 26)).repeat(width));
        for (const [occupied, limit] of [[3, 3], [12, 12], [99_999, 100_000]] as const) {
          const text = turnHoldText(hold(keys, occupied, limit));
          expect(text.length, `${total} keys of ${width}`).toBeLessThanOrEqual(HOST_MAX);
          expect(text, `${total} keys of ${width}`).toBe(expected(keys, occupied, limit));
        }
      }
    }
  });

  it("reads a huge list only as far as the budget reaches, and builds the reason once", () => {
    let reads = 0;
    const keys = Array.from({ length: 500_000 }, (_, index) => `EXA-${index + 1}`);
    const watched = new Proxy(keys, { get(target, property, receiver) { if (typeof property === "string" && /^\d+$/.test(property)) reads++; return Reflect.get(target, property, receiver); } });
    const text = turnHoldText({ projectId: "proj_example", occupied: 9, limit: 9, keys: watched });
    expect(text.length).toBeLessThanOrEqual(HOST_MAX);
    expect(text).toMatch(/^project_active_card_limit: EXA-1, EXA-2, /);
    expect(text).toMatch(/ \+\d{6} would take a new slot; 9 of 9 in use/);
    // One read per key examined plus the one pass that joins the chosen keys: bounded by the budget, never by the size of the list.
    expect(reads).toBeLessThan(HOST_MAX);
    expect(text).toBe(expected(keys, 9, 9));
  });

  it("answers a huge first key, a huge count of keys and huge numbers with a bounded reason that the host accepts", () => {
    const huge = "K".repeat(1_000_000);
    for (const input of [hold([huge]), hold([huge, "EXA-1"]), hold(Array.from({ length: 300_000 }, () => huge), Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), hold(keysOf(300_000, 5), 1e21, 1e21)]) {
      const text = turnHoldText(input);
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(HOST_MAX);
      expect(text).toContain(LIMIT_CODE);
    }
    expect(turnHoldText(hold([huge, "EXA-1"]))).toMatch(/: 2 cards would take a new slot/);
  });

  it("measures UTF-16 code units, as the host's schema does, for keys outside the Basic Multilingual Plane", () => {
    const astral = (n: number) => "😀".repeat(n);
    const inputs = [hold([astral(150)]), hold([astral(100), astral(100), astral(100)]), hold([astral(20)]), hold([astral(20), astral(20), astral(20), astral(20), astral(20), astral(20)]),
      hold(keysOf(300, 6).map((key, index) => `${astral(1 + (index % 7))}${key}`)), hold(["K".repeat(40), astral(100)])];
    let named = 0;
    for (const input of inputs) {
      const text = turnHoldText(input);
      expect(text.length).toBeLessThanOrEqual(HOST_MAX);
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)).toBe(false);
      if ([...text].length < text.length) named++;
    }
    // Keys with such characters were shown in some of the cases, so the budget was spent in code units, not in characters.
    expect(named).toBeGreaterThanOrEqual(3);
  });
});

/** Every `reason:` the gate and the recovery hook put into a wait decision, read from their sources, so a new wait cannot escape the limit unnoticed. */
describe("every wait reason of the dispatch gate", () => {
  const sources = ["dispatch-gate.ts", "recovery-wait.ts"].map((name) => [name, readFileSync(new URL(`./${name}`, import.meta.url), "utf8")] as const);
  const expressions = sources.flatMap(([name, source]) => [...source.matchAll(/action: "wait", reason: ([^,}]+?),\s*sendAt/g)].map((match) => ({ name, expression: match[1]!.trim() })));

  it("finds the waits", () => expect(expressions.length).toBeGreaterThanOrEqual(12));

  it("uses only literals no longer than the limit, or reasons checked below", () => {
    const known = new Set(["reason", "VERIFY", "BOOKED", "nextStep.reason", "turnHoldText(held)"]);
    for (const { name, expression } of expressions) {
      const literal = /^"([^"]*)"$/.exec(expression);
      if (literal) expect(literal[1]!.length, `${name}: ${expression}`).toBeLessThanOrEqual(HOST_MAX);
      else expect(known.has(expression), `${name}: ${expression} is a new kind of wait reason; check its length against the host's limit and add it here`).toBe(true);
    }
  });

  it("keeps the recovery reasons byte-identical (a persisted reason is matched to carry the fallback across a restart) and within the limit", () => {
    const booked = "Work Board is waiting for the thread's booked retry";
    expect(RECOVERY_WAIT_REASONS).toEqual([booked, "Work Board is verifying whether the thread has a booked retry", ...[1, 2, 4, 8, 15].map((minutes) => `${booked} (recheck interval: ${minutes} min)`)]);
    for (const reason of RECOVERY_WAIT_REASONS) {
      expect(reason.length).toBeLessThanOrEqual(HOST_MAX);
      expect(clampWaitReason(reason)).toBe(reason);
    }
    for (const reason of ["removing an unverifiable Work Board reminder", "removing a stale Work Board reminder"]) expect(reason.length).toBeLessThanOrEqual(HOST_MAX);
    expect(sources[0]![1]).toContain('"removing an unverifiable Work Board reminder"');
    expect(sources[0]![1]).toContain('"removing a stale Work Board reminder"');
  });
});
