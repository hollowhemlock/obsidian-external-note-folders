import type { App } from 'obsidian';

import {
  describe,
  expect,
  it,
  vi
} from 'vitest';

import {
  findMarkerOwners,
  resolveNavigation
} from './navigationOwner.ts';

vi.mock('obsidian', async (original) => ({ ...await original<object>(), parseYaml: (await import('yaml')).parse }));

const UUID = '123e4567-e89b-42d3-a456-426614174000';
const OTHER_UUID = '223e4567-e89b-42d3-a456-426614174000';
const RESEARCH = 'Alpha/Research.md';

describe('navigation owner resolution', () => {
  it.each(['Alpha.md', 'Alpha/Alpha.md'])('uses %s for an ordinary child or deeper asset note without listing the vault', async (owner) => {
    const asset = 'Alpha/assets/Diagram.md';
    const { app, list, read } = fixture({ [asset]: 'diagram', 'Other.md': null, [owner]: bound(UUID), [RESEARCH]: 'research' });
    for (const start of [RESEARCH, asset]) {
      await expect(resolveNavigation(app, start)).resolves.toEqual([{ notePath: owner, uuid: UUID }]);
    }
    expect(list).not.toHaveBeenCalled();
    expect(read.mock.calls.map(([file]) => file)).toEqual([RESEARCH, owner, asset, owner]);
  });

  it('prefers the directly bound note without reading unrelated or enclosing notes', async () => {
    const { app, read } = fixture({ 'Alpha.md': null, [RESEARCH]: bound(UUID) });
    expect(await resolveNavigation(app, RESEARCH)).toEqual([{ notePath: RESEARCH, uuid: UUID }]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['Alpha.md', RESEARCH])('compares normalized aliases from %s and reads only the relevant note files', async (start) => {
    const { app, list, read } = fixture({ 'Alpha..md': bound(OTHER_UUID), 'Alpha.md': bound(UUID), 'Other.md': null, [RESEARCH]: 'notes' });
    expect(await resolveNavigation(app, start)).toEqual([
      { notePath: 'Alpha.md', uuid: UUID },
      { notePath: 'Alpha..md', uuid: OTHER_UUID }
    ]);
    expect(read).not.toHaveBeenCalledWith('Other.md');
    expect(list).not.toHaveBeenCalled();
    expect(await resolveNavigation(app, start, ['/Alpha..md'])).toEqual([{ notePath: 'Alpha.md', uuid: UUID }]);
  });

  it.each([RESEARCH, 'Alpha.md', 'Alpha/Alpha.md'])('keeps both competing owners visible from %s', async (start) => {
    const { app } = fixture({ 'Alpha.md': bound(UUID), 'Alpha/Alpha.md': bound(OTHER_UUID), [RESEARCH]: 'plain' });
    const owners = await resolveNavigation(app, start);
    expect(owners).toHaveLength(2);
    expect(owners).toContainEqual({ notePath: 'Alpha.md', uuid: UUID });
    expect(owners).toContainEqual({ notePath: 'Alpha/Alpha.md', uuid: OTHER_UUID });
  });

  it('does not silently choose the nearest of conflicting enclosing bindings', async () => {
    const start = 'Alpha/assets/Diagram.md';
    const { app } = fixture({ 'Alpha.md': bound(UUID), 'Alpha/assets.md': bound(OTHER_UUID), [start]: 'plain' });
    expect(await resolveNavigation(app, start)).toEqual([
      { notePath: 'Alpha.md', uuid: UUID },
      { notePath: 'Alpha/assets.md', uuid: OTHER_UUID }
    ]);
  });

  it('disregards a second layout without an identifier and returns no owner when both are unbound', async () => {
    const notes = { 'Alpha.md': 'plain', 'Alpha/Alpha.md': bound(UUID), [RESEARCH]: 'plain' };
    const { app } = fixture(notes);
    expect(await resolveNavigation(app, RESEARCH)).toEqual([{ notePath: 'Alpha/Alpha.md', uuid: UUID }]);
    notes['Alpha/Alpha.md'] = 'plain';
    expect(await resolveNavigation(app, RESEARCH)).toEqual([]);
  });

  it.each([null, bound('invalid'), '---\nexnf:'])('rejects missing evidence instead of guessing a binding (%s)', async (bad) => {
    const { app } = fixture({ 'Alpha.md': bad, 'Alpha/Alpha.md': bound(UUID), [RESEARCH]: 'plain' });
    await expect(resolveNavigation(app, RESEARCH)).rejects.toThrow();
    await expect(resolveNavigation(app, 'Alpha.md')).rejects.toThrow();
  });

  it('rejects an excluded starting note and omits excluded owners before reading them', async () => {
    const { app, read } = fixture({ 'Alpha.md': null, [RESEARCH]: 'plain' });
    await expect(resolveNavigation(app, 'Alpha.md', ['/Alpha.md'])).rejects.toThrow('excluded');
    expect(await resolveNavigation(app, RESEARCH, ['/Alpha.md'])).toEqual([]);
    expect(read.mock.calls).toEqual([[RESEARCH]]);
  });
});

describe('marker owners', () => {
  it('returns all verified owners without relying on cached frontmatter or counting templates', async () => {
    const { app } = fixture({ 'A.md': bound(UUID), 'B.md': bound(UUID), 'C.md': bound(OTHER_UUID), 'Template.md': null });
    expect(await findMarkerOwners(app, UUID, ['/Template.md'])).toEqual(['A.md', 'B.md']);
    expect(await findMarkerOwners(app, OTHER_UUID, ['/Template.md'])).toEqual(['C.md']);
    expect(await findMarkerOwners(app, OTHER_UUID, ['/Template.md', 'C.md'])).toEqual([]);
  });

  it('does not claim ownership is clear when a potential duplicate cannot be read', async () => {
    const { app } = fixture({ 'A.md': bound(UUID), 'B.md': null });
    await expect(findMarkerOwners(app, UUID)).rejects.toThrow('B.md');
  });
});

function bound(uuid: string): string {
  return `---\nexnf: ${uuid}\n---\n`;
}

function fixture(notes: Record<string, null | string>): {
  app: App;
  list: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn<(file: string) => Promise<string>>>;
} {
  const list = vi.fn(async () => ({ files: Object.keys(notes), folders: [] }));
  const read = vi.fn(async (file: string) => {
    const content = notes[file];
    if (typeof content !== 'string') {
      throw new Error(`Cannot read ${file}`);
    }
    return content;
  });
  const app = {
    vault: {
      adapter: { list, read },
      getAbstractFileByPath: (file: string) => Object.hasOwn(notes, file) ? { path: file } : null,
      getMarkdownFiles: () => Object.keys(notes).map((path) => ({ path }))
    }
  } as unknown as App;
  return { app, list, read };
}
