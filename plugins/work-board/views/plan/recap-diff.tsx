import { useState } from "react";
import { diffRecap, type RecapDiffPart } from "../../shared/recap-diff.js";
import { WorkBoardMarkdown } from "../../components/markdown-links";
import { cn } from "@/lib/utils";

const MARKDOWN = "text-sm [overflow-wrap:anywhere] [&_:is(h1,h2,h3,h4,h5,h6)]:text-sm";
/** Unchanged stretches up to this many blocks stay visible as context; longer ones fold behind a button. */
const CONTEXT_BLOCKS = 2;

/** One changed part. Marked by a glyph, a text label for assistive technology and the strike-through or underline of its element, never by color alone. */
function ChangedPart({ part }: { part: RecapDiffPart }) {
  const added = part.kind === "added";
  const Tag = added ? "ins" : "del";
  return (
    <Tag data-testid={`recap-${part.kind}`} className={cn("flex gap-2 rounded-sm border-l-2 px-2 py-1 no-underline", added ? "border-success bg-success/10" : "border-destructive bg-destructive/10 opacity-90")}>
      <span aria-hidden className="shrink-0 select-none font-mono text-xs font-semibold">{added ? "+" : "−"}</span>
      <span className="sr-only">{added ? "Added:" : "Removed:"}</span>
      <div className={cn("min-w-0 flex-1", added ? "[&_*]:underline [&_*]:decoration-success/60 [&_*]:underline-offset-2" : "[&_*]:line-through")}>
        <WorkBoardMarkdown content={part.text} className={MARKDOWN} />
      </div>
    </Tag>
  );
}

function UnchangedPart({ part }: { part: RecapDiffPart }) {
  const [open, setOpen] = useState(false);
  if (part.blocks <= CONTEXT_BLOCKS || open)
    return (
      <div data-testid="recap-same" className="px-2 text-muted-foreground">
        <WorkBoardMarkdown content={part.text} className={MARKDOWN} />
        {open ? <button type="button" aria-expanded className="text-xs underline" onClick={() => setOpen(false)}>Hide unchanged text</button> : null}
      </div>
    );
  return (
    <button type="button" data-testid="recap-collapsed" aria-expanded={false} className="w-full rounded-sm border border-dashed border-border px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/50" onClick={() => setOpen(true)}>
      {`Show ${part.blocks} unchanged blocks`}
    </button>
  );
}

/** The Recap as a diff against the text the owner last read: added text underlined, removed text struck through, long unchanged stretches folded. */
export function RecapDiff({ before, after }: { before: string; after: string }) {
  const parts = diffRecap(before, after);
  return (
    <div data-testid="recap-diff" className="space-y-1">
      {parts.map((part, index) => (part.kind === "same" ? <UnchangedPart key={index} part={part} /> : <ChangedPart key={index} part={part} />))}
    </div>
  );
}
