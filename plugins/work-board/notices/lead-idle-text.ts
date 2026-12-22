// The fixed last sentences of the stopped-lead notices. No imports, so every queue writer can read them without a cycle.

export const LEAD_REMINDER_TAIL = "Continue the work, or record what you wait for on the card (a report, a pause or a question). The manager is told if you stay stopped.";
export const LEAD_MANAGER_TAIL = "Check each card: find out what its lead waits for, or move it.";

/** A stopped-lead notice: its queued row is never extended, so it can be recognised, withdrawn and judged on its own. */
export const isLeadIdleText = (text: string) => isLeadReminderText(text) || text.includes(LEAD_MANAGER_TAIL);
/** The reminder to a lead, as distinct from the escalation to the manager. */
export const isLeadReminderText = (text: string) => text.includes(LEAD_REMINDER_TAIL);
