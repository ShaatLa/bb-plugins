// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundAgentHubSheet, watchAgentHubStyles } from './style-scope';

const selfPath = fileURLToPath(import.meta.url);
const pluginDir = dirname(selfPath);
const tailwindHasUniversal = /[^\s"'`]*(?:(?:group|peer)-(?:has-|\[[^\s"'`]*:has\()|has-[^\s"'`]*\*|:has\([^\s"`]*\*)[^\s"`]*/g;
const arbitraryHasUniversal = /:has\((?:\([^)\n]*\)|[^)\n{}])+\)(?:[^,\n{}[\]"'`<>]|\[[^\]]*\])*(?:[_\s>~+]\*|\*)(?=\s*(?:[,{]|$))/g;

function findWindowWideHasSelectors(source: string): string[] {
  return [...source.matchAll(tailwindHasUniversal), ...source.matchAll(arbitraryHasUniversal)].map(match => match[0].trim());
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    // Tailwind scans test files too, so check every ts/tsx/css file in the plugin except this guard file itself.
    else if (/\.(tsx?|css)$/.test(entry.name) && path !== selfPath) files.push(path);
  }
  return files;
}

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

  it('rejects Tailwind group-has/peer-has and :has(…) * rules across Agent Hub source files', () => {
    const groupHas = ['group', 'has', '[.busy]/voice:flex'].join('-');
    const peerHas = ['peer', 'has', 'checked:block'].join('-');
    const notGroupHas = ['not', 'group', 'has', '[.x]:hidden'].join('-');
    const hasSpaceStar = ['[&:has', '(.busy)_*]:flex'].join('');
    const hasChildStar = ['[&:has', '(.busy)>*]:block'].join('');
    const hasDescendantStar = ['has', '[[aria-expanded=true]]:*:opacity-100'].join('-');
    const hasDoubleStar = ['has', '[.b]:**:flex'].join('-');
    const groupArbitraryHas = ['group-[:has', '(.b)]:flex'].join('');
    const hasToUniversal = ['[&:has', '(.b)]:[&', '_*]:flex'].join('');
    const cssHasStar = ['.x:has(.busy)', '* { display: flex; }'].join(' ');

    expect(findWindowWideHasSelectors(`className="${groupHas}"`)).not.toHaveLength(0);
    expect(findWindowWideHasSelectors(`className="${peerHas} ${notGroupHas}"`)).toHaveLength(2);
    expect(findWindowWideHasSelectors(`className="${hasSpaceStar} ${hasChildStar}"`)).toHaveLength(2);
    expect(findWindowWideHasSelectors(`className="${hasDescendantStar} ${hasDoubleStar} ${groupArbitraryHas} ${hasToUniversal}"`)).toHaveLength(4);
    expect(findWindowWideHasSelectors(cssHasStar)).not.toHaveLength(0);
    expect(findWindowWideHasSelectors(
      `className="[&:has(button[aria-label='Transcribing_voice_input'])>[data-voice-transcribing]]:flex [&:has(button[aria-label='Transcribing_voice_input'])_.h-7]:opacity-[0.08]" /><span className="[&_*]:stroke-0" />`,
    )).toEqual([]);

    const violations = sourceFiles(pluginDir).flatMap(file =>
      findWindowWideHasSelectors(readFileSync(file, 'utf8')).map(match => `${file}: ${match}`),
    );
    expect(violations).toEqual([]);
  });
});
