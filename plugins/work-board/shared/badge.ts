/** The tooltip of the Work Board navigation badge, which counts the tasks waiting on the owner. */
export const badgeLabel = (count: number) => `${count} ${count === 1 ? "task" : "tasks"} waiting on you`;
