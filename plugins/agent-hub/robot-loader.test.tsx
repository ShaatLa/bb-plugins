// @vitest-environment jsdom
import { Activity } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { RobotLoader } from './robot-loader';

const lap = (node: Element, name = 'ar-move-q') => { for (const type of ['animationiteration', 'webkitAnimationIteration']) { const event = new Event(type, { bubbles: true }); Object.assign(event, { animationName: name }); node.dispatchEvent(event); } };

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
it('the waiting robot now and then dances for five seconds when it faces us mid-lap, the walk holding still', () => {
  vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(.1);
  let phase = .43;
  (Element.prototype as any).getAnimations = function () { return [{ currentTime: 13000 * (3 + phase) }]; };
  renderSlot({ component: () => <RobotLoader activity="wait" /> }, {});
  const move = document.querySelector('.ar-move')!;
  lap(move);
  act(() => { vi.advanceTimersByTime(13000 * .43); });
  expect(document.querySelector('.ar-dance')).not.toBeNull(); expect(document.querySelector('.ar-dancing')).not.toBeNull();
  act(() => { vi.advanceTimersByTime(4900); }); expect(document.querySelector('.ar-dance')).not.toBeNull();
  act(() => { vi.advanceTimersByTime(100); });
  expect(document.querySelector('.ar-dance')).toBeNull();
  // A timer that fires off the facing moment (a throttled tab) lets the lap pass without a dance.
  phase = .6; lap(move);
  act(() => { vi.advanceTimersByTime(13000 * .43); });
  expect(document.querySelector('.ar-dance')).toBeNull();
  delete (Element.prototype as any).getAnimations;
});
it('the thinking robot picks a mood for each walk every lap: rubbing its raised chin, or hands behind its back', () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(.1);
  renderSlot({ component: () => <RobotLoader activity="think" /> }, {});
  const behind = () => document.querySelectorAll('.ar-move circle[r=".45"]').length;
  expect(behind()).toBe(0); expect(document.querySelectorAll('.ar-scratch')).toHaveLength(2);
  random.mockReturnValue(.9); act(() => lap(document.querySelector('.ar-right')!, 'ar-right'));
  expect(behind()).toBe(2); expect(document.querySelectorAll('.ar-scratch')).toHaveLength(0);
});
it.each([
 ['desktop',true,false],['desktop',false,true],['off',false,false],['on',true,true],
] as const)('working animation %s with coarse=%s has animated=%s',async(mode,coarse,animated)=>{
 vi.stubGlobal('matchMedia',(query:string)=>({matches:query==='(pointer: coarse)' && coarse,media:query,addEventListener(){},removeEventListener(){}}));
 const slot=renderSlot({component:RobotLoader},{label:'Working'},{rpc:{getPreferences:()=>({workingAnimation:mode})}});
 const {waitFor}=await import('@testing-library/react');
 await waitFor(()=>expect(slot.getByRole('img',{name:'Working'}).getAttribute('data-animated')).toBe(String(animated)));
 expect(!!slot.container.querySelector('style')).toBe(animated);
 if(!animated) expect(slot.container.querySelector('[class^="ar-"]')).toBeNull();
 vi.unstubAllGlobals();
});
// bb keeps a left chat in the page with display:none, where SVG animations would go on drawing a frame at every refresh.
it('the robot\'s SVG animations stop while it is not shown and go on when it is shown again', () => {
  let report = (_shown: boolean) => {}; const watched: Element[] = [], disconnect = vi.fn(), pause = vi.fn(), unpause = vi.fn();
  vi.stubGlobal('IntersectionObserver', class { constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { report = shown => callback([{ isIntersecting: !shown }, { isIntersecting: shown }]); } observe(node: Element) { watched.push(node); } disconnect = disconnect; });
  Object.assign(SVGElement.prototype, { pauseAnimations: pause, unpauseAnimations: unpause });
  try {
    const slot = renderSlot({ component: () => <RobotLoader activity="compact" /> }, {});
    expect(watched).toEqual([slot.container.querySelector('svg')]);
    const initialUnpauses = unpause.mock.calls.length;
    report(false); expect(pause).toHaveBeenCalledTimes(1); expect(unpause).toHaveBeenCalledTimes(initialUnpauses);
    report(true); expect(unpause).toHaveBeenCalledTimes(initialUnpauses + 1); expect(pause).toHaveBeenCalledTimes(1);
    slot.unmount(); expect(disconnect).toHaveBeenCalled();
  } finally {
    delete (SVGElement.prototype as any).pauseAnimations; delete (SVGElement.prototype as any).unpauseAnimations;
    vi.unstubAllGlobals();
  }
});
// React <Activity mode="hidden"> cleans up effects and clears refs before IntersectionObserver sees display:none,
// and defers effects when mounted while already hidden.
it('pauses on <Activity mode="hidden"> cleanup, resumes on visible, and stays still when mounted hidden', () => {
  const pause = vi.fn(), unpause = vi.fn();
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  Object.assign(SVGElement.prototype, { pauseAnimations: pause, unpauseAnimations: unpause });
  const Host = ({ mode }: { mode: 'visible' | 'hidden' }) => <Activity mode={mode}><RobotLoader activity="compact" /></Activity>;
  try {
    const slot = renderSlot({ component: Host }, { mode: 'visible' });
    expect(slot.container.querySelectorAll('animate').length).toBeGreaterThan(0);
    expect(pause).not.toHaveBeenCalled();
    const initialUnpauses = unpause.mock.calls.length;

    slot.rerender(<Host mode="hidden" />);
    expect(pause).toHaveBeenCalledTimes(1);

    slot.rerender(<Host mode="visible" />);
    expect(unpause).toHaveBeenCalledTimes(initialUnpauses + 1);

    const hiddenFirst = renderSlot({ component: Host }, { mode: 'hidden' });
    expect(hiddenFirst.container.querySelectorAll('animate')).toHaveLength(0);
    hiddenFirst.rerender(<Host mode="visible" />);
    expect(hiddenFirst.container.querySelectorAll('animate').length).toBeGreaterThan(0);
  } finally {
    delete (SVGElement.prototype as any).pauseAnimations; delete (SVGElement.prototype as any).unpauseAnimations;
    vi.unstubAllGlobals();
  }
});
// Without its own layout root the robot's frames lay out the whole page (measured: several times the CPU).
it('the robot is its own layout root, sized on the wrapper', () => {
 const slot = renderSlot({ component: () => <RobotLoader className="h-8" label="Working" activity="wait" /> }, {});
 const wrapper = slot.getByRole('img', { name: 'Working' });
 expect(wrapper.className.split(' ')).toEqual(expect.arrayContaining(['block', 'aspect-[48/28]', '[contain:strict]', 'h-8']));
 expect(wrapper.querySelector('svg')!.getAttribute('class')).toBe('size-full overflow-visible');
});
