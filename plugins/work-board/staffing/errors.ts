export class StaffingError extends Error {}

export function refuse(message: string): never {
  throw new StaffingError(message);
}
