// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TaskLinkMarker } from "./task-link-interceptor";
const input = (threadId: string) => ({ message: { id: `msg_${threadId}`, threadId, role: "user" as const, initiator: "user" as const, turnId: null, createdAt: 0 } });
function surface(threadId: string, opener: () => boolean) {
  const win = document.createElement("div"); win.setAttribute("data-thread-window", "");
  const list = document.createElement("div"); list.setAttribute("data-timeline-row-list", "top-level"); win.append(list);
  const row = document.createElement("div"); row.setAttribute("data-timeline-row-id", threadId); list.append(row); document.body.append(win);
  const slot = renderSlot({ component: TaskLinkMarker }, input(threadId), { experimental_panel: { openTab: opener } });
  row.append(slot.container);
  const link = document.createElement("a"); link.href = "/plugins/work-board/work-board/task/EXA-12"; row.append(link);
  return { win, list, row, link };
}
function click(link: Element, options: MouseEventInit = {}) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...options }); link.dispatchEvent(event); return event.defaultPrevented;
}
afterEach(() => { cleanup(); document.body.replaceChildren(); });
describe("thread message links", () => {
  it("routes task and plan clicks to their own surface including keyboard activation", () => {
    const a = vi.fn(() => true), b = vi.fn(() => true);
    const first = surface("a", a), second = surface("b", b);
    expect(click(first.link)).toBe(true);
    expect(a).toHaveBeenCalledWith(expect.objectContaining({ tab: expect.objectContaining({ id: "task-detail" }), params: { taskKey: "EXA-12" } }));
    expect(b).not.toHaveBeenCalled();
    second.link.href += "/plan";
    expect(click(second.link, { detail: 0 })).toBe(true);
    expect(b).toHaveBeenCalledWith(expect.objectContaining({ tab: expect.objectContaining({ id: "plan" }), params: { taskKey: "EXA-12" } }));
    expect(a).toHaveBeenCalledTimes(1);
  });
  it("does not route a nested chat with a different thread from its containing native window", () => {
    const outer = vi.fn(() => true), inner = vi.fn(() => true);
    const a = surface("outer", outer), b = surface("inner", inner);
    b.win.removeAttribute("data-thread-window");
    a.row.append(b.win);
    expect(click(b.link)).toBe(false);
    expect(inner).not.toHaveBeenCalled();
  });
  it("falls through for modified, external, invalid, target and declined links", () => {
    const open = vi.fn(() => false); const s = surface("a", open);
    expect(click(s.link, { ctrlKey: true })).toBe(false);
    s.link.href = "https://example.com/plugins/work-board/work-board/task/EXA-12"; expect(click(s.link)).toBe(false);
    s.link.href = "/plugins/work-board/work-board/task/bad"; expect(click(s.link)).toBe(false);
    s.link.href = "/plugins/work-board/work-board/task/EXA-12"; s.link.target = "_blank"; expect(click(s.link)).toBe(false);
    s.link.removeAttribute("target"); expect(click(s.link)).toBe(false); expect(open).toHaveBeenCalledTimes(1);
  });
  it("falls through on missing, duplicate, mismatched and nested boundaries", () => {
    const open = vi.fn(() => true); const s = surface("a", open);
    s.win.removeAttribute("data-thread-window"); expect(click(s.link)).toBe(false); s.win.setAttribute("data-thread-window", "");
    s.row.removeAttribute("data-timeline-row-id"); expect(click(s.link)).toBe(false); s.row.setAttribute("data-timeline-row-id", "a");
    const extra = document.createElement("span"); extra.setAttribute("data-work-board-message-marker", "b"); s.row.append(extra); expect(click(s.link)).toBe(false); extra.remove();
    const nested = document.createElement("div"); nested.setAttribute("data-timeline-row-id", "nested"); s.row.append(nested); nested.append(s.link); expect(click(s.link)).toBe(false);
    nested.removeAttribute("data-timeline-row-id"); nested.setAttribute("data-thread-window", ""); expect(click(s.link)).toBe(false);
    s.row.append(s.link); nested.remove();
    const marker = s.row.querySelector("[data-work-board-message-marker]")!;
    marker.removeAttribute("data-work-board-message-marker"); expect(click(s.link)).toBe(false); marker.setAttribute("data-work-board-message-marker", "a");
    const otherRow = document.createElement("div"); otherRow.setAttribute("data-timeline-row-id", "other"); s.list.append(otherRow); otherRow.append(s.link); expect(click(s.link)).toBe(false); s.row.append(s.link); otherRow.remove();
    s.list.removeAttribute("data-timeline-row-list"); expect(click(s.link)).toBe(false); s.list.setAttribute("data-timeline-row-list", "nested"); expect(click(s.link)).toBe(false); s.list.setAttribute("data-timeline-row-list", "top-level");
    const plugin = document.createElement("div"); plugin.setAttribute("data-bb-plugin-root", ""); s.row.append(plugin); plugin.append(s.link); expect(click(s.link)).toBe(false);
    s.row.append(s.link); const host = document.createElement("div"); host.setAttribute("data-bb-plugin-root", ""); s.win.replaceWith(host); host.append(s.win); expect(click(s.link)).toBe(false);
    s.win.append(s.link); expect(click(s.link)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
  it("leaves links inside a plugin root to that plugin, whichever attribute marks it", () => {
    const open = vi.fn(() => true); const s = surface("a", open);
    const plugin = document.createElement("div"); plugin.setAttribute("data-bb-plugin", "other"); s.row.append(plugin); plugin.append(s.link);
    expect(click(s.link)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});
