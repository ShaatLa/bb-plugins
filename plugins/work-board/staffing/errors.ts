/** A refusal written for the agent that has to react to it. `code` is a stable machine-readable name; only the `successor` tool answer prints it. */
export class StaffingError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

export function refuse(message: string, code?: string): never {
  throw new StaffingError(message, code);
}

/** Runs one narrow check (a secret scan, say) and gives whatever it refuses with the code, never classifying by message text. */
export function coded(code: string, check: () => void): void {
  try { check(); } catch (error) {
    if (error instanceof StaffingError) throw error;
    throw new StaffingError(error instanceof Error ? error.message : "The value was refused", code);
  }
}
