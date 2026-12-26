import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

export function FastTrackIcon({ className = "size-3" }: { className?: string }) {
  return <svg aria-hidden="true" viewBox="0 0 16 16" className={`${className} fill-current`}><path d="M2 3.5v9L8 8zM8 3.5v9L14 8z" /></svg>;
}

export function FastTrack({ iconOnly = false }: { iconOnly?: boolean }) {
  return <TooltipProvider delayDuration={300}><Tooltip disableHoverableContent><TooltipTrigger asChild>
    <span tabIndex={0} role={iconOnly ? "img" : undefined} aria-label={iconOnly ? "Fast Track" : undefined} title=""
      className={iconOnly ? "relative inline-flex shrink-0 rounded text-foreground focus-visible:outline focus-visible:outline-ring" : "relative inline-flex h-[18px] shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 text-[11px] font-medium text-foreground focus-visible:outline focus-visible:outline-ring"}>
      <FastTrackIcon />{iconOnly ? null : "Fast Track"}
    </span>
  </TooltipTrigger><TooltipContent>Fast Track: goes to development without a separate plan</TooltipContent></Tooltip></TooltipProvider>;
}
