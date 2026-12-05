import type { BbPluginApi } from "@get-bb/plugin-sdk";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

/** The session's own environment is gone, so the host cannot run a message sent to it: nothing was written and a fresh session is needed. */
export class SessionEnvironmentGoneError extends Error {
  readonly code = "session_environment_gone";
  constructor(readonly threadId: string, readonly environmentId: string, readonly detail: string) {
    super(`Session ${threadId} cannot take messages: its environment ${environmentId} is ${detail}. Start a fresh session instead; nothing was sent`);
    this.name = "SessionEnvironmentGoneError";
  }
}

const codeOf = (error: unknown) => (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined);

// A thread's environment id as the last read showed it: a send to a thread this plugin just read spends no second read. Only a fresh read refuses.
const seen = new Map<string, string | null>();
const SEEN_LIMIT = 500;
export function noteThreadEnvironment(thread: { id: string; environmentId?: string | null }): void {
  seen.delete(thread.id);
  seen.set(thread.id, thread.environmentId ?? null);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value!);
}

/**
 * The definitive state of a session's environment: `gone` for a destroyed one or a typed not-found for the environment the thread names,
 * `ok` otherwise. Any other failure of a read is transient and also `ok`: it never blocks a send, which keeps its own error handling.
 * Pass the thread when it was read already; a thread without an environment has nothing to check. A verdict of `gone` always rests on a fresh thread read.
 */
export async function sessionEnvironmentState(bb: BbPluginApi, threadId: string, known?: Pick<SdkThread, "environmentId">): Promise<{ state: "ok" } | { state: "gone"; environmentId: string; detail: string }> {
  try {
    let environmentId = known ? known.environmentId : seen.get(threadId);
    let fresh = known !== undefined;
    for (;;) {
      if (environmentId === undefined) { const thread = await bb.sdk.threads.get({ threadId }); noteThreadEnvironment(thread); environmentId = thread.environmentId; fresh = true; }
      if (!environmentId) return { state: "ok" };
      let detail: string | undefined;
      try {
        detail = (await bb.sdk.environments.get({ environmentId }))?.status === "destroyed" ? "destroyed" : undefined;
      } catch (error) {
        // Only the host's own typed answer for this environment: a bare transport 404 or a generic not_found proves nothing about it.
        if (codeOf(error) === "environment_not_found") detail = "not found";
      }
      if (!detail) return { state: "ok" };
      if (fresh) return { state: "gone", environmentId, detail };
      environmentId = undefined;
    }
  } catch {
    return { state: "ok" };
  }
}

/** The one check in front of every Work Board send to an existing session; throws `SessionEnvironmentGoneError` before any queue write. */
export async function assertSessionDeliverable(bb: BbPluginApi, threadId: string, known?: Pick<SdkThread, "environmentId">): Promise<void> {
  const result = await sessionEnvironmentState(bb, threadId, known);
  if (result.state === "gone") throw new SessionEnvironmentGoneError(threadId, result.environmentId, result.detail);
}
