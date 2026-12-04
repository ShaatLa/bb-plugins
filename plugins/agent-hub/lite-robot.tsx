import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { experimental_useRpcQuery as useQuery } from '@get-bb/plugin-sdk/app';
import { useAgentActivity } from './activity';
import { rpcContract } from './contract';
import { RobotLoader } from './robot-loader';

const paneSelector = '[data-split-pane-id], [data-pane-content]';
const listSelector = '[data-timeline-row-list="top-level"]';
const rowSelector = '[data-timeline-row-id]';
const iconSlotSelector = '.group\\/timeline-row > button > span > span';
const nativeMarker = 'data-agent-hub-lite-native-icon';
const robotMarker = '[data-agent-hub-lite-robot]';
const panes = new Map<HTMLSpanElement, string>();
const paneListeners = new Set<() => void>();

export function useLiteMode() {
  return useQuery({ contract: rpcContract, method: 'liteMode', input: {} }).data?.enabled === true;
}

export function LitePaneMarker({ threadId }: { threadId: string }) {
  const [marker, setMarker] = useState<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!marker) return;
    panes.set(marker, threadId);
    for (const listener of paneListeners) listener();
    return () => {
      panes.delete(marker);
      for (const listener of paneListeners) listener();
    };
  }, [marker, threadId]);
  return <span hidden ref={setMarker} />;
}

type Target = { threadId: string; slot: HTMLElement; icon: SVGElement };

function findTarget(pane: Element, threadId: string): Target | null {
  const lists = pane.querySelectorAll(listSelector);
  if (lists.length !== 1) return null;
  const list = lists[0]!;
  let target: Target | null = null;
  for (const label of Array.from(list.querySelectorAll('.animate-shine'))) {
    if (label.closest('[data-timeline-row-list]') !== list) continue;
    const slot = label.parentElement?.parentElement;
    if (!slot?.matches(iconSlotSelector) || !slot.closest(rowSelector)) continue;
    const icons = slot.querySelectorAll<SVGElement>(':scope > svg[data-icon-root]');
    if (icons.length !== 1 || (target && target.slot !== slot)) return null;
    target = { threadId, slot, icon: icons[0]! };
  }
  return target;
}

function touchesTimeline(record: MutationRecord) {
  const { target } = record;
  if (record.type === 'attributes') {
    if (!(target instanceof Element) || target.closest(robotMarker)) return false;
    if (record.attributeName === 'data-timeline-row-list') return true;
    if (!target.closest(listSelector)) return false;
    if (record.attributeName !== 'class') return true;
    const relevantClasses = ['animate-shine', 'group/timeline-row'];
    const previous = record.oldValue?.split(/\s+/) ?? [];
    return relevantClasses.some(name => target.classList.contains(name) || previous.includes(name));
  }
  const changed = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
  if (target instanceof Element && target.closest(listSelector) && !target.closest(robotMarker)) {
    return changed.some(node => node instanceof Element && !node.matches(robotMarker));
  }
  return changed.some(node => node instanceof Element && (node.matches(listSelector) || node.querySelector(listSelector)));
}

function MountedRobot({ target }: { target: Target }) {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const scene = useAgentActivity(target.threadId, true, visible);
  useLayoutEffect(() => {
    target.icon.setAttribute(nativeMarker, '');
    return () => target.icon.removeAttribute(nativeMarker);
  }, [target.icon]);
  return createPortal(<span data-agent-hub-lite-robot="" aria-hidden="true"
    style={{ display: 'block', width: 28, height: 16, flexShrink: 0, pointerEvents: 'none' }}>
    <style>{`
      [${nativeMarker}] { display: none; }
      ${robotMarker} > [data-activity] { display: block; width: 100%; height: 100%; contain: strict; }
      ${robotMarker} > [data-activity] > svg { width: 100%; height: 100%; }
    `}</style>
    <RobotLoader activity={scene.activity} label={scene.label} />
  </span>, target.slot);
}

function PaneRobot({ pane, threadId }: { pane: Element; threadId: string }) {
  const [target, setTarget] = useState<Target | null>(null);
  useLayoutEffect(() => {
    let frame: number | null = null;
    const update = () => {
      frame = null;
      const next = findTarget(pane, threadId);
      setTarget(old => old?.slot === next?.slot && old?.icon === next?.icon && old?.threadId === next?.threadId ? old : next);
    };
    update();
    const observer = new MutationObserver(records => {
      if (frame === null && records.some(touchesTimeline)) frame = requestAnimationFrame(update);
    });
    observer.observe(pane, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'data-icon-root', 'data-timeline-row-id', 'data-timeline-row-list'], attributeOldValue: true });
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [pane, threadId]);
  return target?.threadId === threadId && pane.contains(target.slot) ? <MountedRobot target={target} /> : null;
}

function EnabledRobotOverlay() {
  const [entries, setEntries] = useState(() => [...panes]);
  useEffect(() => {
    const update = () => setEntries([...panes]);
    paneListeners.add(update);
    update();
    return () => { paneListeners.delete(update); };
  }, []);
  const targets = entries.flatMap(([marker, threadId]) => {
    const pane = marker.closest(paneSelector) ?? marker.closest('[data-thread-window]');
    return pane && marker.isConnected ? [{ pane, threadId }] : [];
  });
  return targets.filter(target => targets.filter(other => other.pane === target.pane).length === 1)
    .map(({ pane, threadId }) => <PaneRobot key={threadId} pane={pane} threadId={threadId} />);
}

export function LiteRobotOverlay() {
  return useLiteMode() ? <EnabledRobotOverlay /> : null;
}
