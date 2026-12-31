import type { App } from 'obsidian';

import {
  describe,
  expect,
  it
} from 'vitest';

import {
  readVaultBindings,
  scanVault
} from './scanVault.ts';

describe('fresh vault reads', () => {
  it('reports individual unreadable and malformed notes for bulk adoption only', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const app = {
      vault: {
        adapter: {
          read: async (notePath: string) => {
            if (notePath === 'Private.md') {
              throw new Error('Access denied');
            }
            return notePath === 'Draft.md' ? '---\n# draft\n' : `---\nexnf: ${uuid}\n---\n`;
          }
        }
      }
    } as unknown as App;
    const paths = ['Private.md', 'Draft.md', 'Owner.md'];
    const result = await readVaultBindings(app, paths, undefined, 'adoption');
    expect([...result.bindings]).toEqual([[uuid, 'Owner.md']]);
    expect(result.invalidFrontmatter.map((issue) => issue.location)).toEqual(['Private.md', 'Draft.md']);
    expect(result.invalidFrontmatter[0]?.message).toContain('Access denied');
    expect(result.invalidFrontmatter[1]?.message).toContain('closing delimiter');
    await expect(readVaultBindings(app, ['Private.md'])).rejects.toThrow('Access denied');
    await expect(readVaultBindings(app, ['Draft.md'])).rejects.toThrow('closing delimiter');
  });
});

describe('vault template exclusions', () => {
  it('uses the same scope for cached identities, duplicates, and invalid properties', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const files = [
      { path: 'Note.md', value: uuid },
      { path: 'nested/Note.tpl.md', value: uuid },
      { path: 'settings/templates/Note.md', value: 'invalid' },
      { path: 'settings/templates.archive/Note.md', value: uuid },
      { path: 'Ordinary.md', value: 'invalid' }
    ];
    const app = {
      metadataCache: { getFileCache: (file: { value: string }) => ({ frontmatter: { exnf: file.value } }) },
      vault: { getMarkdownFiles: () => files }
    } as unknown as App;
    const result = scanVault(app, ['*.tpl.md', '/settings/templates/', '/settings/templates.archive/']);
    expect([...result.bindings]).toEqual([[uuid, 'Note.md']]);
    expect(result.duplicatePaths.size).toBe(0);
    expect(result.invalidFrontmatter.map((item) => item.location)).toEqual(['Ordinary.md']);
    expect(scanVault(app).duplicatePaths.size).toBe(1);
    expect(() => scanVault(app, ['!invalid'])).toThrow('Invalid template');
  });
});
