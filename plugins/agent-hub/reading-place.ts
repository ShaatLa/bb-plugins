// Where the reader of the chat is, by one rule. The reading place is the end, or a block and its offset from the view's top.
// Only a move changes it: the reader's scrolling, a jump, opening a chat, Scroll to latest, opening or closing a message.
// Every layout change (width, height, content, pictures, older or newer pages, the composer stack, back from hidden) only
// restores it, and never picks another block; only an older page is made up for from below (expectOlder). The browser's own
// scroll anchoring is off in this chat.

// Within this many pixels of the end the chat counts as scrolled to the bottom (sub-pixel rounding only): there it follows
// new messages; scrolled up even a little, nothing moves.
export const AT_BOTTOM = 2;
export const atEnd = (node: HTMLElement) => node.scrollHeight - node.scrollTop - node.clientHeight <= AT_BOTTOM;
export const rowOf = (id: string) => `[aria-label=History] [data-history-ids~="${CSS.escape(id)}"]`;
export const HISTORY_ROWS = '[aria-label=History] [data-history-ids]';
// Loaded or not: what grows when it loads is never the block, nor is anything inside it (a file name standing in for it).
const PICTURE = 'img,iframe,video,[data-answers-image]';
// How much of its end a block that no longer reaches the view shows.
const LAST_LINES = 48;

export type RowsInView = { view: number; bottom: number; first?: { row: HTMLElement; top: number }; next?: HTMLElement; shown: HTMLElement[]; rects: Map<Element, DOMRect> };
// The history rows on screen, reading each row's box once. A row sliding in can sit below the view ahead of one still in
// it, so every row is looked at. first: the row crossing the view's top (the first ending below it); next: the row after it.
// read, scrolled: boxes already read this frame and how far the chat scrolled since, so no row is read twice.
export function rowsInView(node: HTMLElement, read?: RowsInView['rects'], scrolled = 0): RowsInView {
  const box = node.getBoundingClientRect(), shown: HTMLElement[] = [], rects = new Map<Element, DOMRect>();
  let first: RowsInView['first'], next: HTMLElement | undefined;
  for (const row of Array.from(node.querySelectorAll<HTMLElement>(HISTORY_ROWS))) {
    const known = read?.get(row), rect = known ? { top: known.top - scrolled, bottom: known.bottom - scrolled, height: known.height, width: known.width } as DOMRect : row.getBoundingClientRect();
    rects.set(row, rect);
    if (rect.bottom <= box.top + 1) continue;
    if (!first) first = { row, top: rect.top };
    else if (!next && !first.row.contains(row)) next = row;
    if (rect.top < box.bottom - 1) shown.push(row);
  }
  return { view: box.top, bottom: box.top + node.clientHeight, first, next, shown, rects };
}

// seen: where the block really is, which differs from offset while the chat is too short to put it there. height: as noted.
type Block = { el: HTMLElement; id: string; itemId?: string; offset: number; itemOffset: number; rowOffset: number; seen: number; height: number };

// An element with no box of its own (display: contents, or hidden) reads all zeros.
const boxed = (rect: DOMRect) => rect.width > 0 || rect.top !== rect.bottom;
const hasText = (element: Element) => Array.from(element.childNodes).some(child => child.nodeType === Node.TEXT_NODE && !!child.textContent?.trim());

// The block the reader's place is kept by: the first one starting at or below the view's top, so that whatever grows above
// it is made up for. But text crossing the top stays put when a picture follows it before that block, and when nothing
// starts in view it is the deepest block crossing the top.
function pick(rows: RowsInView): Block | null {
  const { view, bottom, first, next, rects } = rows;
  if (!first) return null;
  let found: HTMLElement | undefined, crossing = first.row, text: HTMLElement | undefined, abovePicture: HTMLElement | undefined;
  const rectOf = (element: Element) => rects.get(element) ?? element.getBoundingClientRect();
  // Inside the crossing row, a box around a picture is not the block either: the picture would grow inside it and push
  // down what follows.
  const around = (element: Element) => !!element.querySelector(PICTURE) && !hasText(element);
  const visit = (child: HTMLElement): boolean => {
    const rect = rectOf(child);
    if (child.matches(PICTURE)) { if (boxed(rect) && rect.top >= view - 1 && rect.top < bottom - 1) abovePicture ??= text; return false; }
    if (!boxed(rect)) return walk(child);
    if (rect.top >= view - 1) { if (around(child) && rect.top < bottom - 1) return walk(child); found = child; return true; }
    if (rect.bottom <= view + 1) return false;
    crossing = child;
    if (hasText(child)) text = child;
    return walk(child);
  };
  const walk = (parent: Element): boolean => (Array.from(parent.children) as HTMLElement[]).some(visit);
  // A row that starts in view is the block: what grows in it grows downwards.
  if (first.top >= view - 1) found = first.row;
  else if (!walk(first.row)) found = next;
  if (found && rectOf(found).top >= bottom - 1) found = undefined;
  const el = abovePicture ?? found ?? crossing;
  const row = next?.contains(el) ? next : first.row;
  const items = Array.from(row.querySelectorAll<HTMLElement>('[data-item-id]'));
  const within = el.closest<HTMLElement>('[data-item-id]');
  const item = within && row.contains(within) ? within : items.find(candidate => candidate.getBoundingClientRect().bottom > view + 1) ?? items[0];
  const itemId = item?.dataset.itemId, ids = row.dataset.historyIds!.split(' ');
  const box = rectOf(el), offset = box.top - view, rowOffset = rectOf(row).top - view;
  return { el, id: ids.find(id => id === itemId || id === `${itemId}:answer`) ?? ids[0]!, itemId, offset, seen: offset, height: box.bottom - box.top, rowOffset, itemOffset: item ? rectOf(item).top - view : rowOffset };
}

// A block rendered anew is found in its row by the history id (":answer" keeps the halves of a split exchange apart), then
// by the item inside that row. An update that moved into or out of a background updates group is found by its item.
function locate(node: HTMLElement, block: Block) {
  const itemSelector = block.itemId && `[data-item-id="${CSS.escape(block.itemId)}"]`;
  if (itemSelector) {
    const item = node.querySelector<HTMLElement>(`[aria-label=History] ${itemSelector}`);
    if (item?.closest('[data-update-group]')) {
      if (!block.el.isConnected || !item.contains(block.el)) { block.el = item; block.offset = block.itemOffset; }
      return block.el;
    }
  }
  if (block.el.isConnected) return block.el;
  const row = node.querySelector<HTMLElement>(rowOf(block.id));
  if (!row) return null;
  const item = itemSelector ? row.querySelector<HTMLElement>(itemSelector) : null;
  block.el = item ?? row;
  block.offset = item ? block.itemOffset : block.rowOffset;
  return block.el;
}

// The outermost history row around an element: a card inside a row carries history ids of its own.
const outer = (row: HTMLElement) => row.parentElement?.closest<HTMLElement>('[data-history-ids]') ?? row;

export function createReadingPlace() {
  // end and block are the place; placed: there is one. known: the offset this module last left, at that width, so another
  // one is a move.
  let placed = false, end = false, block: Block | null = null, known = 0, width = 0;
  const leave = (node: HTMLElement) => { known = node.scrollTop; width = node.clientWidth; };
  // Set while an older page is on its way into the chat: the lower edge of the lowest row in view, and how to find it again.
  let below: { find: string; offset: number } | null = null;
  // moved: a move was made up for by a restore and its block is still to be picked. judge: the next restore says whether
  // opening or closing a message left the reader at the end. flying: Scroll to latest is under way. hidden: read all zeros.
  let moved = false, judge = false, flying = false, hidden = false;

  const note = (node: HTMLElement, rows = rowsInView(node)) => { placed = true; moved = false; end = atEnd(node); block = pick(rows); leave(node); };
  const smooth = (node: HTMLElement) => node.scrollTo?.({ top: node.scrollHeight, behavior: 'smooth' });
  const land = (node: HTMLElement, rows?: RowsInView) => { flying = false; note(node, rows); end = true; };
  // How far the reader scrolled since the offset was left. The browser clamping it to a shorter chat is not the reader,
  // nor is anything it did to the offset while the width changed (it may clamp, then lay out longer again).
  const scrolled = (node: HTMLElement) => {
    const top = node.scrollTop, max = node.scrollHeight - node.clientHeight;
    return node.clientWidth !== width || Math.abs(top - known) < 0.5 || (known > max && top >= max - 1) ? 0 : top - known;
  };
  // Writes the offset the place asks for. A place the chat is too short to reach stays noted for the next layout.
  const apply = (node: HTMLElement, stay: boolean, read?: RowsInView['rects']) => {
    const el = block && locate(node, block), before = node.scrollTop;
    if (end && !stay) {
      // a write ends a smooth scroll, so not for rounding
      if (Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop) > 1) node.scrollTop = node.scrollHeight;
      // At the end the block only stands by for a draft or an older window: once it is out of view another is picked.
      // Boxes read before the write moved by as much as it scrolled; no row is read twice in a frame.
      const scrolled = node.scrollTop - before, known = el && read?.get(el), rect = el && (known ?? el.getBoundingClientRect());
      const view = node.getBoundingClientRect().top, shift = known ? scrolled : 0;
      if (rect && rect.bottom - shift > view) block!.offset = block!.seen = rect.top - shift - view;
      // A chat opened empty has none yet: its first messages that scroll it give one.
      else if (block || scrolled) block = pick(rowsInView(node, read, scrolled));
    } else if (el) {
      const rect = read?.get(el) ?? el.getBoundingClientRect(), at = rect.top - node.getBoundingClientRect().top, height = rect.bottom - rect.top;
      // A block that covered the view and got shorter would end up above it: its last lines show, the noted offset stays.
      const above = height > 0 && block!.offset + height <= 0 && block!.offset + block!.height > 0;
      const drift = at - (above ? Math.min(0, LAST_LINES - height) : block!.offset);
      if (Math.abs(drift) > 1) node.scrollTop = before + drift;
      block!.seen = at - (node.scrollTop - before);
    }
    leave(node);
  };
  // A layout change: put the place back. stay: the end is not followed (a draft or an older window is open).
  // older: the layout change brings in an older page.
  const restore = (node: HTMLElement, stay: boolean, read?: RowsInView['rects'], older = false) => {
    const held = older ? below : null;
    if (older) below = null;
    if (!node.clientHeight || !placed) return;
    // Back from hidden, the browser may have dropped the offset; nobody scrolled.
    if (hidden) { hidden = false; if (Math.abs(node.scrollTop - known) > 1) node.scrollTop = known; leave(node); }
    if (flying) { if (atEnd(node)) land(node); else smooth(node); return; }
    const distance = scrolled(node);
    // A scroll and a layout change in one frame: the offset moves by the distance scrolled, and the layout is made up for.
    if (distance) {
      moved = true; end = atEnd(node);
      if (block) { block.offset = block.seen - distance; block.itemOffset -= distance; block.rowOffset -= distance; }
      if (held) held.offset -= distance;
    }
    const lower = held && !(end && !stay) ? fromBelow(node, held) : undefined;
    // The place stays with that row: a block picked at the top now could be in the older page, which still renders under it.
    if (lower) { hold(node, lower, lower.dataset.historyIds!.split(' ')[0]!, lower.getBoundingClientRect().top - node.getBoundingClientRect().top); end = atEnd(node); }
    else apply(node, stay, read);
    if (judge) { judge = false; end = atEnd(node); }
  };
  // An older page rebuilds rows it joins at their head (a quote pairs with its question, a split exchange becomes one row
  // again) and can move the top update into a group, whose bar then follows it. What is below stays as it was.
  const fromBelow = (node: HTMLElement, held: NonNullable<typeof below>) => {
    const row = Array.from(node.querySelectorAll<HTMLElement>(held.find)).at(-1);
    if (!row) return undefined;
    const lower = outer(row);
    node.scrollTop += lower.getBoundingClientRect().bottom - node.getBoundingClientRect().top - held.offset;
    return lower;
  };
  // Called with the chat still as it was, when an older page is about to show.
  const expectOlder = (node: HTMLElement, stay: boolean) => {
    restore(node, stay);
    if (!node.clientHeight || !placed) return;
    const rows = rowsInView(node), last = rows.shown.at(-1);
    if (!last) { below = null; return; }
    const row = outer(last), first = row.dataset.historyIds!.split(' ')[0]!, id = first.replace(/:answer$/, ''), answer = rowOf(`${id}:answer`);
    // A split exchange is two rows of one id. Its question half keeps to that id. Any other row may be split or rejoined by
    // the older page, and the answer, the later row, is then the lower one.
    const find = first === id && node.querySelector(answer) ? rowOf(id) : `${rowOf(id)}, ${answer}`;
    below = { find, offset: rows.rects.get(row)!.bottom - rows.view };
  };
  // Scrolls to the element's place at once and keeps it there: a jump, or opening the chat where it was left. A jump names
  // its message (itemId), which in a row of several is the place, not the row: at once when it is there, and once it mounts
  // when a Background updates group has yet to open (locate takes it then).
  const hold = (node: HTMLElement, row: HTMLElement, id: string, offset: number, itemId?: string) => {
    const el = (itemId && row.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"]`)) || row;
    placed = true; end = false; moved = judge = flying = false;
    const rect = el.getBoundingClientRect(), at = rect.top - node.getBoundingClientRect().top, before = node.scrollTop;
    node.scrollTop = before + at - offset;
    block = { el, id, itemId, offset, itemOffset: offset, rowOffset: offset, seen: at - (node.scrollTop - before), height: rect.bottom - rect.top };
    leave(node);
  };

  return {
    note, restore, hold, expectOlder,
    get placed() { return placed; },
    state: () => ({ end, flying }),
    // Opening at the newest.
    openEnd(node: HTMLElement) { node.scrollTop = node.scrollHeight; note(node); end = true; flying = false; },
    // The frame after a scroll: what changed since the note is put right first, then the reader's scroll is noted.
    frame(node: HTMLElement, stay: boolean) {
      if (flying) { const rows = rowsInView(node); if (atEnd(node)) land(node, rows); return rows; }
      let rows = rowsInView(node);
      const before = node.scrollTop;
      if (!hidden) restore(node, stay, rows.rects);
      // Putting the place back may have scrolled: the rows moved by that much.
      if (node.scrollTop !== before) rows = rowsInView(node, rows.rects, node.scrollTop - before);
      if (!hidden && (moved || !placed)) note(node, rows);
      return rows;
    },
    // A resize has settled: scrolls made during it are noted now.
    settle(node: HTMLElement, stay: boolean) { restore(node, stay); if (moved && !hidden) note(node); },
    // Opening or closing a message keeps its row where it is, whatever it does to the content.
    expand(node: HTMLElement, row: HTMLElement, id: string) {
      const rect = row.getBoundingClientRect(), offset = rect.top - node.getBoundingClientRect().top;
      placed = true; end = false; moved = flying = false; judge = true; leave(node);
      block = { el: row, id, offset, itemOffset: offset, rowOffset: offset, seen: offset, height: rect.bottom - rect.top };
    },
    // Scroll to latest: the place is the end at once, and the smooth scroll is aimed anew when the chat changes under it.
    fly(node: HTMLElement) { placed = true; end = true; moved = judge = false; flying = true; leave(node); smooth(node); },
    // The reader's input stops the flight: the place is where they stopped it. A click or a key does not stop the
    // browser's smooth scroll by itself; a scroll to where it is now does.
    interrupt(node: HTMLElement) { if (flying) { flying = false; node.scrollTo?.({ top: node.scrollTop, behavior: 'instant' }); note(node); } },
    hide(node: HTMLElement) {
      if (node.clientHeight && placed && !flying && scrolled(node)) note(node);
      flying = false; hidden = true;
    },
  };
}
