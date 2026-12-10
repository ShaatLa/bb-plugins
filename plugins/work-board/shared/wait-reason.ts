import type { MessageDispatchHookDecision } from "@get-bb/plugin-sdk";

/**
 * The longest `reason` the host accepts in a `wait` decision (its `QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH`, which SDK 0.6.132 does not export; the schema is `z.string().min(1).max(200)`, so it
 * counts UTF-16 code units, exactly like `String.length`). A decision over the limit is dropped by the host and the message fails with `dispatch_hook_failed` instead of waiting, so every reason
 * this plugin returns from `message.dispatch` is bounded here. `wait-reason.test.ts` fails if the installed SDK's contract differs.
 */
export const WAIT_REASON_MAX_LENGTH = 200;
const EMPTY_REASON = "Work Board is holding the message";

/** A wait reason the host will accept: never empty, never over the limit; a cut ends in an ellipsis and never splits a surrogate pair. A reason already within the limit is returned untouched. */
export function clampWaitReason(reason: string): string {
  if (reason.length > WAIT_REASON_MAX_LENGTH) {
    let end = WAIT_REASON_MAX_LENGTH - 1;
    const last = reason.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    reason = `${reason.slice(0, end)}…`;
  }
  return reason.length ? reason : EMPTY_REASON;
}

/** The decision with a `wait` reason the host accepts; every other decision, and a decision already in bounds, is returned as is. */
export function boundWaitDecision(decision: MessageDispatchHookDecision): MessageDispatchHookDecision {
  if (decision.action !== "wait") return decision;
  const reason = clampWaitReason(decision.reason);
  return reason === decision.reason ? decision : { ...decision, reason };
}
