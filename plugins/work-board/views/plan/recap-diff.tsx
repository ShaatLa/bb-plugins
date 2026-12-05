import { useState } from "react";
import { recapRenderText, type RecapDiffPart } from "../../shared/recap-diff.js";
import { INLINE_LABEL_ATTR, INLINE_REMOVED_ATTR, NO_ANCHOR_ATTR } from "./anchors.js";
import { WorkBoardMarkdown } from "../../components/markdown-links";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** Content that is on screen but not text of the current Recap: removed passages, labels, glyphs and controls. Never quoted, matched or highlighted. */
const NO_ANCHOR = { [NO_ANCHOR_ATTR]: "" };
/** Marks the element that holds one shown part's text; its value is the part's index in the diff. */
export const PART_ATTR = "data-recap-part";
const MARKDOWN = "text-sm [overflow-wrap:anywhere] [&_:is(h1,h2,h3,h4,h5,h6)]:text-sm";

/** A rewritten block shown once: removed words struck through, added words underlined, the rest plain. Its element holds the current block's text. */
function MixedPart({ part, index }: { part: RecapDiffPart; index: number }) {
  const content = part.runs?.map((run, i) => run.kind === "same" ? <span key={i}>{run.text}</span> : run.kind === "removed"
    ? <del key={i} {...NO_ANCHOR} {...{ [INLINE_REMOVED_ATTR]: "" }} className="line-through decoration-destructive/70"><span {...NO_ANCHOR} {...{ [INLINE_LABEL_ATTR]: "" }} className="sr-only">Removed: </span>{run.text}</del>
    : <ins key={i} className="underline decoration-success/70 underline-offset-2"><span {...NO_ANCHOR} {...{ [INLINE_LABEL_ATTR]: "" }} className="sr-only">Added: </span>{run.text}</ins>);
  const syntax = part.syntax!;
  const block = syntax.kind === "heading" ? (() => { const Tag = `h${syntax.level}` as "h1"; return <Tag className="font-semibold">{content}</Tag>; })()
    : syntax.kind === "unordered" ? <ul className="list-disc pl-5"><li>{content}</li></ul>
    : syntax.kind === "ordered" ? <ol start={syntax.start} className="list-decimal pl-5"><li>{content}</li></ol> : <p>{content}</p>;
  return <div {...{ [PART_ATTR]: index }} data-testid="recap-mixed" className={cn(MARKDOWN, "rounded-sm border-l-2 border-primary/40 px-2 py-1")}>{block}</div>;
}

/** One changed part. Marked by a glyph, a text label for assistive technology and the strike-through or underline of its element, never by color alone. */
function ChangedPart({ part, index }: { part: RecapDiffPart; index: number }) {
  const added = part.kind === "added";
  const Tag = added ? "ins" : "del";
  return (
    <Tag {...(added ? {} : NO_ANCHOR)} data-testid={`recap-${part.kind}`} className={cn("flex gap-2 rounded-sm border-l-2 px-2 py-1 no-underline", added ? "border-success bg-success/10" : "border-destructive bg-destructive/10 opacity-90")}>
      <span {...NO_ANCHOR} aria-hidden className="shrink-0 select-none font-mono text-xs font-semibold">{added ? "+" : "−"}</span>
      <span {...NO_ANCHOR} className="sr-only">{added ? "Added:" : "Removed:"}</span>
      <div {...{ [PART_ATTR]: index }} className={cn("min-w-0 flex-1", added ? "[&_*]:underline [&_*]:decoration-success/60 [&_*]:underline-offset-2" : "[&_*]:line-through")}>
        <WorkBoardMarkdown content={recapRenderText(part)} className={MARKDOWN} />
      </div>
    </Tag>
  );
}

function UnchangedPart({ part, index, forceOpen }: { part: RecapDiffPart; index: number; /** A note's passage is in this part: it stays open while the note is. */ forceOpen: boolean }) {
  const [opened, setOpen] = useState(false);
  const open = opened || forceOpen;
  const showLabel = `Show ${part.blocks} unchanged block${part.blocks === 1 ? "" : "s"}`;
  const hideLabel = "Hide unchanged text";
  const label = open ? hideLabel : showLabel;
  return (
    <div data-recap-fold="" className="@container">
      <div className={cn(
        "inline-grid max-w-full grid-cols-1 rounded-md border border-input align-top [interpolate-size:allow-keywords] transition-[width,grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
        open ? "w-full grid-rows-[max-content_1fr]" : "w-fit grid-rows-[max-content_0fr]",
      )}>
        <Button {...NO_ANCHOR} type="button" size="sm" variant="outline" data-testid={open ? undefined : "recap-collapsed"} aria-label={label} aria-expanded={open} disabled={forceOpen} className="h-[22px] justify-self-start border-0 px-2 text-xs" onClick={() => setOpen(!open)}>
          <Icon name={open ? "ChevronUp" : "ChevronDown"} aria-hidden className="size-3" />
          <span data-other-label={open ? showLabel : hideLabel} className="grid text-left after:invisible after:col-start-1 after:row-start-1 after:content-[attr(data-other-label)]">
            <span className="col-start-1 row-start-1">{label}</span>
          </span>
        </Button>
        {/* Size the text at the open width throughout the transition. A closing passage is immediately unavailable to notes and selection. */}
        <div {...(open ? { [PART_ATTR]: index } : NO_ANCHOR)} data-testid={open ? "recap-same" : undefined} aria-hidden={!open || undefined} inert={!open} className="min-h-0 overflow-hidden [contain:inline-size]">
          <WorkBoardMarkdown content={recapRenderText(part)} className={cn(MARKDOWN, "w-[calc(100cqw-2px)] px-2 pb-2 pt-2 text-muted-foreground")} />
        </div>
      </div>
    </div>
  );
}

/**
 * The Recap as a diff against the text the owner last read: added text underlined, removed text struck through, unchanged stretches folded.
 * `openParts` are the indexes of unchanged parts held open (they contain a note's passage).
 */
export function RecapDiff({ parts, openParts }: { parts: readonly RecapDiffPart[]; openParts?: ReadonlySet<number> }) {
  return (
    <div data-testid="recap-diff" className="flex flex-col [&>*+*]:mt-1 [&>*+[data-recap-fold]]:mt-4 [&>[data-recap-fold]+*]:mt-4">
      {parts.map((part, index) => (part.kind === "same" ? <UnchangedPart key={index} part={part} index={index} forceOpen={openParts?.has(index) ?? false} /> : part.kind === "mixed" ? <MixedPart key={index} part={part} index={index} /> : <ChangedPart key={index} part={part} index={index} />))}
    </div>
  );
}
