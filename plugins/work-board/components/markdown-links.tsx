import { Markdown } from "@get-bb/plugin-sdk/app";
import { createContext, useContext, type ComponentProps, type MouseEvent as ReactMouseEvent } from "react";
import type { Attachment } from "../shared/contract";
import { attachmentDownloadUrl } from "../shared/attachments";

export const AttachmentLinkPreview = createContext<((id: string) => boolean) | null>(null);

export function useAttachmentLinkPreview(attachments: readonly Attachment[] | undefined, show: (attachment: Attachment) => void) {
  const parent = useContext(AttachmentLinkPreview);
  return (id: string) => {
    const attachment = attachments?.find((item) => item.id === id && item.isImage);
    if (!attachment) return parent?.(id) ?? false;
    show(attachment);
    return true;
  };
}

const BB_ROUTE = /^\/(?:plugins\/[^/]+(?:\/|$)|settings(?:\/|$)|(?:projects\/[^/]+\/)?threads\/thr_[\w-]+\/?$|projects(?:\/[^/]+)?\/?$)/;
const ATTACHMENT_PATH = attachmentDownloadUrl("").split("?")[0];

export function separateLinkUrl(anchor: Element): URL | null {
  const href = anchor.getAttribute("href")?.trim();
  if (!href || href.startsWith("#")) return null;
  let url: URL;
  try { url = new URL(href, anchor.ownerDocument.baseURI); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.origin !== window.location.origin) return /^https?:\/\//i.test(href) ? null : url;
  // Only actual app routes stay in bb. A document-relative path can inherit
  // the current plugin's prefix even when its destination isn't a bb route.
  if ((href.startsWith("/") || /^https?:\/\//i.test(href)) && BB_ROUTE.test(url.pathname)) return null;
  return url;
}

export function openSeparateLink(event: MouseEvent | ReactMouseEvent, preview?: (id: string) => boolean) {
  if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return;
  const anchor = (event.target as Element | null)?.closest?.("a[href]");
  const url = anchor && separateLinkUrl(anchor);
  if (!url) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
      url.origin === window.location.origin && url.pathname === ATTACHMENT_PATH) {
    const id = url.searchParams.get("attachmentId");
    if (id && preview?.(id)) return;
  }
  window.open(url.href, "_blank", "noopener");
}

export function useMarkdownLinkClick() {
  const preview = useContext(AttachmentLinkPreview);
  return (event: ReactMouseEvent) => openSeparateLink(event, preview ?? undefined);
}

export function WorkBoardMarkdown({ inline, ...props }: ComponentProps<typeof Markdown> & { inline?: boolean }) {
  const openLink = useMarkdownLinkClick();
  return <div className={inline ? "inline" : "contents"} onClickCapture={openLink} onAuxClickCapture={openLink}><Markdown {...props} /></div>;
}
