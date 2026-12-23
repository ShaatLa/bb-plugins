import { expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Inspect shell loops and sleep invocations in fixture source, including generated scripts.
function violations(source: string): string[] {
  const errors: string[] = [];
  for (const line of source.split("\n")) {
    const loop = line.match(/\b(?:while|until)\s+([^;\n]+);\s*do\b/);
    if (loop && /(?:^|\s)-(?:e|s|f)\s/.test(loop[1]) && !/boundedWait|\$\(?\w+\)?[" ]*\s+-(?:ge|gt|le|lt)\s+\d+|deadline/i.test(loop[1])) errors.push("unbounded file loop");
    if (loop && /(?:^|\s)-(?:e|s|f)\s/.test(loop[1]) && /-(?:ge|gt|le|lt)\s+\d+/.test(loop[1]) && !!line.match(/\bdone\s*;([^\n]*)/) && !/^\s*(?:exit\s+[1-9]|false\b|return\s+[1-9])/.test(line.match(/\bdone\s*;([^\n]*)/)![1])) errors.push("timeout falls through");
    for (const m of line.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)\b|["']sleep["']\s*,\s*["'](\d+(?:\.\d+)?)["']/g)) if (Number(m[1] ?? m[2]) > 120) errors.push("long sleep");
  }
  return errors;
}

it("detects unsafe fixture patterns", () => {
  for (const s of ['while [ ! -e "$F" ]; do sleep 0.01; done', 'until [ -s "$F" ]; do sleep 1; done', 'sleep 600', 'exec sleep 600', 'exec "sleep", "600"', "exec 'sleep', '600'", 'i=0; while [ ! -e "$F" ] && [ $i -lt 5 ]; do :; done; echo success']) expect(violations(s).length, s).toBeGreaterThan(0); // guard samples
  for (const s of ['${boundedWait("$F", { predicate: "-e" })}', 'sleep 120', 'exec "sleep", "120"', 'while [ "$1" != -- ]; do shift; done']) expect(violations(s), s).toEqual([]); // guard samples
});

it("keeps fixture waits and sleeps bounded", async () => {
  const files = (await readdir(import.meta.dirname)).filter(name => /\.test\.tsx?$/.test(name) || name === "wrapper-harness.ts");
  const errors = (await Promise.all(files.map(async file => violations((await readFile(join(import.meta.dirname, file), "utf8")).split("\n").filter(line => !line.includes("// guard samples")).join("\n")).map(e => `${file}: ${e}`)))).flat();
  expect(errors).toEqual([]);
});
