// A trimmed copy of BB's dialog: a centred modal, or a bottom drawer on a narrow screen. Controlled only.
import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { cn } from "../../lib/utils";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { Icon } from "./icon";
import { ResponsiveDrawerShell, useResponsiveRoot } from "./responsive-overlay";

export function Dialog({ title, description, onClose, children }: {
  title: string; description?: React.ReactNode; onClose: () => void; children: React.ReactNode;
}) {
  const scopeProps = usePortalScopeProps();
  const { isCompactViewport, onOpenChange } = useResponsiveRoot(true, open => { if (!open) onClose(); });
  const titleId = React.useId();
  if (isCompactViewport) {
    return <ResponsiveDrawerShell open onOpenChange={onOpenChange} labelledBy={titleId}>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto px-4 pt-2 pb-4">
        <div className="space-y-1.5">
          <h2 id={titleId} className="text-base font-semibold leading-none tracking-tight">{title}</h2>
          {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
        </div>
        {children}
      </div>
    </ResponsiveDrawerShell>;
  }
  return <DialogPrimitive.Root open onOpenChange={onOpenChange}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay {...scopeProps} className="fixed inset-0 z-50 bg-black/40" />
      <DialogPrimitive.Content {...scopeProps} {...(description ? {} : { "aria-describedby": undefined })}
        className={cn("fixed left-[50%] top-[50%] z-50 grid max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl grid-cols-[minmax(0,1fr)]",
          "translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto rounded-lg border bg-background p-6 text-sm shadow-sm")}>
        <div className="flex flex-col space-y-1.5 pr-6 text-left">
          <DialogPrimitive.Title className="text-base font-semibold leading-none tracking-tight">{title}</DialogPrimitive.Title>
          {description ? <DialogPrimitive.Description className="text-sm text-muted-foreground">{description}</DialogPrimitive.Description> : null}
        </div>
        {children}
        <DialogPrimitive.Close className="absolute right-4 top-4 cursor-pointer rounded-sm opacity-70 hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring">
          <Icon name="X" className="h-4 w-4" />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

export function DialogFooter({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{children}</div>;
}
