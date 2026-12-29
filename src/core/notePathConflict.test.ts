import path from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import {
  assertDistinctBindingPaths,
  findNotePathConflict
} from './notePathConflict.ts';

describe('distinct binding paths', () => {
  const root = path.resolve('external');
  const owners = ['Alpha.md', 'Alpha/Alpha.md'];

  it('checks only competing paths when the device has no configured external root', () => {
    expect(findNotePathConflict('Alpha.md', [...owners, 'Alpha/Research.md', 'README.MD'])).toMatchObject({
      expectedPath: 'Alpha',
      notePaths: owners
    });
    expect(findNotePathConflict('Beta.md', owners)).toBeNull();
  });

  it('uses the same sanitized path with or without a configured root', () => {
    const paths = ['A:B.md', 'A_B.md'];
    expect(findNotePathConflict('A:B.md', paths)?.expectedPath).toBe('A_B');
    expect(findNotePathConflict('A:B.md', paths, root)?.expectedPath).toBe(path.join(root, 'A_B'));
  });

  it('checks the source before preparing its frontmatter as well as the new destination', () => {
    expect(() => {
      assertDistinctBindingPaths('New.md', 'Alpha.md', owners, root);
    }).toThrow('Alpha/Alpha.md');
    expect(() => {
      assertDistinctBindingPaths('Alpha.md', 'Old.md', owners, root);
    }).toThrow('Alpha/Alpha.md');
    expect(() => {
      assertDistinctBindingPaths('New.md', 'Old.md', owners, root);
    }).not.toThrow();
  });
});
