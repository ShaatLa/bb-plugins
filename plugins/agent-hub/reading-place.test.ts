// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createReadingPlace } from './reading-place';

// jsdom has no layout: an element is as high as its data-h, or its children stacked. The view is 500 high.
const height = (element: Element): number => element.hasAttribute('data-h') ? Number(element.getAttribute('data-h')) : Array.from(element.children).reduce((sum, child) => sum + height(child), 0);
let view: HTMLElement, stored = 0, smooth: ReturnType<typeof vi.fn>;
const maximum = () => Math.max(0, height(view) - 500);
beforeEach(() => {
  stored = 0;
  document.body.innerHTML = '<div id="view"><ul aria-label="History"></ul></div>';
  view = document.querySelector('#view')!;
  Object.defineProperties(view, {
    clientHeight: { get: () => 500 }, clientWidth: { get: () => 400 }, scrollHeight: { get: () => height(view) },
    // A browser clamps the offset to the content, on a write and when the content gets shorter.
    scrollTop: { get: () => stored = Math.min(stored, maximum()), set: (to: number) => { stored = Math.max(0, Math.min(to, maximum())); } },
  });
  smooth = vi.fn(); view.scrollTo = smooth as any;
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    let top = 0;
    for (let node: Element = this; node !== view && node.parentElement; node = node.parentElement) for (let before = node.previousElementSibling; before; before = before.previousElementSibling) top += height(before);
    if (this !== view) top -= view.scrollTop;
    const size = this === view ? 500 : height(this);
    return { top, bottom: top + size, height: size, width: size ? 400 : 0, left: 0, right: 400 } as DOMRect;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const element = (html: string) => { const box = document.createElement('div'); box.innerHTML = html; return box.firstElementChild as HTMLElement; };
const list = () => view.querySelector('[aria-label=History]')!;
const paragraph = (name: string, h: number) => `<p data-name="${name}" data-h="${h}">${name}</p>`;
const row = (id: string, ...parts: string[]) => `<div data-history-ids="${id}"><li data-item-id="${id.replace(':answer', '')}">${parts.join('')}</li></div>`;
const add = (...rows: string[]) => { for (const html of rows) list().append(element(html)); };
const part = (name: string) => view.querySelector<HTMLElement>(`[data-name="${name}"]`)!;
const resize = (name: string, h: number) => part(name).setAttribute('data-h', String(h));
const at = (name: string) => part(name).getBoundingClientRect().top;
// The reader scrolls; the frame after it notes the place.
const scrollTo = (place: ReturnType<typeof createReadingPlace>, top: number, stay = false) => { view.scrollTop = top; place.frame(view, stay); };
const chat = () => { add(row('a', paragraph('a1', 400), paragraph('a2', 400)), row('b', paragraph('b1', 400), paragraph('b2', 400)), row('c', paragraph('c1', 400))); const place = createReadingPlace(); place.openEnd(view); return place; };

it('puts the same block back after a wider chat clamped to its end is narrowed again', () => {
  const place = chat(); scrollTo(place, 1100); // b1 at -300, b2 at 100
  expect(at('b2')).toBe(100);
  for (const name of ['a1', 'a2', 'b1', 'b2', 'c1']) resize(name, 150); // wider: too short to put b2 back
  place.restore(view, false); expect(view.scrollTop).toBe(250);
  for (const name of ['a1', 'a2', 'b1', 'b2', 'c1']) resize(name, 400);
  place.restore(view, false); expect(at('b2')).toBe(100);
});

it('shows the last lines of a block that covered the view and got shorter, and puts it back exactly', () => {
  add(row('a', paragraph('long', 900)), row('b', paragraph('tail', 900)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 300); // nothing starts in view but the paragraph covering it
  resize('long', 200); place.restore(view, false);
  expect(at('long') + 200).toBe(48);
  resize('long', 900); place.restore(view, false); expect(at('long')).toBe(-300);
});

it.each([['above the view', 700], ['crossing the view’s top', 610]])('keeps the text after an attachment whose picture loads %s', (_name, start) => {
  add(row('a', paragraph('before', 600), '<button data-answers-image="0" data-h="32"><span data-h="32">pic.png</span></button>', paragraph('after', 800)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, start);
  const offset = at('after');
  view.querySelector('[data-answers-image]')!.setAttribute('data-h', '192'); view.querySelector('[data-answers-image] span')!.setAttribute('data-h', '192');
  place.restore(view, false);
  expect(Math.abs(at('after') - offset)).toBeLessThanOrEqual(2);
});

it('keeps the text being read when a picture grows under it', () => {
  add(row('a', paragraph('reading', 400), '<img data-h="2">', paragraph('next', 800)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 200);
  view.querySelector('img')!.setAttribute('data-h', '127'); place.restore(view, false);
  expect(at('reading')).toBe(-200);
});

it('takes a jump to a group’s member once the group opens, not to the group', () => {
  add(row('a', paragraph('a1', 900)), '<div data-history-ids="u1 u2"><li data-update-group data-h="40"></li></div>', row('z', paragraph('z1', 900)));
  const place = createReadingPlace(), group = list().children[1] as HTMLElement;
  place.hold(view, group, 'u2', 0, 'u2'); expect(group.getBoundingClientRect().top).toBe(0);
  group.querySelector('li')!.removeAttribute('data-h');
  group.querySelector('li')!.innerHTML = '<ul><li data-item-id="u1" data-h="800"></li><li data-item-id="u2" data-h="300"></li></ul>';
  place.restore(view, false);
  expect(view.querySelector('[data-item-id="u2"]')!.getBoundingClientRect().top).toBe(0);
});

it('reads each row once in the frame where Scroll to latest lands, and in the frame after the End key', () => {
  add(...Array.from({ length: 20 }, (_, i) => row(`r${i}`, paragraph(`p${i}`, 200))));
  const place = createReadingPlace(); place.openEnd(view);
  const boxes = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  const reads = (frame: () => void) => { boxes.mockClear(); frame(); return boxes.mock.contexts.filter(el => (el as HTMLElement).hasAttribute('data-history-ids')).length; };
  scrollTo(place, 0); place.fly(view); view.scrollTop = maximum();
  expect(reads(() => place.frame(view, false))).toBeLessThanOrEqual(20);
  scrollTo(place, 0); view.scrollTop = maximum(); // End
  expect(reads(() => place.frame(view, false))).toBeLessThanOrEqual(20);
  expect(place.state().end).toBe(true);
});

it('keeps the block when an older page arrives above', () => {
  const place = chat(); scrollTo(place, 1100);
  list().prepend(element(row('z', paragraph('z1', 700)))); place.restore(view, false);
  expect(at('b2')).toBe(100);
});

it('puts a jump’s target at its offset once the rows around it are laid out', () => {
  add(row('a', paragraph('a1', 100)), row('b', paragraph('b1', 100)));
  const place = createReadingPlace(), target = list().children[1] as HTMLElement;
  place.hold(view, target, 'b', 0); expect(view.scrollTop).toBe(0); // the chat is shorter than the view
  resize('a1', 900); resize('b1', 900); place.restore(view, false);
  expect(target.getBoundingClientRect().top).toBe(0);
});

it('follows the end, but not with a draft or an older window open', () => {
  const place = chat(); add(row('d', paragraph('d1', 300))); place.restore(view, false);
  expect(view.scrollTop).toBe(maximum());
  const offset = at('d1'); add(row('e', paragraph('e1', 300))); place.restore(view, true);
  expect(at('d1')).toBe(offset);
});

it('finds a rebuilt answer in its own row, not in the row of its question', () => {
  add(row('q', paragraph('question', 100)), row('other', paragraph('other', 700)), row('q:answer', paragraph('answer', 300), paragraph('more', 600)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 1000); // 'more' starts 100 below the top
  const answer = list().lastElementChild!;
  answer.replaceWith(element(row('q:answer', paragraph('answer2', 300), paragraph('more2', 600))));
  list().prepend(element(row('z', paragraph('z1', 200))));
  place.restore(view, false);
  // The block's node is gone: its item keeps the offset it had, in the answer's row.
  expect(list().lastElementChild!.querySelector('li')!.getBoundingClientRect().top).toBe(-200);
});

it('aims Scroll to latest at the new end while rows grow, and lands there', () => {
  const place = chat(); scrollTo(place, 300);
  place.fly(view); expect(smooth).toHaveBeenLastCalledWith({ top: 2000, behavior: 'smooth' });
  view.scrollTop = 700; place.frame(view, false); // a frame of the flight notes nothing
  add(row('d', paragraph('d1', 300))); place.restore(view, false);
  expect(smooth).toHaveBeenLastCalledWith({ top: 2300, behavior: 'smooth' }); expect(view.scrollTop).toBe(700);
  view.scrollTop = 1800; place.frame(view, false); expect(place.state()).toEqual({ end: true, flying: false });
});

it('stops Scroll to latest at the reader’s input and keeps where they stopped it', () => {
  const place = chat(); scrollTo(place, 0);
  place.fly(view); view.scrollTop = 700; place.interrupt(view);
  list().prepend(element(row('z', paragraph('z1', 300)))); place.restore(view, false);
  expect(view.scrollTop).toBe(1000); expect(place.state()).toEqual({ end: false, flying: false });
});

it.each(['pointer', 'key'])('stops the browser’s smooth scroll where it is at a %s', () => {
  // A browser's smooth scroll runs on by itself until another scroll replaces it.
  let target: number | null = null;
  view.scrollTo = (({ top, behavior }: ScrollToOptions) => { if (behavior === 'smooth') target = top!; else { target = null; view.scrollTop = top!; } }) as typeof view.scrollTo;
  const run = () => { if (target !== null) view.scrollTop = target; };
  const place = chat(); scrollTo(place, 0);
  place.fly(view); view.scrollTop = 700; place.interrupt(view); run();
  expect(view.scrollTop).toBe(700);
});

it('keeps an opened message where it is, and follows again when closing it leaves the reader at the end', () => {
  const place = chat(), last = list().lastElementChild as HTMLElement;
  place.expand(view, last, 'c'); resize('c1', 900); place.restore(view, false);
  expect(view.scrollTop).toBe(1500); // opened downwards
  place.expand(view, last, 'c'); resize('c1', 300); place.restore(view, false);
  add(row('d', paragraph('d1', 300))); place.restore(view, false);
  expect(view.scrollTop).toBe(maximum());
});

// An older page: the chat is measured, then changes, then is restored.
const olderPage = (place: ReturnType<typeof createReadingPlace>, change: () => void) => { place.expectOlder(view, false); change(); place.restore(view, false, undefined, true); };
const prepend = (html: string) => list().prepend(element(html));

it('keeps the text under a message that loses its quote when an older page brings the question', () => {
  add(row('a', paragraph('quote', 100), paragraph('reading', 500)), row('b', paragraph('next', 900)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 0);
  const offset = at('reading');
  olderPage(place, () => { part('quote').remove(); prepend(row('q', paragraph('question', 700))); });
  expect(at('reading')).toBe(offset);
  place.restore(view, false); expect(at('reading')).toBe(offset);
});

it('keeps the text of a split answer when an older page puts its question back into one row', () => {
  add(row('x', paragraph('first', 100)), row('a:answer', paragraph('answer', 300)), row('b', paragraph('next', 900)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 0);
  const offset = at('answer') + 300; // its end: the row is drawn anew, question first
  olderPage(place, () => { part('answer').closest('[data-history-ids]')!.replaceWith(element(row('a', paragraph('asked', 40), paragraph('again', 300)))); prepend(row('o', paragraph('old', 700))); });
  expect(at('again') + 300).toBe(offset);
});

it('keeps what is below the top update when an older page moves it into a group with a bar under it', () => {
  add(row('u', paragraph('update', 200)), row('b', paragraph('reading', 900)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 0);
  const offset = at('reading');
  olderPage(place, () => part('update').closest('[data-history-ids]')!.replaceWith(element('<div data-history-ids="o u"><ul data-update-group><li data-item-id="o" data-h="200"></li><li data-item-id="u" data-h="200"></li><li data-h="43"></li></ul></div>')));
  expect(at('reading')).toBe(offset);
});

it('follows what the reader scrolled between an older page arriving and showing', () => {
  add(row('a', paragraph('a1', 800)), row('b', paragraph('b1', 900)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 600);
  const offset = at('b1');
  place.expectOlder(view, false); view.scrollTop = 500; prepend(row('o', paragraph('old', 700))); view.scrollTop = 500;
  place.restore(view, false, undefined, true);
  expect(at('b1')).toBe(offset + 100);
});

it('keeps the place of a chat that was opened empty, filled and then stopped following the end', () => {
  const place = createReadingPlace(); place.openEnd(view);
  add(row('a', paragraph('a1', 400)), row('b', paragraph('b1', 400)));
  place.restore(view, false);
  const offset = at('b1');
  resize('a1', 600); place.restore(view, true);
  expect(at('b1')).toBe(offset);
});

it('keeps the text while the older page above it goes on rendering', () => {
  add(row('a', paragraph('quote', 100), paragraph('reading', 500)), row('b', paragraph('next', 900)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 0);
  const offset = at('reading');
  olderPage(place, () => { part('quote').remove(); prepend(row('q', paragraph('old', 660), paragraph('late', 40))); }); // 'late' is in view
  resize('late', 76); place.restore(view, false);
  expect(at('reading')).toBe(offset);
});

it('stays with the question half of a split exchange when an older page arrives under it', () => {
  add(row('q', paragraph('asked', 600)), row('other', paragraph('other', 900)), row('q:answer', paragraph('answer', 900)));
  const place = createReadingPlace(); place.openEnd(view); scrollTo(place, 50); // the question is the only row in view
  const offset = at('asked');
  olderPage(place, () => prepend(row('o', paragraph('old', 700))));
  expect(at('asked')).toBe(offset);
});
