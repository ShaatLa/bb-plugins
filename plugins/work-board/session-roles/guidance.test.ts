import { describe, expect, it } from "vitest";
import type { TaskThread } from "../shared/contract";
import { createRoleGuidance, rolelessLabel } from "./guidance";

const caller = "thr_example";
const link: TaskThread = {
  id: "01J00000000000000000000001", taskId: "01J00000000000000000000002", threadId: caller,
  attachedAt: "", updatedAt: "", presetName: "", title: "Reader", role: null, historicalLead: false, liveStatus: "idle",
};
const input = {
  projectId: "01J00000000000000000000003", taskId: link.taskId, key: "EXA-1", caller, link,
  retired: false, hasLead: true, manager: false, roles: [{ key: "lead", label: "Lead" }, { key: "reader", label: "Reader" }],
  availability: "live" as const,
};

describe("card role guidance", () => {
  it("uses exact role facts and names the authorized correction paths", () => {
    const read = createRoleGuidance();
    const first = read(input);
    expect(first).toContain("No role assigned");
    expect(first).toContain("available role key (reader). Omit threadId.");
    expect(first).toContain("one-use work_board_authorize_session_role_change grant");
    expect(first).toContain("owner uses the role picker on the card");
    expect(read({ ...input, hasLead: false })).toContain("(lead, reader)");
    expect(read({ ...input, link: undefined })).toMatch(/Not attached[\s\S]+Verify/);
    expect(read({ ...input, link: undefined, retired: true })).toContain("Former lead (retired)");
    expect(read({ ...input, link: { ...link, role: "lead", historicalLead: true } })).toContain("Former lead (lead)");
    expect(read({ ...input, link: { ...link, role: "lead" } })).toMatch(/Active lead[\s\S]+Detach a dead attachment/);
    expect(read({ ...input, link: { ...link, role: "executor" } })).toContain("executor, removed");
  });

  const full = "Check your role with bb work-board preflight EXA-1";
  it("reprints on changes, explicit reads, expiry and eviction without caching the role line", () => {
    let now = 0;
    const read = createRoleGuidance(1, 100, () => now);
    expect(read(input)).toContain(full);
    expect(read(input)).toBe("Your role on EXA-1: No role assigned");
    expect(read({ ...input, availability: "unknown" })).toBe("Your role on EXA-1: No role · availability unknown");
    expect(read(input)).toBe("Your role on EXA-1: No role assigned");
    expect(read({ ...input, force: true })).toContain(full);
    expect(read({ ...input, hasLead: false })).toContain("(lead, reader)");
    expect(read(input)).toContain(full);
    now = 100;
    expect(read(input)).toContain(full);
    read({ ...input, taskId: "other" });
    expect(read(input)).toContain(full);
  });

  it("distinguishes roleless unavailable and unknown attachments from live ones", () => {
    const read = createRoleGuidance();
    expect(rolelessLabel()).toBe("No role · availability unknown");
    expect(read({ ...input, availability: "unavailable" })).toContain("No role · unavailable");
    expect(read({ ...input, availability: "unknown" })).not.toContain("Omit threadId");
  });
});
