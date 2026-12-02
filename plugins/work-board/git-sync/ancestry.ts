/**
 * Which merge commits a run's head contains, answered with as few compare calls as the proof allows.
 *
 * Every fact is one definite compare result: "A is an ancestor of (or equal to) B" or not. Facts never change, so they are kept
 * (bounded) and a failed read records nothing. Neither the branch nor the time of a commit stands in for ancestry. Waits of one
 * repository and base branch are laid out oldest merge first; an adjacent pair is only a chain link once a compare proved it. Within
 * a run of proven links, "head contains merge k" is monotone in k, so one head is placed with a bisection that every wait reuses.
 * Pairs with no proven chain around them fall back to one compare each.
 *
 * A chain link or bisection probe is an optimization on commits that may belong to other waits. If GitHub answers 404 for one (no
 * common ancestor, or a commit it cannot show), that pair is remembered for a while as unavailable so it is not asked again; it is
 * never stored as ancestry, never read as evidence against it, and never stands in for the wait's own pair, which is always read
 * and whose failure stays that wait's. Quota deferral, abort and every other error still stop the read as before.
 */
import { GithubError } from "./github";

export type CompareOps = {
  /** The raw `base...head` compare status, under the sweep's time bound; a rejection records nothing. Chain links are not charged. */
  compare: (base: string, head: string) => Promise<string>;
  /** Called before a compare made on behalf of one wait; false when that wait's compare budget is used up. */
  charge: () => boolean;
};

/** How long an optional pair that GitHub answered 404 is not asked again, and how many such pairs are remembered. */
const UNAVAILABLE_MS = 30 * 60_000, UNAVAILABLE_LIMIT = 4096;

export function createAncestry(limit = 20_000, clock: () => number = Date.now) {
  const facts = new Map<string, boolean>();
  const unavailable = new Map<string, number>();
  const isUnavailable = (id: string) => {
    const until = unavailable.get(id);
    if (until === undefined) return false;
    if (until > clock()) return true;
    unavailable.delete(id);
    return false;
  };
  /** Run an optional compare: a 404 makes the pair unavailable and reads as "no answer" (undefined). */
  async function optional(id: string, read: () => Promise<string>): Promise<string | undefined> {
    if (isUnavailable(id)) return undefined;
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof GithubError && error.status === 404)) throw error;
      unavailable.delete(id);
      unavailable.set(id, clock() + UNAVAILABLE_MS);
      while (unavailable.size > UNAVAILABLE_LIMIT) unavailable.delete(unavailable.keys().next().value!);
      return undefined;
    }
  }
  const key = (repo: string, base: string, head: string) => `${repo}\0${base}\0${head}`;
  const remember = (repo: string, base: string, head: string, value: boolean) => {
    const id = key(repo, base, head);
    facts.delete(id);
    facts.set(id, value);
    while (facts.size > limit) facts.delete(facts.keys().next().value!);
  };
  const known = (repo: string, base: string, head: string) => (base === head ? true : facts.get(key(repo, base, head)));
  /** Record a compare; returns whether it proved `base` an ancestor of `head`, or undefined for a status that proves nothing. */
  function record(repo: string, base: string, head: string, status: string) {
    if (status === "ahead" || status === "identical") return remember(repo, base, head, true), true;
    // `head` is an ancestor of `base`, so `base` is not one of `head` (equal commits would be "identical").
    if (status === "behind") return remember(repo, base, head, false), remember(repo, head, base, true), false;
    if (status === "diverged") return remember(repo, base, head, false), remember(repo, head, base, false), false;
    return undefined;
  }

  /**
   * Whether `head` contains `merge`: true or false when proven, undefined when the wait's compare budget ran out first. `chain` is
   * every waiting merge of the repository, oldest first.
   */
  async function contains(repo: string, chain: readonly string[], merge: string, head: string, ops: CompareOps): Promise<boolean | undefined> {
    const direct = known(repo, merge, head);
    if (direct !== undefined) return direct;
    const compareOne = async (base: string) => {
      const status = await ops.compare(base, head);
      const proven = record(repo, base, head, status);
      return proven ?? (status === "ahead" || status === "identical");
    };
    const index = chain.indexOf(merge);
    if (index < 0 || chain.length < 3) return ops.charge() ? compareOne(merge) : undefined;
    // Links are proven outward from this merge until one is not an ancestor relation; each is compared once, ever.
    const link = async (at: number) => {
      const fact = known(repo, chain[at]!, chain[at + 1]!);
      if (fact !== undefined) return fact;
      const status = await optional(key(repo, chain[at]!, chain[at + 1]!), () => ops.compare(chain[at]!, chain[at + 1]!));
      return status !== undefined && record(repo, chain[at]!, chain[at + 1]!, status) === true;
    };
    let first = index, last = index;
    while (first > 0 && (await link(first - 1))) first--;
    while (last < chain.length - 1 && (await link(last))) last++;
    let lo = first - 1, hi = last + 1;
    for (let at = first; at <= last; at++) {
      const fact = known(repo, chain[at]!, head);
      if (fact === true) lo = Math.max(lo, at);
      else if (fact === false) hi = Math.min(hi, at);
    }
    while (index > lo && index < hi) {
      const middle = (lo + hi) >> 1;
      const probe = chain[middle]!;
      // The probe at the wait's own merge is its own pair: read in full, with its failure the wait's.
      if (probe === merge) return ops.charge() ? compareOne(merge) : undefined;
      const id = key(repo, probe, head);
      // An unavailable probe costs nothing to skip; the wait's own pair is read instead.
      if (!isUnavailable(id) && !ops.charge()) return undefined;
      const status = await optional(id, () => ops.compare(probe, head));
      const proven = status === undefined ? undefined : record(repo, probe, head, status);
      // A probe that proves nothing (404, or a status that says nothing) cannot place the head in the chain: ask about this merge alone.
      if (proven === undefined) return ops.charge() ? compareOne(merge) : undefined;
      if (proven) lo = middle;
      else hi = middle;
    }
    return index <= lo;
  }
  return { contains, size: () => facts.size, unavailable: () => unavailable.size };
}
export type Ancestry = ReturnType<typeof createAncestry>;
