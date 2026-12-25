import { AUTO_LIMIT_PAUSE_MS, sharePercentages, type AutoReason } from "../shared/active-limit";
import { CUT_QUEUE, HOLD_QUEUE, type SlotsQueue } from "./slots-queue";

// The words the menu and the settings show for each part of the automatic limit: what it did at the last check and why it stays.

/** Above this forecast (percent of the subscriptions spent by their reset) the limit goes down; below `RAISE_BELOW` it goes up. */
export const LOWER_ABOVE = 100;
export const RAISE_BELOW = 90;
/** The Slots queue takes one card off, or gives one back, at most once in this time. */
export const SLOTS_STEP_MS = 60 * 60_000;

/** What the Tokenomos forecast says about a project, or why it says nothing (`reason` names the cause in the admission log's dedupe). */
export type Figures = { forecast: number; share: number; usual: number } | { reason: string; why: string };

const laterThan = (now: number, at: string | null, wait: number): { until?: string } => {
  const ends = at === null ? 0 : Date.parse(at) + wait;
  return ends > now ? { until: new Date(ends).toISOString() } : {};
};

export function subscriptionsReason(figures: Figures, state: {
  now: number; min: number; max: number; subscriptions: number; slotsCut: number; changedAt: string | null; queue: SlotsQueue; returnedLast: boolean; noCardWaiting: boolean; refused: string | undefined;
}): AutoReason {
  if ("why" in figures) return { text: `The subscriptions' allowance stays: ${figures.why}.` };
  const { forecast, share, usual } = figures;
  const { queue } = state;
  const [shareText, usualText] = sharePercentages(share, usual);
  const percent = `${Math.round(forecast)}%`;
  const runsOut = `At this pace the subscriptions run out before their reset (forecast ${percent})`;
  const room = `The subscriptions have room (forecast ${percent})`;
  const pause = laterThan(state.now, state.changedAt, AUTO_LIMIT_PAUSE_MS);
  if (forecast > LOWER_ABOVE) {
    if (share <= usual) return { text: `${runsOut}, but this project is within its usual share of the spend (${shareText}, usually ${usualText}).` };
    const text = `${runsOut}, and this project used ${shareText} of the spend in the last 7 days, above its usual ${usualText}.`;
    if (state.subscriptions <= state.min) return { text: `${text} They are at your lower bound.` };
    if (!pause.until && queue.state === "unknown" && state.slotsCut > state.subscriptions - 1 - state.min) return { text: `${text} The decrease waits for a reading of the Slots queue.` };
    return { text, ...pause };
  }
  if (forecast >= RAISE_BELOW) return { text: `The forecast is ${percent}, between ${RAISE_BELOW}% and ${LOWER_ABOVE}%, so the subscriptions ask for no step. This project used ${shareText} of the spend in the last 7 days, usually ${usualText}.` };
  if (share > usual) return { text: `${room}, but this project is above its usual share of the spend (${shareText}, usually ${usualText}).` };
  const text = `${room}, and this project is within its usual share of the spend (${shareText}, usually ${usualText}).`;
  const because = (why: string): AutoReason => ({ text: `${text} ${why}` });
  if (state.subscriptions >= state.max) return because("They are at your upper bound.");
  if (pause.until) return { text, ...pause };
  if (queue.state === "unknown" || (queue.state === "known" && queue.mean >= HOLD_QUEUE)) return because("The Slots queue holds the growth.");
  if (state.slotsCut > 0) return because("The Slots reduction comes off first.");
  if (state.returnedLast) return because("The Slots reduction came off at this check; the next check can consider growth.");
  if (state.refused) return because(`The raise was refused: ${state.refused}`);
  return state.noCardWaiting ? because("No card is waiting for one more slot.") : { text };
}

export function slotsReason(queue: SlotsQueue, state: {
  now: number; min: number; limit: number; slotsCut: number; downAt: string | null; upAt: string | null; returnedLast: boolean; refused: string | undefined;
}): AutoReason | null {
  if (queue.state === "absent" && !state.slotsCut) return null;
  const average = queue.state === "known" ? `On average ${queue.mean.toFixed(1)} heavy runs waited longer than a minute in the last hour. ` : "";
  if (state.refused) return { text: `${average}The reduction could not come off: ${state.refused.replace(/\.$/, "")}. The next check tries again.` };
  if (queue.state !== "known") return { text: "No current reading of the Slots queue: the limit does not grow, and the reduction stays." };
  const say = (text: string, wait: { until?: string } = {}): AutoReason => ({ text: average + text, ...wait });
  if (queue.mean >= CUT_QUEUE) {
    return state.limit <= state.min ? say("The limit is at your lower bound, so the queue takes off no more.")
      : say(`From ${CUT_QUEUE} the limit goes down by 1 every hour.`, laterThan(state.now, state.downAt, SLOTS_STEP_MS));
  }
  if (queue.mean >= HOLD_QUEUE) return say(`From ${HOLD_QUEUE} the limit does not grow.`);
  if (state.returnedLast) return say(`Below ${HOLD_QUEUE} the reduction comes off: the last card came back at this check.`);
  if (!state.slotsCut) return say(`Below ${HOLD_QUEUE} it changes nothing.`);
  const last = (state.downAt ?? "") > (state.upAt ?? "") ? state.downAt : state.upAt;
  return say(`Below ${HOLD_QUEUE} the reduction comes off by 1 every hour.`, laterThan(state.now, last, SLOTS_STEP_MS));
}
