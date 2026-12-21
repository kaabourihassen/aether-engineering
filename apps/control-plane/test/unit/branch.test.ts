import { workspaceBranch } from '../../src/workspaces/branch.js';

describe('workspaceBranch (IN-47)', () => {
  it('lower-cases the task key and appends the first 8 hex digits of the workspace id', () => {
    expect(workspaceBranch('SHOP-12', '0193f2ab-7b2a-7cc0-8f00-0000000000e1')).toBe('aether/shop-12-0193f2ab');
  });

  it('always matches the provisioning contract branch pattern', () => {
    expect(workspaceBranch('AE-1', 'ffffffff-0000-7000-8000-000000000000')).toMatch(/^aether\/[a-z0-9][a-z0-9._-]{0,99}$/);
  });
});
