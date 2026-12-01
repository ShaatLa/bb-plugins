import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { assertNoSecrets } from "../shared/secret-guard";

const MESSAGE_REFERENCE = /^@thread:(thr_[A-Za-z0-9_-]+)#msg=(0|[1-9]\d*)$/;

export async function checkOwnerRequest(bb: BbPluginApi, input: string | undefined, signal?: AbortSignal): Promise<string> {
  const request = input?.trim();
  if (!request) throw new Error("An answer from the manager requires --owner-request with the owner's quote or exact message reference");
  if (request.length > 2000) throw new Error("The owner request must be at most 2000 characters");
  assertNoSecrets(request, "owner request");

  const reference = MESSAGE_REFERENCE.exec(request);
  if (!reference) {
    if (/^@thread:[^\s]*$/.test(request)) throw new Error("Name the owner's exact message with @thread:<id>#msg=<number>");
    return request;
  }
  const seq = Number(reference[2]);
  if (!Number.isSafeInteger(seq)) throw new Error("The owner request message number is out of range");
  const deadline = AbortSignal.timeout(1000);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const found = await bb.sdk.threads.message({ threadId: reference[1]!, seq, before: 0, after: 0, signal: readSignal }).catch(() => undefined);
  signal?.throwIfAborted();
  // When the source cannot be read, preserve the reference as the manager's attestation.
  if (found && (found.message.role !== "user" || found.message.initiator !== "user"))
    throw new Error("The referenced message was not sent by the owner");
  return request;
}
