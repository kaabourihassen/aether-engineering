import * as fc from 'fast-check';
import { BRANCH_PATTERN, platformBranch, workspaceBranch } from '../../src/workspaces/branch.js';

describe('workspaceBranch (IN-47)', () => {
  it('lower-cases the task key and appends the first 8 hex digits of the workspace id', () => {
    expect(workspaceBranch('SHOP-12', '0193f2ab-7b2a-7cc0-8f00-0000000000e1')).toBe('aether/shop-12-0193f2ab');
  });

  it('always matches the provisioning contract branch pattern', () => {
    expect(workspaceBranch('AE-1', 'ffffffff-0000-7000-8000-000000000000')).toMatch(/^aether\/[a-z0-9][a-z0-9._-]{0,99}$/);
  });
});

describe('platform branch names (IN-77)', () => {
  const b = (title: string, type: 'feature' | 'bugfix' | 'infrastructure' | null = 'feature', key = 'AE-1') => platformBranch({ type, key, title });

  it("('feature', 'AE-142', 'Add invoice CSV export') → 'feature/AE-142-add-invoice-csv-export'", () => {
    expect(b('Add invoice CSV export', 'feature', 'AE-142')).toBe('feature/AE-142-add-invoice-csv-export');
  });

  it('null type → feature/', () => {
    expect(b('Fix it', null)).toBe('feature/AE-1-fix-it');
  });

  it('bugfix and infrastructure prefixes', () => {
    expect(b('Fix it', 'bugfix')).toBe('bugfix/AE-1-fix-it');
    expect(b('Add CI', 'infrastructure')).toBe('infrastructure/AE-1-add-ci');
  });

  it("'Ünïcødé — façade!' → 'feature/AE-1-unicode-facade'", () => {
    expect(b('Ünïcødé — façade!')).toBe('feature/AE-1-unicode-facade');
  });

  it("an all-emoji or empty title → 'feature/AE-1-task'", () => {
    expect(b('🚀🔥')).toBe('feature/AE-1-task');
    expect(b('')).toBe('feature/AE-1-task');
    expect(b('日本語のタイトル')).toBe('feature/AE-1-task');
  });

  it("a 300-character title → ≤ 80 characters, matches BRANCH_PATTERN, does not end in '-'", () => {
    const name = b('implement the thing '.repeat(15), 'infrastructure', 'LONGKEY99-12345');
    expect(name.length).toBeLessThanOrEqual(80);
    expect(name).toMatch(BRANCH_PATTERN);
    expect(name.endsWith('-')).toBe(false);
  });

  it('property: random titles all match BRANCH_PATTERN and are ≤ 80', () => {
    const samples = fc.sample(fc.tuple(fc.string({ maxLength: 300 }), fc.constantFrom('feature', 'bugfix', 'infrastructure', null)), 200);
    for (const [title, type] of samples) {
      const name = platformBranch({ type, key: 'AE-42', title });
      expect(name.length).toBeLessThanOrEqual(80);
      expect(name).toMatch(BRANCH_PATTERN);
    }
  });
});
