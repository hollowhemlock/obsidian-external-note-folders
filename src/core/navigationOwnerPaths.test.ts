import path from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import { navigationOwnerPaths } from './navigationOwnerPaths.ts';
import { deriveExternalFolderPath } from './pathPolicy.ts';

describe('navigation owner candidates', () => {
  it.each(['../Alpha.md', '/Alpha.md', 'Alpha/../Beta.md', 'Alpha\\..\\Beta.md', 'image.png'])('rejects unsafe or non-note paths like %s', (notePath) => {
    expect(() => navigationOwnerPaths(notePath)).toThrow();
  });

  it('considers both layouts up the branch without changing vault names', () => {
    expect(navigationOwnerPaths('Projects/CON/R&D.md')).toEqual({
      direct: ['Projects/CON/R&D.md', 'Projects/CON/R&D/R&D.md'],
      enclosing: ['Projects.md', 'Projects/Projects.md', 'Projects/CON.md', 'Projects/CON/CON.md']
    });
  });

  it('checks an inside note and its beside counterpart exactly once', () => {
    expect(navigationOwnerPaths('Alpha/Alpha.md')).toEqual({
      direct: ['Alpha/Alpha.md', 'Alpha.md'],
      enclosing: []
    });
  });

  it('respects the single collapse in the path policy for repeated names', () => {
    expect(navigationOwnerPaths('Alpha/Alpha/Alpha.md')).toEqual({
      direct: ['Alpha/Alpha/Alpha.md'],
      enclosing: ['Alpha.md', 'Alpha/Alpha.md']
    });
  });

  it('finds a competing shortened destination even when the vault names differ', () => {
    const root = path.resolve('ExternalRoot');
    const long = `${'A'.repeat(238)}.md`;
    const alias = `${path.basename(deriveExternalFolderPath(long, root))}.md`;
    expect(alias).not.toBe(long);
    expect(navigationOwnerPaths(long, [alias], root).direct).toContain(alias);
    expect(navigationOwnerPaths(alias, [long], root).direct).toContain(long);
  });
});
