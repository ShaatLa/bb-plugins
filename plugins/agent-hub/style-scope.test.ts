// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundAgentHubSheet, watchAgentHubStyles } from './style-scope';

function sheet(reject = false) {
  const rules = [{ cssText: '.w-56 { width: 14rem; }' }, { cssText: '@media (width > 1px) { .w-80 { width: 20rem; } }' }];
  const layer = {
    cssText: '@layer utilities { ... }', cssRules: rules,
    insertRule: vi.fn((css: string, index: number) => {
      if (reject) throw new Error('unsupported');
      rules.splice(index, 0, { cssText: css });
      return index;
    }),
    deleteRule: vi.fn((index: number) => { rules.splice(index, 1); }),
  };
  return { layer, value: { cssRules: [layer] } as unknown as CSSStyleSheet };
}

afterEach(() => { document.head.innerHTML = ''; });

describe('Agent Hub stylesheet boundary', () => {
  it('wraps all utility rules together once, preserving nested rules', () => {
    const { layer, value } = sheet();
    boundAgentHubSheet(value);
    boundAgentHubSheet(value);
    expect(layer.cssRules).toHaveLength(1);
    expect(layer.cssRules[0].cssText).toContain('@scope (:root) to ([data-bb-plugin]:not([data-bb-plugin="agent-hub"]))');
    expect(layer.cssRules[0].cssText).toContain('.w-56');
    expect(layer.cssRules[0].cssText).toContain('@media (width > 1px)');
    expect(layer.insertRule).toHaveBeenCalledTimes(1);
  });

  it('leaves the rules in place if insertion is rejected', () => {
    const { layer, value } = sheet(true);
    boundAgentHubSheet(value);
    expect(layer.cssRules).toHaveLength(2);
    expect(layer.deleteRule).not.toHaveBeenCalled();
  });

  it('handles existing, later and newly loaded sheets with multiple watchers', async () => {
    const existing = document.createElement('link');
    existing.dataset.bbPluginCss = 'agent-hub';
    const first = sheet();
    Object.defineProperty(existing, 'sheet', { value: first.value });
    document.head.append(existing);
    const stop1 = watchAgentHubStyles(document), stop2 = watchAgentHubStyles(document);
    expect(first.layer.insertRule).toHaveBeenCalledTimes(1);
    const next = document.createElement('link');
    next.dataset.bbPluginCss = 'agent-hub';
    document.head.append(next);
    await Promise.resolve();
    const second = sheet();
    Object.defineProperty(next, 'sheet', { value: second.value });
    next.dispatchEvent(new Event('load'));
    expect(second.layer.insertRule).toHaveBeenCalledTimes(1);
    stop1(); stop2();
  });
});
