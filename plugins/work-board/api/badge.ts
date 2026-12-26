import { WAITING_ON_OWNER } from "../db/waiting-on-owner";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** The tasks waiting on the owner: what the navigation badge counts. */
export const navigationBadgeCount = (bb: BbPluginApi): number =>
  bb.storage.database().prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM tasks t WHERE ${WAITING_ON_OWNER}`).get()!.count;
