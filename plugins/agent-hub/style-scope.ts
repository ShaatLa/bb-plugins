// A plugin page can contain other plugins' panels. Keep our generated utilities
// from crossing into their roots, even if bb reloads this stylesheet last.
const selector = 'link[data-bb-plugin-css="agent-hub"]';
const scope = '@scope (:root) to ([data-bb-plugin]:not([data-bb-plugin="agent-hub"]))';

export function boundAgentHubSheet(sheet: CSSStyleSheet) {
  try {
    for (const rule of Array.from(sheet.cssRules)) {
      if (!/^@layer\s+utilities\s*\{/i.test(rule.cssText)) continue;
      const layer = rule as CSSGroupingRule;
      const rules = Array.from(layer.cssRules);
      if (!rules.length || /^@scope\s*\(:root\)\s*to\s*\(/i.test(rules[0].cssText)) continue;
      // Insert first: unsupported @scope must leave the original sheet intact.
      layer.insertRule(`${scope} { ${rules.map(item => item.cssText).join('\n')} }`, 0);
      for (let i = rules.length; i > 0; i--) layer.deleteRule(i);
    }
  } catch {
    // A sheet may not have loaded yet, be inaccessible, or reject @scope.
  }
}

export function watchAgentHubStyles(doc: Document) {
  const watched = new WeakSet<HTMLLinkElement>();
  const scan = () => {
    for (const link of Array.from(doc.querySelectorAll<HTMLLinkElement>(selector))) {
      if (!watched.has(link)) {
        watched.add(link);
        link.addEventListener('load', () => { if (link.sheet) boundAgentHubSheet(link.sheet); });
      }
      if (link.sheet) boundAgentHubSheet(link.sheet);
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(doc.head, { childList: true, subtree: true });
  scan();
  return () => observer.disconnect();
}
