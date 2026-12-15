import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REAP_PERL } from "./reap-script.js";

it("the cleanup bundled in the host entry is, byte for byte, the Perl helper of the runner", async () => {
  const wrapper = await readFile(join(import.meta.dirname, "slots-run.sh"), "utf8");
  const helper = wrapper.match(/^PL='\n([\s\S]*?)\n'$/m)![1];
  expect(REAP_PERL).toBe(helper);
  expect(REAP_PERL).toContain('if ($mode eq "reap")');
});
