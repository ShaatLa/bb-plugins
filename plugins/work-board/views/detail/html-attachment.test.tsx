// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
// @ts-expect-error jsdom ships no type declarations
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../../shared/contract.js";
import { AttachmentsGrid } from "./attachments.js";
import { CUT_HEIGHT, pageDocument } from "./html-attachment.js";

const PAGE = '<button onclick="this.textContent=\'on\'">off</button><script>document.body.dataset.ran="yes"</script>';

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(PAGE)));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function attachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "01JHTML0000000000000000000",
    taskId: "01JTASK00000000000000000AA",
    commentId: null,
    fileName: "mockup.html",
    mime: "application/octet-stream",
    sizeBytes: 4096,
    isImage: false,
    createdAt: "2026-07-16T00:00:00.000Z",
    ...overrides,
  };
}

function grid(...attachments: Attachment[]) {
  return render(
    <AttachmentsGrid attachments={attachments} onRemove={vi.fn()} onError={vi.fn()} />,
  );
}

async function frameOf(screen: ReturnType<typeof grid>, name = "mockup.html") {
  return (await screen.findByTitle(name)) as HTMLIFrameElement;
}

// The card's frame holds the wrapper; the attachment is in the frame inside it.
function innerFrame(frame: HTMLIFrameElement) {
  const wrapper = new DOMParser().parseFromString(frame.getAttribute("srcdoc")!, "text/html");
  return { wrapper, inner: wrapper.querySelector("iframe")! };
}

function report(frame: HTMLIFrameElement, height: number) {
  fireEvent(window, new MessageEvent("message", {
    source: frame.contentWindow,
    data: { type: "bb-page-height", height },
  }));
}

// jsdom has no layout, so the document's height is modelled as a function of the
// viewport, and the reported height becomes the next viewport, as on the card.
function bridge(contentHeight: (viewport: number) => number, html = "") {
  let viewport = 600;
  let tick = () => {};
  const reports: number[] = [];
  const dom = new JSDOM(pageDocument(html, "", ""), {
    runScripts: "dangerously",
    beforeParse(page: Window & typeof globalThis) {
      Object.defineProperty(page, "innerHeight", { get: () => viewport });
      const root = page.HTMLElement.prototype;
      Object.defineProperty(root, "scrollHeight", { get: () => contentHeight(viewport) });
      Object.defineProperty(root, "clientHeight", { get: () => viewport });
      root.getBoundingClientRect = () => ({ height: contentHeight(viewport) }) as DOMRect;
      page.setInterval = ((run: () => void) => { tick = run; return 0; }) as unknown as typeof page.setInterval;
      Object.defineProperty(page, "parent", { configurable: true, writable: true, value: { postMessage: (message: { height: number }) => reports.push(message.height) } });
    },
  });
  const settle = () => {
    for (let step = 0; step < 50; step++) {
      tick();
      viewport = reports.at(-1) ?? viewport;
    }
    return viewport;
  };
  return { reports, settle, close: () => dom.window.close() };
}

describe("HTML attachment bridge", () => {
  it("reports height when the page defines a global parent and exposes Show all", async () => {
    const page = bridge(() => 11_222, "<script>var parent = {};</script>");
    const height = page.settle();
    expect(height).toBe(11_222);
    const screen = grid(attachment());
    const frame = await frameOf(screen);
    report(frame, height);
    expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();
    page.close();
  });

  it("reports content that overflows later without resizing the root box", () => {
    let content = 80;
    const page = bridge(() => content);
    expect(page.settle()).toBe(80);
    content = 11_222;
    expect(page.settle()).toBe(11_222);
    content = 300;
    expect(page.settle()).toBe(300);
    page.close();
  });

  it.each([
    ["as tall as the viewport", (view: number) => view],
    ["the viewport plus a margin", (view: number) => view + 40],
    ["two viewports", (view: number) => view * 2],
    ["a viewport plus content", (view: number) => view + 900],
  ])("stops growing a page %s", (_name, height) => {
    const page = bridge(height);
    const settled = page.settle();
    expect(page.settle()).toBe(settled);
    expect(page.reports.length).toBeLessThanOrEqual(2);
    expect(settled).toBeLessThanOrEqual(1500);
    page.close();
  });
});

describe("HTML attachment page", () => {
  it("runs in a sandbox that allows scripts and withholds the origin", async () => {
    const frame = await frameOf(grid(attachment()));
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    const { wrapper, inner } = innerFrame(frame);
    expect(inner.getAttribute("sandbox")).toBe("allow-scripts");
    expect(inner.getAttribute("srcdoc")).toContain(PAGE);
    expect(
      wrapper.head.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content"),
    ).toMatch(/^default-src 'none';(?!.*frame-src)/);
  });

  it("runs the page's scripts and controls, and takes a theme from its parent", () => {
    const dom = new JSDOM(pageDocument(PAGE, ":root{--foreground:black}", ""), {
      runScripts: "dangerously",
    });
    const page = dom.window as Window & typeof globalThis;
    expect(page.document.body.dataset.ran).toBe("yes");
    const button = page.document.querySelector("button")!;
    button.click();
    expect(button.textContent).toBe("on");
    page.dispatchEvent(new page.MessageEvent("message", {
      source: page.parent,
      data: { type: "bb-theme", css: ":root{--foreground:white}" },
    }));
    expect(page.document.getElementById("bb-theme")!.textContent).toBe(":root{--foreground:white}");
    page.close();
  });

  it("fixes viewport heights in the page's CSS and leaves its text alone", () => {
    const html = '<style>.a{min-height:calc(100vh - 8px)}.h-\\[50vh\\]{height:50dvh}</style><p style="height:.5svh;margin-top:-10lvh">100vh</p><section style=height:100vh></section><pre>style=height:100vh style="height:100vh"</pre>';
    const document = pageDocument(html, "", "");
    expect(document).toContain("<style>.a{min-height:calc(600px - 8px)}.h-\\[50vh\\]{height:300px}</style>");
    expect(document).toContain(
      '<p style="height:3px;margin-top:-60px">100vh</p><section style="height:600px"></section><pre>style=height:100vh style="height:100vh"</pre>',
    );
  });

  it("passes bb's theme variables to the page", async () => {
    document.documentElement.style.setProperty("--foreground", "rgb(1, 2, 3)");
    try {
      const frame = await frameOf(grid(attachment()));
      expect(frame.getAttribute("srcdoc")).toContain("--foreground:rgb(1, 2, 3);");
    } finally {
      document.documentElement.removeAttribute("style");
    }
  });

  it("follows the content height and cuts a tall page until Show all", async () => {
    const screen = grid(attachment());
    const frame = await frameOf(screen);
    const box = `calc(${CUT_HEIGHT}px + 1.75rem)`;
    report(frame, CUT_HEIGHT);
    expect(frame.style.height).toBe(`${CUT_HEIGHT}px`);
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();

    report(frame, 11_222);
    expect(frame.parentElement!.style.maxHeight).toBe(box);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(frame.parentElement!.style.maxHeight).toBe("");
    expect(frame.style.height).toBe("11222px");
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });

  it("keeps a large page and other files as download tiles", () => {
    const screen = grid(
      attachment({ id: "01JBIG00000000000000000000", fileName: "big.html", sizeBytes: 1024 * 1024 + 1 }),
      attachment({ id: "01JNOTE0000000000000000000", fileName: "notes.md", mime: "text/markdown" }),
    );
    expect(screen.container.querySelector("iframe")).toBeNull();
    expect(screen.getByText("big.html")).toBeTruthy();
    expect(screen.getByText("notes.md")).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("recognizes .htm and keeps removal and download on the header", async () => {
    const onRemove = vi.fn().mockResolvedValue(undefined);
    const screen = render(
      <AttachmentsGrid attachments={[attachment({ fileName: "old.HTM" })]} onRemove={onRemove} onError={vi.fn()} />,
    );
    await screen.findByTitle("old.HTM");
    expect(screen.getByRole("link", { name: "old.HTM" }).getAttribute("download")).toBe("old.HTM");
    fireEvent.click(screen.getByLabelText("Remove old.HTM"));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onRemove).toHaveBeenCalledTimes(1));
  });
});
