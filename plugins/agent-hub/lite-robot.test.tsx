// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, waitFor } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { LitePaneMarker, LiteRobotOverlay } from './lite-robot';

afterEach(cleanup);

function Fixture({ pending, expectedIcon = true }: { pending: boolean; expectedIcon?: boolean }) {
  return <section data-pane-content="">
    <LitePaneMarker threadId="thr_example" />
    <div data-timeline-row-list="top-level">
      <div data-timeline-row-id="turn-example">
        <div className="group/timeline-row">
          <button type="button"><span><span>
            <svg data-icon-root={expectedIcon ? '' : undefined} data-native-icon="" />
            <span><span className={pending ? 'animate-shine' : undefined}>Working</span></span>
          </span></span></button>
        </div>
      </div>
    </div>
    <LiteRobotOverlay />
  </section>;
}

it('mounts in the live row and restores the native icon when the row settles', async () => {
  const view = renderSlot({ component: Fixture }, { pending: true }, { rpc: { liteMode: () => ({ enabled: true }), getPreferences: () => ({}) }, sdk: { threads: { events: { list: async () => [] } } } });
  const icon = view.container.querySelector('[data-native-icon]')!;
  await waitFor(() => expect(icon.hasAttribute('data-agent-hub-lite-native-icon')).toBe(true));
  const robot = view.container.querySelector('[data-agent-hub-lite-robot] [data-activity]')!;
  expect(getComputedStyle(robot).contain).toBe('strict');
  icon.parentElement!.querySelector('.animate-shine')!.classList.remove('animate-shine');
  await waitFor(() => expect(icon.hasAttribute('data-agent-hub-lite-native-icon')).toBe(false));
  expect(view.container.querySelector('[data-agent-hub-lite-robot]')).toBeNull();
});

it('leaves the native icon when the host icon selector changes', async () => {
  const view = renderSlot({ component: Fixture }, { pending: true, expectedIcon: false }, { rpc: { liteMode: () => ({ enabled: true }), getPreferences: () => ({}) }, sdk: { threads: { events: { list: async () => [] } } } });
  await waitFor(() => expect(view.inspection.rpcCalls.some(call => call.method === 'liteMode')).toBe(true));
  expect(view.container.querySelector('[data-native-icon]')?.hasAttribute('data-agent-hub-lite-native-icon')).toBe(false);
  expect(view.container.querySelector('[data-agent-hub-lite-robot]')).toBeNull();
});
