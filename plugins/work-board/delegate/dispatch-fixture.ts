import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { agentTarget, dispatchToTarget } from ".";

/** A launch of one fixed agent on a card, for tests of what a launch does to the card and its slot. */
export const spawnOnCard = (bb: BbPluginApi, store: TasksApiStore, input: Parameters<typeof dispatchToTarget>[2]) =>
  dispatchToTarget(bb, store, input, { ...agentTarget({ providerId: "claude-code", model: "claude-sonnet-5", reasoningLevel: "high", serviceTier: "fast", permissionMode: "full" }), name: "Test worker" });
