// An HTML attachment shown as a live page on the card. Agents write these files,
// so the page runs in an iframe with an opaque origin: scripts only, no access to
// bb, its data or cookies. The theme variables and the font match bb's inline
// pages in chat, which is what mockups are written against.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { attachmentDownloadUrl } from "../../shared/attachments.js";
import type { Attachment } from "../../shared/contract.js";
import { formatFileSize } from "../activity/time.js";

const MAX_PAGE_BYTES = 1024 * 1024;
// Page height shown before Show all, as on the approved mockup.
export const CUT_HEIGHT = 215;
// The frame's height before the page reports its own, and what 100vh means.
const VIEWPORT_HEIGHT = 600;

export function isHtmlPage(attachment: Attachment): boolean {
  return (
    /\.html?$/i.test(attachment.fileName) &&
    attachment.sizeBytes <= MAX_PAGE_BYTES
  );
}

// Page variable name, then the bb variable it reads when the two differ.
const THEME_VARIABLES = [
  "background", "foreground", "muted", "muted-foreground", "subtle-foreground",
  "card", "card-foreground:foreground", "popover", "popover-foreground",
  "primary", "primary-foreground", "secondary", "secondary-foreground",
  "accent", "accent-foreground", "border", "input", "ring",
  "surface-raised:surface-raised-solid", "surface-recessed:surface-recessed-solid",
  "brand:timeline-accent", "destructive", "destructive-foreground",
  "destructive-text", "warning", "warning-text", "success", "attention",
  "diff-added", "diff-removed", "shadow-xs", "shadow-sm", "shadow-md",
  "shadow-lg", "radius", "font-sans", "font-mono", "chart-1:timeline-accent",
];
const CHART_COLORS = {
  light: ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
  dark: ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
};

interface Theme {
  appearance: "light" | "dark";
  css: string;
}

function readTheme(): Theme {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const appearance = root.classList.contains("dark") ? "dark" : "light";
  const variables = THEME_VARIABLES.map((entry) => {
    const [name, source = name] = entry.split(":");
    const value = style.getPropertyValue(`--${source}`).trim();
    return value ? `--${name}:${value.replace(/[;{}<>]/g, "")};` : "";
  });
  CHART_COLORS[appearance].forEach((color, index) => {
    variables.push(`--chart-${index + 2}:${color};`);
  });
  return {
    appearance,
    css: `:root{color-scheme:${appearance};${variables.join("")}}`,
  };
}

function useTheme(): Theme {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    const update = () => {
      const next = readTheme();
      setTheme((current) => (current.css === next.css ? current : next));
    };
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    observer.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    update();
    return () => observer.disconnect();
  }, []);
  return theme;
}

function fontFaces(rules: CSSRuleList, found: CSSFontFaceRule[]): void {
  for (const rule of rules) {
    if (typeof CSSFontFaceRule !== "undefined" && rule instanceof CSSFontFaceRule) found.push(rule);
    else if ("cssRules" in rule) fontFaces(rule.cssRules as CSSRuleList, found);
  }
}

const unquote = (value: string) => value.trim().replace(/^["']|["']$/g, "");

// The sandboxed page cannot load bb's font by URL (no CORS for an opaque
// origin), so the faces of the app font travel inside the document.
async function loadFontCss(): Promise<string> {
  const family = unquote(
    getComputedStyle(document.documentElement)
      .getPropertyValue("--font-sans")
      .split(",")[0] ?? "",
  );
  const rules: CSSFontFaceRule[] = [];
  for (const sheet of document.styleSheets) {
    try {
      fontFaces(sheet.cssRules, rules);
    } catch {
      // A cross-origin stylesheet cannot be read.
    }
  }
  const faces = rules
    .filter((rule) => unquote(rule.style.getPropertyValue("font-family")) === family)
    .map(async (rule) => {
      const url = /url\(\s*["']?([^"')]+)/.exec(rule.style.getPropertyValue("src"))?.[1];
      if (!url) return "";
      const response = await fetch(new URL(url, rule.parentStyleSheet?.href ?? document.baseURI));
      if (!response.ok) return "";
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        void response.blob().then((blob) => reader.readAsDataURL(blob), reject);
      });
      const descriptors = ["font-style", "font-weight", "unicode-range"]
        .map((name) => [name, rule.style.getPropertyValue(name)])
        .filter(([, value]) => value)
        .map(([name, value]) => `${name}:${value};`)
        .join("");
      return `@font-face{font-family:"${family}";${descriptors}src:url("${data}")}`;
    });
  return (await Promise.all(faces)).join("");
}

let fontCss: Promise<string> | null = null;
function appFontCss(): Promise<string> {
  fontCss ??= loadFontCss().catch(() => {
    fontCss = null;
    return "";
  });
  return fontCss;
}

// The page loads nothing from the network: it shows only what it carries.
// default-src is also the frame-src that stops the inner frame from navigating.
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:";

// A percentage height would follow the frame. With html at auto it resolves to
// nothing on body, while a fixed body height stays.
const BASE_CSS =
  "html{height:auto!important;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;scrollbar-width:none}html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}";

// Runs inside the page: takes theme changes, keeps links from navigating the
// frame away, and reports the content height. It measures on a timer, because
// content can overflow or appear without resizing the root box. Growth that only
// answers the frame's own growth is not reported: that page is sized by the
// viewport, and following it would never end. CSS vh units are already fixed; this
// still stops sizes set from innerHeight or placed against the viewport.
const BRIDGE = `(function(){
const host = window.parent;
var theme=document.getElementById("bb-theme"),sent,seenHeight,seenView;
addEventListener("message",function(e){if(e.source===host&&e.data&&e.data.type==="bb-theme")theme.textContent=String(e.data.css);});
document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(!a)return;e.preventDefault();var h=a.getAttribute("href");if(h.charAt(0)==="#")location.hash=h;});
function report(){var r=document.documentElement,v=innerHeight,h=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);
if(!h)return;
if(h!==sent){if(!(v>seenView&&h-seenHeight>=v-seenView))host.postMessage({type:"bb-page-height",height:h},"*");sent=h;}
seenHeight=h;seenView=v;}
addEventListener("load",report);
setInterval(report,200);
})();`;

// vh units follow the frame, so such a page would outgrow every height it is
// given. In the page's CSS they resolve against the first height instead.
function fixViewportHeights(html: string): string {
  const page = new DOMParser().parseFromString(html, "text/html");
  const fix = (css: string) =>
    css.replace(
      /(?<=[:\s(,*/+])(-?(?:\d*\.)?\d+)[dsl]?vh\b/gi,
      (_, size: string) => `${(Number(size) * VIEWPORT_HEIGHT) / 100}px`,
    );
  for (const sheet of page.querySelectorAll("style")) sheet.textContent = fix(sheet.textContent ?? "");
  for (const element of page.querySelectorAll("[style]")) {
    element.setAttribute("style", fix(element.getAttribute("style") ?? ""));
  }
  return page.documentElement.outerHTML;
}

export function pageDocument(html: string, themeCss: string, fonts: string): string {
  return `<!doctype html><meta charset="utf-8"><style>${fonts.replace(/<\/style/gi, "")}${BASE_CSS}</style><style id="bb-theme">${themeCss}</style><script>${BRIDGE}</script>${fixViewportHeights(html)}`;
}

// Passes theme changes down and page heights up.
const RELAY = `addEventListener("message",function(e){var page=document.querySelector("iframe").contentWindow;
if(e.source===parent)page.postMessage(e.data,"*");else if(e.source===page)parent.postMessage(e.data,"*");});`;

// The attachment runs one frame down: a page cannot be kept from navigating its
// own frame from inside, but the policy of the frame around it decides where it
// may go. The inner document inherits that policy.
export function frameDocument(page: string): string {
  const srcdoc = page.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><iframe sandbox="allow-scripts" srcdoc="${srcdoc}"></iframe><script>${RELAY}</script>`;
}

export function HtmlAttachment({
  attachment,
  onSave,
  removeButton,
}: {
  attachment: Attachment;
  onSave: () => void;
  removeButton: ReactNode;
}) {
  const theme = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const frame = useRef<HTMLIFrameElement>(null);
  const [page, setPage] = useState<{ document?: string; failed?: boolean }>({});
  const [height, setHeight] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const url = attachmentDownloadUrl(attachment.id);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const [html, fonts] = await Promise.all([response.text(), appFontCss()]);
        if (!cancelled) setPage({ document: frameDocument(pageDocument(html, themeRef.current.css, fonts)) });
      } catch {
        if (!cancelled) setPage({ failed: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url]);

  const sendTheme = () =>
    frame.current?.contentWindow?.postMessage({ type: "bb-theme", css: themeRef.current.css }, "*");
  useEffect(() => void sendTheme(), [theme.css]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as { type?: unknown; height?: unknown } | null;
      if (data?.type !== "bb-page-height" || typeof data.height !== "number") return;
      setHeight(data.height);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const cut = !expanded && height > CUT_HEIGHT;

  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <a
          href={url}
          download={attachment.fileName}
          onClick={(event) => {
            event.preventDefault();
            onSave();
          }}
          className="min-w-0 truncate rounded-sm font-medium text-foreground hover:bg-state-hover"
        >
          {attachment.fileName}
        </a>
        <span className="shrink-0">{formatFileSize(attachment.sizeBytes)}</span>
        <span className="ml-auto flex">{removeButton}</span>
      </div>
      <div
        className="relative p-3.5"
        // The padding (p-3.5 twice) comes on top of the page height.
        style={expanded ? undefined : { maxHeight: `calc(${CUT_HEIGHT}px + 1.75rem)`, overflow: "hidden" }}
      >
        {page.failed ? (
          <p role="alert" className="text-xs text-muted-foreground">Could not load the page.</p>
        ) : page.document === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">Loading…</p>
        ) : (
          <iframe
            ref={frame}
            title={attachment.fileName}
            srcDoc={page.document}
            sandbox="allow-scripts"
            onLoad={sendTheme}
            className="block w-full border-0"
            style={{ height: height || VIEWPORT_HEIGHT, colorScheme: theme.appearance }}
          />
        )}
        {cut ? (
          <div
            className="absolute inset-x-0 bottom-0 flex h-[70px] items-end justify-center pb-2.5"
            style={{ background: "linear-gradient(transparent, var(--background) 75%)" }}
          >
            <button
              type="button"
              className="rounded-md border border-border bg-background px-3 py-1 text-xs text-foreground hover:bg-state-hover"
              onClick={() => setExpanded(true)}
            >
              Show all
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
