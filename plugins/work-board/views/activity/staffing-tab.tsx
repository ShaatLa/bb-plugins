import { Fragment, type ReactNode } from "react";
import { useOpenThread } from "../../components/open-thread";
import { useThreadNames } from "../../components/thread-names";
import { choiceLabel } from "../../shared/staffing-pair";
import { codeText } from "../../shared/staffing.js";
import type { StaffingEvent, StaffingRoleView, StaffingRoundView, StaffingView } from "../../shared/staffing.js";
import { parseThreadRef } from "../../shared/thread-ref";
import { threadName, threadNamer, threadText } from "./thread-label";

type Name = (id: string) => ReactNode;
const f = (parts: TemplateStringsArray, ...values: ReactNode[]) => <>{parts.map((part, index) => <Fragment key={index}>{part}{values[index]}</Fragment>)}</>;

/** Every bare thread id in the view: actors, proposers, launches and event data alike. */
function threadIds(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === "string") { const ref = parseThreadRef(value); if (ref && ref.label === "") into.add(ref.threadId); }
  else if (value && typeof value === "object") for (const item of Object.values(value)) threadIds(item, into);
  return into;
}

/** One line per event, in the words of the log; a kind this build does not know shows its name. Reasons come from the stored event, never from the live catalog. */
export function describeStaffingEvent(event: StaffingEvent, name: Name = threadName): ReactNode {
  const data = event.data as Record<string, any>;
  const selection = data.pair ? choiceLabel(data.pair) : data.profile;
  const role = event.role ? `${event.role}: ` : "";
  switch (event.kind) {
    case "roles_declared": return f`${name(event.actor)} declared ${(data.roles ?? []).map((item: { role: string; reason: string }) => `${item.role} (${item.reason})`).join(", ")}${data.acting ? " as the acting lead" : ""}`;
    case "planner_selected": return f`${name(event.actor)} selected ${name(data.plannerThreadId)} as the planner: ${data.reason}`;
    case "proposal": return f`${role}${data.side} proposal by ${name(event.actor)}: ${selection}${data.heavy ? " (heavy)" : ""} — ${data.reason}`;
    case "mismatch": return `${role}the proposals differ: lead ${choiceLabel(data.lead)}, planner ${choiceLabel(data.planner)}`;
    case "match": return `${role}both proposals name ${selection}: agreed`;
    case "decision": return f`${role}${name(event.actor)} ${data.how === "lead_accept" ? "accepted the planner's" : "kept the lead's"} ${data.pair ? "pair" : "profile"} ${selection}: ${data.reason}`;
    case "override": return f`${role}${name(event.actor)} overrode the choice with ${selection}: ${data.reason}`;
    case "retry": return f`${role}${name(event.actor)} asked for a new attempt: ${data.reason}`;
    case "claim": return `${role}${data.kind} launch claimed${selection ? ` for ${selection}` : ""} (attempt ${data.attemptId})`;
    case "hold": return `${role}held (${data.code}): ${data.message ?? codeText(data.code)}`;
    case "refusal": return `${role}refused (${data.code}): ${data.message ?? codeText(data.code)}`;
    case "emergency_requested": return f`${role}${name(event.actor)} asked for a manual start${data.acting ? " as the acting lead" : ""}: ${data.reason}`;
    case "successor_requested": return f`${role}${name(event.actor)} asked for a successor to replace ${name(data.previousThreadId)} (attempt ${data.previousAttemptId}; new attempt ${data.attemptId}): ${data.reason}`;
    case "unknown": return `${role}outcome unknown: ${data.message ?? "a session may exist; it is reconciled by attempt id"}`;
    case "started": return f`${role}${data.kind === "emergency" ? "manual start" : "started"} ${name(data.threadId)}${selection ? ` for ${selection}` : ""}: ${data.actual?.providerId}/${data.actual?.modelId} ${data.actual?.effort}${data.actual?.tier ? ` (tier ${data.actual.tier})` : ""}; attachment ${data.attachment}`;
    case "fallback": return `${role}Spawn Gate used another provider: ${data.reason}`;
    case "attachment": return `${role}attachment ${data.attachment}`;
    case "fulfilled_elsewhere": return `${role}already held by a live session; nothing started`;
    case "fulfillment_reopened": return `${role}counted as fulfilled by a session that ran another variant; agreed again`;
    case "fulfilled_retry_requested": return f`${role}${name(event.actor)} asked to start the agreed variant: ${data.reason}`;
    case "superseded": return `Round ended: ${data.detail ?? data.cause}`;
    case "outcome": case "outcome_update": return `${role}outcome v${data.version}: cost ${data.cost?.usd ?? "unavailable"}${data.cost?.partial ? " (partial)" : ""}; ${data.reviewRounds?.value} plan review rounds (whole card)`;
    default: return `${role}${event.kind}`;
  }
}

function Proposal({ label, proposal, name }: { label: string; proposal: StaffingRoleView["leadProposal"]; name: Name }) {
  if (!proposal) return <div className="text-muted-foreground">{label}: not yet</div>;
  return <div><span className="font-medium">{label}:</span> {proposal.pair ? choiceLabel(proposal.pair) : proposal.profile} <span className="text-muted-foreground">— {proposal.reason} ({name(proposal.by)})</span></div>;
}

function RoleCard({ role, name, label }: { role: StaffingRoleView; name: Name; label: Name }) {
  const openThread = useOpenThread();
  const launch = role.launch;
  return (
    <li className="rounded-md border border-border-hairline p-2 text-xs" aria-label={`Role ${role.role}`}>
      <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{role.role}</span><span className="text-muted-foreground">{role.state} · revision {role.revision}</span></div>
      <div className="mt-1 space-y-0.5">
        <Proposal label="Lead" proposal={role.leadProposal} name={name} />
        <Proposal label="Planner" proposal={role.plannerProposal} name={name} />
        <div><span className="font-medium">Effective:</span> {role.effective ? <>{role.effective.pair ? choiceLabel(role.effective.pair) : role.effective.profile} ({role.effective.how.replace("_", " ")} by {name(role.effective.by)})</> : "not agreed"}</div>
        {role.hold ? <div className="text-amber-600" data-testid="staffing-hold">Waiting: {role.hold.code} — {role.hold.message}</div> : null}
        {launch ? (
          <div data-testid="staffing-launch">
            <span className="font-medium">Started:</span>{" "}
            <button type="button" className="underline" onClick={() => openThread(launch.threadId)}>{label(launch.threadId)}</button>
            {" "}with {launch.providerId}/{launch.modelId} {launch.effort}{launch.tier ? ` (tier ${launch.tier})` : ""} · attachment {launch.attachment}
            {launch.placement?.familyKey ? ` · family ${launch.placement.familyKey}` : ""}
            {launch.placement?.hostId ? ` · host ${launch.placement.hostId}` : ""}
            {launch.placement?.environmentId ? ` · environment ${launch.placement.environmentId}` : ""}
            {launch.selectionReason ? ` · ${launch.selectionReason}` : ""}
            {launch.fallbackReason ? ` · fallback: ${launch.fallbackReason}` : ""}
            {launch.successorOf ? <> · successor of {name(launch.successorOf.previousThreadId)} (attempt {launch.successorOf.previousAttemptId}): {launch.successorOf.reason}</> : ""}
          </div>
        ) : role.attempts.some((attempt) => attempt.state === "unknown") ? <div className="text-amber-600">Started: outcome unknown — a session may exist; it is reconciled by attempt id.</div> : null}
      </div>
    </li>
  );
}

function Round({ round, outcomes, name, label }: { round: StaffingRoundView; outcomes: StaffingView["outcomes"]; name: Name; label: Name }) {
  return (
    <div className="space-y-2" data-testid={`staffing-round-${round.number}`}>
      <div className="text-xs text-muted-foreground">Round {round.number} · {round.state}{round.imported ? " · imported" : ""} · declared by {name(round.declaredBy)}{round.acting ? " (manager acting as lead)" : ""}</div>
      <ul className="space-y-2">{round.roles.map((role) => <RoleCard key={role.role} role={role} name={name} label={label} />)}</ul>
      <ol className="space-y-1 border-l border-border-hairline pl-3 text-xs" aria-label={`Round ${round.number} events`}>
        {round.events.map((event) => <li key={event.seq}><span className="text-muted-foreground">{event.createdAt.slice(0, 19).replace("T", " ")}</span> {describeStaffingEvent(event, name)}</li>)}
      </ol>
      {outcomes.filter((entry) => round.roles.some((role) => role.launch?.attemptId === entry.attemptId)).length ? <div className="text-xs text-muted-foreground">Outcomes are in the log above.</div> : null}
    </div>
  );
}

/** The card's staffing round: the current one first, older ones below, every event in committed order. Reads only the stored log, so an imported card renders with no live Spawn Gate. */
export function StaffingTab({ view }: { view: StaffingView }) {
  const [current, ...older] = view.rounds;
  // Titles come from the shared batched lookup; a thread it cannot name keeps its id. Every thread name opens its thread.
  const titles = useThreadNames([...threadIds(view)]);
  const name = threadNamer(titles, useOpenThread()), label = threadText(titles);
  return (
    <div className="space-y-4" role="tabpanel" aria-label="Staffing">
      {!current ? (
        <div className="text-xs text-muted-foreground" data-testid="staffing-missing">
          {view.missingDeclaration ? "The plan is approved, but the lead has not declared the roles yet." : "No staffing round yet."}
        </div>
      ) : <Round round={current} outcomes={view.outcomes} name={name} label={label} />}
      {older.length ? (
        <details className="text-xs"><summary className="cursor-pointer text-muted-foreground">Earlier rounds ({older.length})</summary>
          <div className="mt-2 space-y-4">{older.map((round) => <Round key={round.id} round={round} outcomes={view.outcomes} name={name} label={label} />)}</div>
        </details>
      ) : null}
    </div>
  );
}
