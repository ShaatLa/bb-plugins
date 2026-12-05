import { useState } from "react";
import type { RecapDiffPart } from "../../shared/recap-diff.js";
import { NO_ANCHOR_ATTR } from "./anchors.js";
import { WorkBoardMarkdown } from "../../components/markdown-links";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** Content that is on screen but not text of the current Recap: removed passages, labels, glyphs and controls. Never quoted, matched or highlighted. */
const NO_ANCHOR = { [NO_ANCHOR_ATTR]: "" };
/** Marks the element that holds one shown part's text; its value is the part's index in the diff. */
export const PART_ATTR = "data-recap-part";
const MARKDOWN = "text-sm [overflow-wrap:anywhere] [&_:is(h1,h2,h3,h4,h5,h6)]:text-sm";
/** Unchanged stretches up to this many blocks stay visible as context; longer ones fold behind a button. */
const CONTEXT_BLOCKS = 2;

/** One changed part. Marked by a glyph, a text label for assistive technology and the strike-through or underline of its element, never by color alone. */
function ChangedPart({ part, index }: { part: RecapDiffPart; index: number }) {
  const added = part.kind === "added";
  const Tag = added ? "ins" : "del";
  return (
    <Tag {...(added ? {} : NO_ANCHOR)} data-testid={`recap-${part.kind}`} className={cn("flex gap-2 rounded-sm border-l-2 px-2 py-1 no-underline", added ? "border-success bg-success/10" : "border-destructive bg-destructive/10 opacity-90")}>
      <span {...NO_ANCHOR} aria-hidden className="shrink-0 select-none font-mono text-xs font-semibold">{added ? "+" : "−"}</span>
      <span {...NO_ANCHOR} className="sr-only">{added ? "Added:" : "Removed:"}</span>
      <div {...{ [PART_ATTR]: index }} className={cn("min-w-0 flex-1", added ? "[&_*]:underline [&_*]:decoration-success/60 [&_*]:underline-offset-2" : "[&_*]:line-through")}>
        <WorkBoardMarkdown content={part.text} className={MARKDOWN} />
      </div>
    </Tag>
  );
}

function UnchangedPart({ part, index, forceOpen }: { part: RecapDiffPart; index: number; /** A note's passage is in this part: it stays open while the note is. */ forceOpen: boolean }) {
  const [opened, setOpen] = useState(false);
  const open = opened || forceOpen;
  if (part.blocks <= CONTEXT_BLOCKS || open)
    return (
      <div {...{ [PART_ATTR]: index }} data-testid="recap-same" className="px-2 text-muted-foreground">
        <WorkBoardMarkdown content={part.text} className={MARKDOWN} />
        {open && part.blocks > CONTEXT_BLOCKS ? <Button {...NO_ANCHOR} type="button" size="sm" variant="outline" aria-expanded disabled={forceOpen} className="h-6 px-2 text-xs" onClick={() => setOpen(false)}>
          <Icon name="ChevronUp" aria-hidden className="size-3" />
          Hide unchanged text
        </Button> : null}
      </div>
    );
  return (
    <Button {...NO_ANCHOR} type="button" size="sm" variant="outline" data-testid="recap-collapsed" aria-expanded={false} className="h-6 px-2 text-xs" onClick={() => setOpen(true)}>
      <Icon name="ChevronDown" aria-hidden className="size-3" />
      {`Show ${part.blocks} unchanged blocks`}
    </Button>
  );
}

/**
 * The Recap as a diff against the text the owner last read: added text underlined, removed text struck through, long unchanged stretches folded.
 * `openParts` are the indexes of unchanged parts held open (they contain a note's passage).
 */
export function RecapDiff({ parts, openParts }: { parts: readonly RecapDiffPart[]; openParts?: ReadonlySet<number> }) {
  return (
    <div data-testid="recap-diff" className="space-y-1">
      {parts.map((part, index) => (part.kind === "same" ? <UnchangedPart key={index} part={part} index={index} forceOpen={openParts?.has(index) ?? false} /> : <ChangedPart key={index} part={part} index={index} />))}
    </div>
  );
}
