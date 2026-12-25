import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const noDecisions = {
  latestDecision: null, latestOwnerAnswer: null, earlierDecisionCount: 0, earlierOwnerAnswerCount: 0,
  decisionHistoryCommand: "bb work-board decision list EXA-1 --json",
  ownerAnswerHistoryCommand: "bb work-board question list EXA-1 --json",
};

export const reportTypes = { projectId: "tracker_example", types: [
  { kind: "ready-install", when: "The lead released\nthe commit.", recipient: "manager" },
  { kind: "working", when: null, recipient: "none" },
] };

/** A stand-in bb CLI for tests: each read answers from `<name>.json` and is logged to `calls`. */
export async function fakeBoard(cli: string, dir: string, responses: Record<string, unknown> = {}) {
  await mkdir(dir, { recursive: true });
  const set = (name: string, value: unknown) => writeFile(join(dir, `${name}.json`), JSON.stringify(value));
  await Promise.all(Object.entries({ decision: noDecisions, "report-types": reportTypes, dod: { dod: null }, list: { tasks: [] }, ...responses })
    .map(([name, value]) => set(name, value)));
  await writeFile(cli, `#!/bin/sh
if [ "$1" = thread ]; then name="thread-$3"
elif [ "$2" = plan ]; then name="plan-$3"
elif [ "$2" = pr ]; then name="pr-$4"
elif [ "$2" = rpc ]; then name="threads-$(sed -n 's/.*"taskId": *"\\([^"]*\\)".*/\\1/p')"
else name="$2"; fi
printf '%s\\n' "$*" >> '${dir}/calls'
cat '${dir}'/"$name.json"
`, { mode: 0o755 });
  return set;
}
