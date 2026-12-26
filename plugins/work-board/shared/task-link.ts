/** In-app route of a task page; bb chat opens it as a normal Markdown link. */
export function taskHref(key: string): string {
  return `/plugins/work-board/work-board/task/${encodeURIComponent(key)}`;
}

/** Inline chat link for a task, e.g. [EXA-12](/plugins/work-board/work-board/task/EXA-12). */
export function taskMarkdownLink(key: string): string {
  return `[${key}](${taskHref(key)})`;
}

/** In-app route of a task's plan page. */
export function taskPlanHref(key: string): string {
  return `${taskHref(key)}/plan`;
}

/** Inline chat link for a task's plan, e.g. [EXA-12 plan](/plugins/work-board/work-board/task/EXA-12/plan). */
export function taskPlanMarkdownLink(key: string): string {
  return `[${key} plan](${taskPlanHref(key)})`;
}

/** Standing guidance for agents in bb projects linked to Work Board. */
export const TASK_LINK_INSTRUCTIONS = `# Work Board task links

When a reply to the person mentions a Work Board task, write its key as an inline Markdown link: [EXA-12](/plugins/work-board/work-board/task/EXA-12) (replace both EXA-12 with the real key). In a thread, clicking it opens a task tab in that thread’s right panel. A plan link opens a separate Plan tab. Plain keys and these links are for bb chat only; GitHub, Slack and task comments use plain keys.

Before starting a task, run \`bb work-board preflight KEY --with-dependencies\` once: it returns every dependency link with your stored role, plan state and waits. Only Done satisfies a predecessor; canceled or reopened tasks remain blockers. Links warn without disabling commands: respect the ordering and report blockers.

When you need the owner, ask on the task, not in chat, with \`bb work-board question add KEY --kind decision|check\`.

Declare each change to an approved plan with \`--kind defect|scope\`.

After an attach or a role change, check your role again with \`bb work-board preflight KEY\`. Use \`bb work-board show KEY --brief --role-guidance\` if you need project role guidance; use \`bb work-board show KEY --brief\` if you need the description.

Open the work-board skill before you take, plan, hand off or ask the owner on a task.`;
