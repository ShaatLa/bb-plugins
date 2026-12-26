import { expect, it } from "vitest";
import { queueReason } from "./queue-reason";

const say = (reason: string, detail: string, next = false, cap?: true) => queueReason({ reason, detail, cap }, next);

it.each([
  ["auto_launching", "launching a new lead session", "run", "Launching a new lead session"],
  ["start_unresolved", "a start of this card is in progress", "run", "A start of this card is in progress"],
  ["delivery_held", "a start for EXA-1 to thr_example was sent; its exact input is not yet confirmed finished: bb work-board start EXA-1 --resolve sent rechecks it", "run", "A start was sent to the lead and is not confirmed finished yet. To recheck: bb work-board start EXA-1 --resolve sent"],
  ["capacity_full", "machine capacity full on Example Mac (14 of 14 active threads)", "wait", "Waits for a free session: 14 of 14 taken on Example Mac"],
  ["capacity_unknown", "machine capacity unknown: the host did not answer", "wait", "Free sessions on the machine are unknown: the host did not answer"],
  ["reminded", "ready — the manager was reminded today; machine capacity: Example Mac has room (3 of 14 active threads)", "wait", "Ready. The manager was reminded today; free sessions on Example Mac: 3 of 14 taken"],
  ["auto_start", "ready — starts automatically in a new lead session on Example Mac (3 of 14 active threads)", "wait", "Ready. Starts automatically in a new lead session on Example Mac (3 of 14 sessions taken)"],
  ["behind_head", "waiting behind EXA-1", "link", "Waits behind EXA-1"],
  ["auto_skipped", "not started automatically: the card is blocked by an unfinished predecessor", "link", "The card is blocked by an unfinished predecessor"],
  ["auto_skipped", "not started automatically: the card waits for an owner decision", "ask", "Waits for your answer"],
  ["auto_skipped", "the lead is busy", "wait", "The lead is busy"],
  ["auto_refused", "automatic start refused: the description has no Scope line", "bad", "Start refused: the description has no Scope line"],
  ["auto_refused", "the last automatic send of this stay failed (timeout); it is tried again after a pause", "bad", "The last start failed (timeout). It is tried again after a pause"],
  ["auto_skipped", "not started automatically: the builder refused the card: no Scope line. It starts again after its description is edited", "bad", "Start refused: no Scope line. It starts again after its description is edited"],
  ["auto_reconcile", "reservation 7: open", "wait", "The last start is not confirmed yet"],
  ["auto_retry_wait", "retrying automatic start at today 12:00: the launch was refused", "bad", "The start failed and is tried again at today 12:00: the launch was refused"],
])("%s: %s", (reason, detail, kind, text) => {
  expect(say(reason, detail)).toEqual({ kind, text });
});

it("marks the next card only when it waits for a place", () => {
  expect(say("capacity_full", "machine capacity full on Example Mac (2 of 2 active threads)", true).text).toBe("Next. Waits for a free session: 2 of 2 taken on Example Mac");
  expect(say("project_limit", "project active-card limit: 7 of 7 slots in use", true).text).toBe("Next. Waits for a free place: 7 of 7 taken");
  expect(say("auto_launching", "launching a new lead session", true).text).toBe("Launching a new lead session");
});
