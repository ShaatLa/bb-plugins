import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createCardEnrollment } from "./card-admission";
import { createProcessSourceResolver } from "./process-source";
import type { SourceResult } from "./rules-core";

it("keeps the failed origin read and retry advice in the card refusal", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  const source: SourceResult = { projectId: "proj_example", configured: true, enabled: true,
    clonePath: "/clone", branch: "main", head: "a".repeat(40), originHead: null,
    state: "unreachable", reason: "git ls-remote origin failed: permission denied", fetchedAt: null, synced: null };
  const resolveSource = createProcessSourceResolver(bb, { enabled: () => true, get: async () => source });
  const enrollment = createCardEnrollment(bb.storage.database(), resolveSource,
    () => ({ enabled: true, method: "card", templateFile: "brief.md" }));
  await expect(enrollment.resolve("proj_example")).rejects.toThrow(
    /GitHub did not answer successfully: git ls-remote origin failed: permission denied\. Retry\./);
  await harness.lifecycle.dispose();
});
