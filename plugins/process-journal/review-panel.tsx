import { experimental_Icon as Icon, Markdown } from "@get-bb/plugin-sdk/app";
import type { Proposal, ReviewRound, ReviewStage, ReviewSummary } from "./contract";
import { tableBox } from "./controls";

const stageNames: Record<ReviewStage, string> = { hypothesis: "Hypothesis", result: "Result" };
const labels: Record<ReviewRound["status"], string> = {
  pending: "Awaiting reviewer", approved: "Approved", changes_requested: "Changes requested", superseded: "Needs a new review",
};

export function reviewBadge(proposal: Proposal, summary: ReviewSummary | undefined, incidentOnly: boolean) {
  if (!summary || ["kept", "reverted", "withdrawn"].includes(proposal.state)) return;
  const stage = proposal.state === "proposed" || (!summary.legacy && summary.hypothesis?.status !== "approved")
    ? "hypothesis" : "result";
  const current = summary[stage];
  // Review is optional in an incident-only project, so a missing or outdated one is not a status.
  if (incidentOnly && (!current || current.status === "superseded")) return;
  return `${stageNames[stage]} · ${current ? labels[current.status] : "Review required"}`;
}

export function ReviewPanel({ className, summary, rounds, incidentOnly, date }: {
  className: string; summary: ReviewSummary; rounds: ReviewRound[]; incidentOnly: boolean; date: (value: number) => string;
}) {
  const label = (status: ReviewRound["status"]) => incidentOnly && status === "superseded" ? "Superseded" : labels[status];
  return <section className={className} aria-label="Independent review">
    <h3 className="text-base font-semibold">Independent review</h3>
    <dl className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
      <div><dt className="text-xs text-muted-foreground">Reviewer</dt>
        <dd className="min-w-0 break-words">{summary.reviewerId
          ? <Markdown className="[&_p]:m-0" content={`@thread:${summary.reviewerId}`} /> : "Unassigned"}</dd></div>
      {(Object.keys(stageNames) as ReviewStage[]).map(stage => <div key={stage}>
        <dt className="text-xs text-muted-foreground">{stageNames[stage]}</dt>
        <dd>{summary[stage] ? label(summary[stage].status) : "Not submitted"}</dd>
      </div>)}
    </dl>
    {summary.legacy && !incidentOnly && <p className="text-sm text-muted-foreground">
      This experiment began before hypothesis reviews were introduced. A result review is required to keep it.
    </p>}
    {rounds.map(round => {
      const { experiment, stage } = round.snapshot;
      const current = summary[stage];
      const status = current?.version === round.version ? current.status : round.status;
      return <details key={`${stage}:${round.version}`} className="group rounded-md border border-input bg-background">
        <summary className="flex min-h-8 cursor-pointer list-none items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm hover:bg-state-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <span>{stageNames[stage]} v{round.version} · {label(status)}</span>
          <Icon name="ChevronDown" aria-hidden className="size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform group-open:rotate-180" />
        </summary>
        <div className={`${tableBox} space-y-3 break-words border-t border-border-hairline p-3`}>
          <Markdown className="text-xs text-muted-foreground [&_p]:m-0"
            content={`@thread:${round.submittedBy} submitted ${date(round.submittedAt)} · Reviewer @thread:${round.reviewerId}`} />
          {status === "pending" && round.delivery !== "sent" &&
            <p className="text-sm text-muted-foreground">Delivery · {round.delivery}</p>}
          {round.feedback && <div className={`${tableBox} rounded-md bg-muted/35 p-2.5`}>
            <p className="text-xs font-medium">
              Reviewer feedback{round.verdict && ` · ${labels[round.verdict]}`}{round.decidedAt && ` · ${date(round.decidedAt)}`}
            </p>
            <Markdown content={round.feedback} />
          </div>}
          {round.snapshot.stage === "result" && <>
            <div><h4 className="font-medium">Conclusion</h4><Markdown content={round.snapshot.conclusion} /></div>
            <ul className="space-y-2">{round.snapshot.observations.map(observation => <li key={observation.seq}
              className={`${tableBox} rounded-md border border-border-hairline p-2`}>
              <p className="text-xs text-muted-foreground">Observation #{observation.seq} · {date(observation.at)}</p>
              {observation.observation.value !== undefined && <p>{observation.observation.value} {observation.unit}</p>}
              {observation.observation.note && <Markdown content={observation.observation.note} />}
              <ReviewLinks links={observation.observation.evidence} />
            </li>)}</ul>
          </>}
          <div className="space-y-1">
            <h4 className="font-medium">{experiment.title}</h4>
            <Markdown content={experiment.hypothesis} />
            <p className="font-medium">Incident · {experiment.entry.title}</p>
            <Markdown content={experiment.entry.failure} />
            <Markdown content={experiment.entry.gap} />
            <ReviewLinks links={[...experiment.entry.links, ...experiment.links]} />
            <p className="font-medium">Metric</p>
            <Markdown content={experiment.metric.definition} />
            {experiment.metric.baseline !== undefined &&
              <p>Baseline · {experiment.metric.baseline} {experiment.metric.unit}</p>}
            {experiment.metric.target !== undefined &&
              <p>Target · {experiment.metric.target} {experiment.metric.unit}</p>}
            {experiment.metric.command && <p>Metric command · <code>{experiment.metric.command}</code></p>}
            <p className="font-medium">Rollback condition</p>
            <Markdown content={experiment.rollbackCondition} />
          </div>
        </div>
      </details>;
    })}
  </section>;
}

function ReviewLinks({ links }: { links?: string[] }) {
  return links?.length ? <ul className="space-y-1">
    {[...new Set(links)].map(link => <li key={link}>
      <a className="break-all underline" href={link} target="_blank" rel="noreferrer">{link}</a>
    </li>)}
  </ul> : null;
}
