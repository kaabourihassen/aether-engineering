import axe from 'axe-core';

/** axe-core over a rendered container (doc 14: a11y); returns the violations' ids and targets. */
export async function axeViolations(container: Element): Promise<string[]> {
  const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } }); // jsdom has no layout
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}
