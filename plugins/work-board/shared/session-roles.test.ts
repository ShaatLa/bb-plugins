import { describe, expect, it } from "vitest";
import { reorderRoles, type SessionRole } from "./session-roles.js";

const roles: SessionRole[] = [{ key: "a", label: "A" }, { key: "b", label: "B" }, { key: "c", label: "C" }];
const keys = (list: SessionRole[]) => list.map((role) => role.key);

describe("reorderRoles", () => {
  it("drops a role on a row's top or bottom boundary", () => {
    expect(keys(reorderRoles(roles, "a", 3))).toEqual(["b", "c", "a"]); // bottom of the last row
    expect(keys(reorderRoles(roles, "c", 0))).toEqual(["c", "a", "b"]); // top of the first row
    expect(keys(reorderRoles(roles, "a", 2))).toEqual(["b", "a", "c"]); // bottom of the second row, moving down
    expect(keys(reorderRoles(roles, "c", 1))).toEqual(["a", "c", "b"]); // top of the second row, moving up
  });
  it("returns the same array for the role's own boundaries and for boundaries that do not exist", () => {
    expect(reorderRoles(roles, "b", 1)).toBe(roles); // top of itself
    expect(reorderRoles(roles, "b", 2)).toBe(roles); // bottom of itself
    expect(reorderRoles(roles, "a", 0)).toBe(roles);
    expect(reorderRoles(roles, "c", 3)).toBe(roles);
    expect(reorderRoles(roles, "a", -1)).toBe(roles); // Alt+Up on the first row
    expect(reorderRoles(roles, "c", 4)).toBe(roles); // Alt+Down on the last row
    expect(reorderRoles(roles, "missing", 1)).toBe(roles);
  });
  it("does not change its input", () => {
    reorderRoles(roles, "a", 3);
    expect(keys(roles)).toEqual(["a", "b", "c"]);
  });
});
