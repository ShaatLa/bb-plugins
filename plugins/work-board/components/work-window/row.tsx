import { FastTrack } from "../fast-track";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The row every section shares: a narrow cell (dot or number), the card on one line, its status; a second line only when there is one. */
export const ROW = "group/row relative grid min-h-7 grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-1 hover:bg-state-hover focus-within:bg-state-hover";
export const LINE = "col-span-2 col-start-2 flex min-w-0 items-start gap-1.5 text-[11px] leading-4 text-muted-foreground";

export function CardTitle({ cardKey, title, tip, onOpen, fastTrack, className, ...rest }: { cardKey: string; title?: string | undefined; tip?: string | undefined; onOpen: () => void; fastTrack?: boolean | undefined } & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "title">) {
  return (
    <div className={cn("relative col-start-2 flex min-w-0 items-center gap-1", className)}>
      <button type="button" data-card {...rest} title={[title ? `${cardKey} · ${title}` : cardKey, tip].filter(Boolean).join("\n")} onClick={onOpen}
        className="absolute inset-0 w-full cursor-pointer rounded-sm text-left focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring">
        <span className="sr-only">{cardKey}{title ? ` ${title}` : ""}</span>
      </button>
      <span aria-hidden="true" className="pointer-events-none shrink-0 font-medium">{cardKey}</span>
      {fastTrack ? <FastTrack iconOnly /> : null}
      {title ? <span aria-hidden="true" className="pointer-events-none min-w-0 truncate text-muted-foreground">{title}</span> : null}
    </div>
  );
}

const TAGS = { Urgent: "border-destructive text-destructive", "Last step": "border-[var(--brand,#2563eb)] text-[var(--brand,#2563eb)]", Next: "border-border text-foreground" } as const;
export function Tag({ kind }: { kind: keyof typeof TAGS }) {
  return <span className={cn("inline-block rounded border px-1 text-[11px] font-medium leading-[15px]", TAGS[kind])}>{kind}</span>;
}

/** The right side of a row. */
export function Status({ children, className }: { children?: ReactNode; className?: string | undefined }) {
  return <span className={cn("col-start-3 flex items-center gap-1.5 whitespace-nowrap text-muted-foreground", className)}>{children}</span>;
}

/** A section with a header that stays on top while its rows scroll under it. */
export function Section({ title, count, over, aside, children }: { title: string; count: ReactNode; over?: boolean | undefined; aside?: ReactNode; children?: ReactNode }) {
  return (
    <section aria-label={title} className="border-border [&+section]:border-t">
      <div className="sticky top-0 z-10 flex min-h-[34px] items-center gap-2 bg-popover px-3 py-1">
        <h2 className="text-[13px] font-semibold">{title}</h2>
        <span data-state={over ? "warning" : undefined} className={cn("tabular-nums", over ? "font-medium text-warning" : "text-muted-foreground")}>{count}</span>
        {aside}
      </div>
      <div className="pb-1.5">{children}</div>
    </section>
  );
}

export function Note({ children, warn }: { children: ReactNode; warn?: boolean }) {
  return <p className={cn("px-3 pb-1.5", warn ? "text-warning" : "text-muted-foreground")}>{children}</p>;
}
