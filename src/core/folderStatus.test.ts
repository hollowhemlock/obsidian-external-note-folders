import path from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import { auditFixture } from '../../test/support/auditFixture.ts';
import { folderAttention } from './folderAttention.ts';
import {
  buildExternalRepair,
  buildNoteRepair,
  checkMoveCoverage
} from './folderRepair.ts';
import { folderStatusTable } from './folderStatusCsv.ts';
import { buildLeafReport } from './leafReport.ts';
import {
  DEFAULT_TREE_QUERY,
  queryTree
} from './leafTree.ts';

const UUID = '11111111-1111-4111-8111-111111111111';
function fixture(notePath = 'Elsewhere.md', externalRoot?: string): { folder: string; scan: ReturnType<typeof auditFixture> } {
  const scan = auditFixture();
  if (externalRoot) {
    scan.externalRoot = externalRoot;
    scan.external.rootPath = externalRoot;
  }
  const folder = path.join(scan.externalRoot, 'Folder');
  scan.folders.push(folder);
  scan.notes.push({ hasExnf: true, notePath: path.join(scan.vaultRoot, notePath), relativePath: notePath, status: 'valid', uuid: UUID, value: UUID });
  scan.markers.push({ folderPath: folder, format: 'uuid-named', markerPath: path.join(folder, `${UUID}.exnf`), status: 'valid', uuid: UUID });
  scan.vault.bindings.set(UUID, notePath);
  scan.external.bindings.set(UUID, folder);
  return { folder, scan };
}
describe('folder status evidence', () => {
  it('pairs competing folder notes with their own verified UUID locations', () => {
    const { folder, scan } = fixture('Folder.md');
    const moved = path.join(scan.externalRoot, 'Archive');
    const other = '22222222-2222-4222-8222-222222222222';
    scan.folders.push(moved);
    scan.notes.push({
      hasExnf: true,
      notePath: path.join(scan.vaultRoot, 'Folder/Folder.md'),
      relativePath: 'Folder/Folder.md',
      status: 'valid',
      uuid: other,
      value: other
    });
    scan.markers.push({ folderPath: moved, format: 'uuid-named', markerPath: path.join(moved, `${other}.exnf`), status: 'valid', uuid: other });
    scan.vault.bindings.set(other, 'Folder/Folder.md');
    scan.external.bindings.set(other, moved);
    const node = buildLeafReport(scan).tree?.find((item) => item.folderPath === folder);
    expect(node?.conflict).toBe(true);
    expect(node?.notes).toMatchObject([{ matchedFolders: [folder], notePath: 'Folder.md' }, { matchedFolders: [moved], notePath: 'Folder/Folder.md' }]);
  });
  it.each(['root', 'malformed', 'legacy conflict', 'unchecked', 'marker directory', 'marker link'])(
    'keeps %s as evidence without pairing it as a competing note destination',
    (kind) => {
      const { folder, scan } = fixture('Folder.md');
      const other = '22222222-2222-4222-8222-222222222222';
      scan.notes.push({
        ...scan.notes[0]!,
        notePath: path.join(scan.vaultRoot, 'Folder/Folder.md'),
        relativePath: 'Folder/Folder.md',
        uuid: other,
        value: other
      });
      const markerPath = path.join(folder, '.exnf');
      if (kind === 'root') {
        scan.markers[0] = { ...scan.markers[0]!, folderPath: scan.externalRoot, markerPath: path.join(scan.externalRoot, `${UUID}.exnf`) };
        scan.external.bindings.set(UUID, scan.externalRoot);
      } else if (kind === 'legacy conflict') {
        scan.markers.push({ folderPath: folder, format: 'legacy', markerPath, status: 'valid', uuid: other });
      } else if (kind === 'marker directory') {
        scan.folders.push(markerPath);
      } else if (kind === 'marker link') {
        scan.issues.push({ kind: 'link', location: markerPath, reason: 'Unchecked link', scope: 'external', unchecked: true });
      } else {
        const status = kind === 'malformed' ? 'invalid-marker' : 'unchecked-marker';
        scan.markers.push({ folderPath: folder, format: 'legacy', markerPath, status, uuid: '' });
      }
      const node = buildLeafReport(scan).tree?.find((item) => item.folderPath === folder);
      expect(node?.notes).toMatchObject([{ matchedFolders: [], uuid: UUID }, { matchedFolders: [], uuid: other }]);
      expect(node?.evidence?.relatedFolders).toContain(kind === 'root' ? scan.externalRoot : folder);
    }
  );
  it('separates an inspectable moved binding from a root-level copy for missing marker repair', () => {
    const { folder, scan } = fixture('Elsewhere.md');
    scan.folders.push(path.join(scan.externalRoot, 'Elsewhere'));
    scan.markers.push({ ...scan.markers[0]!, folderPath: scan.externalRoot, markerPath: path.join(scan.externalRoot, `${UUID}.exnf`) });
    const node = buildLeafReport(scan).tree?.find((item) => item.relativePath === 'Elsewhere');
    expect(node?.notes).toMatchObject([{ matchedFolders: [folder], uuid: UUID }]);
    expect(node?.evidence?.relatedFolders).toContain(scan.externalRoot);
  });
  it('hides unreadable boundaries without hiding marker warnings or relaxing parent restrictions', () => {
    const { scan } = fixture('Folder.md');
    scan.statusScanMode = 'filtered';
    const boundary = path.join(scan.externalRoot, 'Parent/Unreadable');
    scan.folders.push(path.join(scan.externalRoot, 'Parent'), boundary);
    scan.issues.push({ kind: 'directory', location: boundary, reason: 'Directory could not be fully read.', scope: 'external', unchecked: true });
    scan.issues.push({
      kind: 'marker',
      location: path.join(scan.externalRoot, 'Folder/.exnf'),
      reason: 'Unreadable marker',
      scope: 'external',
      unchecked: true
    });
    const model = buildLeafReport(scan);
    const parent = model.tree?.find((node) => node.relativePath === 'Parent');
    const unreadable = model.tree?.find((node) => node.folderPath === boundary);
    const marked = model.tree?.find((node) => node.relativePath === 'Folder');
    expect(parent?.blocked).toBe(true);
    expect(parent?.evidence?.physicalLeaf).toBe(false);
    expect(unreadable?.hiddenByCoverage).toBe(true);
    expect(marked?.hiddenByCoverage).not.toBe(true);
    expect(queryTree(model, DEFAULT_TREE_QUERY).visible.has(marked!.id)).toBe(true);
  });

  it.each([
    ['valid', true, false, 'Contains bound subfolders'],
    ['valid', false, false, 'Contains descendant markers'],
    ['invalid-marker', false, false, 'Contains descendant markers'],
    ['unchecked-marker', false, true, 'Contains descendant markers'],
    ['valid', true, true, 'Contains bound subfolders']
  ])('describes containers with %s descendants, associated=%s, incomplete=%s', (markerStatus, associated, incomplete, expected) => {
    const { scan } = fixture('Container/deep/Folder.md');
    const folderPath = path.join(scan.externalRoot, 'Container/deep/Folder');
    scan.folders = [folderPath, path.join(scan.externalRoot, 'Ordinary')];
    scan.markers[0] = {
      folderPath,
      format: 'uuid-named',
      markerPath: path.join(folderPath, `${UUID}.exnf`),
      status: markerStatus,
      uuid: markerStatus === 'valid' ? UUID : ''
    };
    scan.external.bindings.set(UUID, folderPath);
    if (!associated) {
      scan.notes = [];
    }
    if (incomplete) {
      const gap = path.join(scan.externalRoot, 'Gap');
      scan.folders.push(gap);
      scan.issues.push({ kind: 'directory', location: gap, reason: 'Unreadable', scope: 'external', unchecked: true });
    }
    const model = buildLeafReport(scan);
    const parent = model.tree?.find((node) => node.relativePath === 'Container');
    expect(parent?.evidence).toMatchObject({
      descendants: { boundFolders: associated ? 1 : 0, markedFolders: 1 },
      marker: 'absent',
      status: expected
    });
    expect(parent?.blocked).toBe(true);
    expect(parent?.evidence?.explanations.join(' ')).toContain('It can remain an ordinary container');
    expect(model.tree?.find((node) => node.relativePath === 'Ordinary')?.evidence?.status).toBe('Unassigned folder');
    const filtered = queryTree(model, { ...DEFAULT_TREE_QUERY, status: expected });
    expect(filtered.matched.has(parent!.id)).toBe(true);
    expect(folderStatusTable([parent!]).rows[0]?.['explanation']).toContain('cannot be adopted as a whole');
    expect(model.rootFolder?.evidence?.descendants?.markedFolders).toBe(1);
  });
  it('keeps identified parents in missing-marker results above bound descendants', () => {
    const { scan } = fixture('Folder/Child.md');
    const child = path.join(scan.externalRoot, 'Folder/Child');
    const parentUuid = '22222222-2222-4222-8222-222222222222';
    scan.folders.push(child);
    scan.markers[0]!.folderPath = child;
    scan.markers[0]!.markerPath = path.join(child, `${UUID}.exnf`);
    scan.external.bindings.set(UUID, child);
    scan.notes.push({
      hasExnf: true,
      notePath: path.join(scan.vaultRoot, 'Folder.md'),
      relativePath: 'Folder.md',
      status: 'valid',
      uuid: parentUuid,
      value: parentUuid
    });
    scan.vault.bindings.set(parentUuid, 'Folder.md');
    const model = buildLeafReport(scan);
    const parent = model.tree!.find((node) => node.relativePath === 'Folder')!;
    expect(parent.evidence).toMatchObject({
      descendants: { boundFolders: 1, markedFolders: 1 },
      exact: 'present',
      marker: 'absent',
      status: 'Marker absent here',
      yaml: 'present'
    });
    expect(parent.blocked).toBe(true);
    const filtered = queryTree(model, { ...DEFAULT_TREE_QUERY, status: 'Marker absent here' });
    expect(filtered.matched.has(parent.id)).toBe(true);
    const exported = folderStatusTable([parent]).rows[0];
    expect(exported?.['status']).toBe('Marker absent here');
    expect(exported?.['explanation']).toContain('including 1 observed binding');
  });
  it('preserves local identity problems above bound descendants', () => {
    const { scan } = fixture('Folder/Child.md');
    const child = path.join(scan.externalRoot, 'Folder/Child');
    scan.folders.push(child);
    scan.markers[0]!.folderPath = child;
    scan.markers[0]!.markerPath = path.join(child, `${UUID}.exnf`);
    scan.notes.push({
      hasExnf: true,
      notePath: path.join(scan.vaultRoot, 'Folder.md'),
      relativePath: 'Folder.md',
      status: 'invalid-property',
      uuid: '',
      value: 'bad'
    });
    const parent = buildLeafReport(scan).tree?.find((node) => node.relativePath === 'Folder');
    expect(parent?.evidence?.status).toBe('Ambiguous or invalid evidence');
    expect(parent?.evidence?.descendants).toEqual({ boundFolders: 1, markedFolders: 1 });
  });
  it.each([
    ['valid', 'Bound at expected path'],
    ['missing-property', 'No matching note identity'],
    ['invalid-property', 'Ambiguous or invalid evidence'],
    ['unchecked-frontmatter', 'Unchecked']
  ])('classifies exact notes with %s frontmatter as %s', (noteStatus, expectedStatus) => {
    const { folder, scan } = fixture('Folder.md');
    const note = scan.notes[0];
    if (note && noteStatus !== 'valid') {
      note.status = noteStatus;
      note.uuid = '';
    }
    expect(buildLeafReport(scan).tree?.find((row) => row.folderPath === folder)?.evidence?.status).toBe(expectedStatus);
  });
  it('does not turn unreadable root evidence into absent expected paths', () => {
    const { scan } = fixture();
    scan.folders = [];
    scan.markers = [];
    scan.external.accessErrors.push({ location: scan.externalRoot, message: 'Unreadable root' });
    scan.issues.push({ location: scan.externalRoot, reason: 'Unreadable root', unchecked: true });
    const expected = buildLeafReport(scan).tree?.find((row) => row.kind === 'virtual');
    expect(expected?.evidence?.status).toBe('Unchecked');
    expect(expected?.evidence?.marker).toBe('unchecked');
  });
  it('keeps malformed markers and duplicate identities separate from confirmed bindings', () => {
    const { folder, scan } = fixture('Folder.md');
    scan.external.duplicatePaths.set(UUID, [folder, path.join(scan.externalRoot, 'Copy')]);
    expect(buildLeafReport(scan).tree?.find((row) => row.folderPath === folder)?.evidence?.status).toBe('Ambiguous or invalid evidence');
    scan.external.duplicatePaths.clear();
    const marker = scan.markers[0];
    if (marker) {
      // Keep the UUID but invalidate the file evidence.
      marker.status = 'invalid-marker';
    }
    expect(buildLeafReport(scan).tree?.find((row) => row.folderPath === folder)?.evidence?.marker).toBe('invalid');
  });
  it('treats matching legacy and UUID-named markers as one compatible identity', () => {
    const { folder, scan } = fixture('Folder.md');
    scan.markers.push({
      folderPath: folder,
      format: 'legacy',
      markerPath: path.join(folder, '.exnf'),
      status: 'valid',
      uuid: UUID
    });

    const node = buildLeafReport(scan).tree?.find((row) => row.folderPath === folder);
    expect(node?.evidence).toMatchObject({
      bindingNote: 'Folder.md',
      status: 'Bound at expected path',
      uuid: UUID
    });
    expect(node?.conflict).toBe(false);
    expect(node?.evidence?.explanations.join(' ')).toContain('run marker migration');
  });
  it('preserves unreadable marker evidence as unchecked', () => {
    const { folder, scan } = fixture('Folder.md');
    const marker = scan.markers[0];
    if (!marker) {
      throw new Error('Fixture marker missing.');
    }
    marker.status = 'unchecked-marker';
    marker.uuid = '';
    scan.external.bindings.clear();
    scan.issues.push({ kind: 'marker', location: marker.markerPath, reason: 'Legacy marker could not be read.', scope: 'external', unchecked: true });
    const node = buildLeafReport(scan).tree?.find((row) => row.folderPath === folder);
    expect(node?.evidence).toMatchObject({ marker: 'unchecked', status: 'Unchecked' });
    expect(node?.conflict).toBe(false);
  });
  it('finds UUID bindings elsewhere and keeps virtual paths optional', () => {
    const { folder, scan } = fixture();
    const model = buildLeafReport(scan);
    const node = model.tree?.find((row) => row.folderPath === folder);
    expect(node?.evidence).toMatchObject({ exact: 'absent', marker: 'present', physicalLeaf: true, status: 'Bound at different path', yaml: 'present' });
    expect(node?.notes[0]?.notePath).toBe('Elsewhere.md');
    const physical = queryTree(model, DEFAULT_TREE_QUERY);
    expect(physical.visible.size).toBe(1);
    const overlay = queryTree(model, { ...DEFAULT_TREE_QUERY, includeExpected: true });
    expect(overlay.visible.size).toBe(2);
    expect(model.tree?.find((row) => row.kind === 'virtual')?.evidence?.status).toBe('Expected path differs; bound elsewhere');
    expect(folderStatusTable(model.tree ?? []).rows).toHaveLength(2);
  });
  it('detects conflict even with all three tags present', () => {
    const { scan } = fixture('Folder.md');
    if (scan.notes[0]) {
      scan.notes[0].uuid = '22222222-2222-4222-8222-222222222222';
    }
    expect(buildLeafReport(scan).tree?.[0]?.evidence).toMatchObject({ exact: 'present', marker: 'present', status: 'Identity conflict', yaml: 'present' });
  });
  it('classifies a valid nested marker as an identity conflict', () => {
    const { folder, scan } = fixture('Folder.md');
    const childUuid = '22222222-2222-4222-8222-222222222222';
    const child = path.join(folder, 'Content', 'Child');
    const notePath = 'Folder/Content/Child.md';
    scan.folders.push(child);
    scan.notes.push({
      hasExnf: true,
      notePath: path.join(scan.vaultRoot, notePath),
      relativePath: notePath,
      status: 'valid',
      uuid: childUuid,
      value: childUuid
    });
    scan.markers.push({
      folderPath: child,
      format: 'uuid-named',
      markerPath: path.join(child, `${childUuid}.exnf`),
      status: 'valid',
      uuid: childUuid
    });
    scan.vault.bindings.set(childUuid, notePath);
    scan.external.bindings.set(childUuid, child);
    const model = buildLeafReport(scan);
    const node = model.tree?.find((row) => row.folderPath === child);
    expect(node?.evidence).toMatchObject({ exact: 'present', marker: 'present', status: 'Identity conflict', yaml: 'present' });
    expect(node?.conflict).toBe(true);
    const parent = model.tree!.find((row) => row.folderPath === folder)!;
    expect(parent.evidence?.status).toBe('Identity conflict');
    expect(folderAttention(parent)).toBe('conflict');
    expect(folderAttention(model.tree!.find((row) => row.folderPath === path.join(folder, 'Content'))!)).toBe('neutral');
    expect(model.rootFolder?.conflict).toBe(false);
  });

  // Product intent 6 / status health: incomplete discovery is not a broken observed binding.
  it.each(['excluded', 'links', 'child-read', 'other-read', 'vault-note', 'vault-directory', 'repository', 'malformed'] as const)(
    'keeps a checked matching binding healthy with %s gaps or findings',
    (kind) => {
      const { folder, scan } = fixture('Folder.md');
      scan.statusScanMode = kind === 'excluded' ? 'filtered' : 'unfiltered';
      const externalPath = path.join(kind === 'child-read' || kind === 'excluded' ? folder : scan.externalRoot, 'unchecked');
      if (kind === 'excluded') {
        scan.external.ignoredDirectories.push({ folderPath: externalPath, relativePath: 'Folder/unchecked' });
      }
      const vault = kind === 'vault-note' || kind === 'vault-directory';
      const issueKinds = {
        'child-read': 'directory',
        'excluded': 'directory',
        'links': 'link',
        'malformed': 'marker',
        'other-read': 'directory',
        'repository': 'directory',
        'vault-directory': 'directory',
        'vault-note': 'note'
      } as const;
      const count = kind === 'links' ? 803 : 1;
      for (let i = 0; i < count; i++) {
        scan.issues.push({
          ...(kind === 'repository' ? { code: 'git-repository-unavailable' as const } : {}),
          ...(kind === 'excluded' ? { exclusionSource: 'git' as const } : {}),
          kind: issueKinds[kind],
          location: vault ? path.join(scan.vaultRoot, 'Other') : `${externalPath}${kind === 'links' ? String(i) : ''}`,
          reason: 'Fixture gap or finding',
          scope: vault ? 'vault' : 'external',
          unchecked: kind !== 'malformed'
        });
      }
      const model = buildLeafReport(scan);
      const node = model.tree!.find((row) => row.folderPath === folder)!;
      expect(folderAttention(node)).toBe('healthy');
      expect(queryTree(model, { ...DEFAULT_TREE_QUERY, needsReview: true }).matched.has(node.id)).toBe(false);
      expect(model.rootFolder?.evidence?.descendants?.boundFolders).toBe(1);
      expect(folderStatusTable([node]).rows[0]?.['confidence']).toBe(kind === 'malformed' ? 'checked' : 'provisional');
    }
  );

  it.each(['directory', 'note', 'marker'] as const)('keeps unreadable local %s evidence out of observed binding counts', (kind) => {
    const { folder, scan } = fixture('Folder.md');
    if (kind === 'marker') {
      scan.markers.push({ folderPath: folder, format: 'legacy', markerPath: path.join(folder, '.exnf'), status: 'unchecked-marker', uuid: '' });
    } else if (kind === 'note') {
      Object.assign(scan.notes[0]!, { status: 'unchecked-frontmatter', uuid: '' });
    }
    scan.issues.push({
      kind,
      location: { directory: folder, marker: path.join(folder, '.exnf'), note: scan.notes[0]!.notePath }[kind],
      reason: 'Cannot read',
      scope: kind === 'note' ? 'vault' : 'external',
      unchecked: true
    });
    const model = buildLeafReport(scan);
    const node = model.tree!.find((row) => row.folderPath === folder)!;
    expect(folderAttention(node)).toBe('review');
    expect(model.rootFolder?.evidence?.descendants?.boundFolders).toBe(0);
  });
  it('separates ancestor markers, candidate names, and absent yaml', () => {
    const { folder, scan } = fixture('Other/Child.md');
    scan.folders.push(path.join(folder, 'Child'));
    const child = buildLeafReport(scan).tree?.find((row) => row.relativePath.endsWith('Child'));
    expect(child?.evidence).toMatchObject({ marker: 'absent', status: 'Inside a marked folder', yaml: 'absent' });
    expect(child?.evidence?.candidates).toHaveLength(1);
  });
  it('keeps unrelated gaps provisional and visible while allowing both selected moves', () => {
    const { folder, scan } = fixture();
    scan.issues.push({
      exclusionSource: 'settings',
      kind: 'directory',
      location: path.join(scan.externalRoot, 'ignored'),
      reason: 'Excluded',
      scope: 'external',
      unchecked: true
    });
    expect(buildLeafReport(scan).tree?.find((row) => row.folderPath === folder)?.evidence?.confidence).toBe('provisional');
    expect(checkMoveCoverage(scan, folder, 'Elsewhere.md').warning).toContain(path.join(scan.externalRoot, 'ignored'));
    expect(buildNoteRepair(scan, folder, { aliases: [], path: 'Elsewhere.md' }, 0, []).notePath).toBe('Folder.md');
    expect(buildExternalRepair(scan, folder, 0).rows[0]?.kind).toBe('move');
    expect(scan.issues).toHaveLength(1);
  });
  it.each(process.platform === 'win32' ? ['D:/', '//server/share/'] : ['/'])('scopes gaps for both moves at filesystem root %s', (root) => {
    const { folder, scan } = fixture('Elsewhere.md', path.resolve(root));
    const location = path.join(scan.externalRoot, 'Other');
    const note = { aliases: [], path: 'Elsewhere.md' };
    scan.issues.push({ kind: 'directory', location, reason: 'Unreadable', scope: 'external', unchecked: true });
    expect(checkMoveCoverage(scan, folder, note.path).warning).toContain(location);
    expect(buildNoteRepair(scan, folder, note, 0, []).notePath).toBe('Folder.md');
    expect(buildExternalRepair(scan, folder, 0).rows[0]?.kind).toBe('move');

    scan.issues.push({ kind: 'directory', location: scan.externalRoot, reason: 'Unreadable', scope: 'external', unchecked: true });
    expect(() => buildNoteRepair(scan, folder, note, 0, [])).toThrow(scan.externalRoot);
    expect(() => buildExternalRepair(scan, folder, 0)).toThrow(scan.externalRoot);
  });
  it.each(
    [
      ['', 'directory'],
      ['../audit-external-sibling', 'directory'],
      ['Folder', 'directory'],
      ['Folder/Child', 'directory'],
      ['Archive', 'directory'],
      ['Archive/.exnf', 'marker'],
      ['Archive/Elsewhere', 'directory'],
      ['Archive/Elsewhere/Child', 'link'],
      ['Other.md', 'note']
    ] as const
  )('blocks either move for incomplete evidence at %s (%s)', (relative, kind) => {
    const note = 'Archive/Elsewhere.md';
    const { folder, scan } = fixture(note);
    const location = path.resolve(kind === 'note' ? scan.vaultRoot : scan.externalRoot, relative);
    scan.issues.push({ kind, location, reason: 'Unavailable', unchecked: true });
    expect(() => buildNoteRepair(scan, folder, { aliases: [], path: note }, 0, [])).toThrow(location);
    expect(() => buildExternalRepair(scan, folder, 0)).toThrow(location);
  });
  it('requires coverage of remembered copies and the configured root even for a locally checked binding', () => {
    const { folder, scan } = fixture();
    const location = path.join(scan.externalRoot, 'Archive');
    scan.issues.push({ code: 'git-repository-unavailable', kind: 'directory', location, reason: 'Invalid gitfile', unchecked: true });
    expect(() => checkMoveCoverage(scan, folder, 'Elsewhere.md', [path.join(location, 'Copy')])).toThrow(location);
    expect(checkMoveCoverage(scan, folder, 'Elsewhere.md', [`${location}-old`]).warning).toContain(location);
    scan.external.accessErrors.push({ location: scan.externalRoot, message: 'Unreadable' });
    expect(() => buildNoteRepair(scan, folder, { aliases: [], path: 'Elsewhere.md' }, 0, [])).toThrow(scan.externalRoot);
    expect(() => buildExternalRepair(scan, folder, 0)).toThrow(scan.externalRoot);
  });
  it('scopes external moves to the selected binding and rejects occupied destinations', () => {
    const { folder, scan } = fixture();
    const plan = buildExternalRepair(scan, folder, 4);
    expect(plan.rows).toHaveLength(1);
    expect(() => buildExternalRepair(scan, folder, 4, ['Folder/'])).toThrow('ignore');
    expect(plan.rows[0]).toMatchObject({ kind: 'move', sourcePath: folder, uuid: UUID });
    scan.folders.push(path.join(scan.externalRoot, 'Elsewhere'));
    expect(() => buildExternalRepair(scan, folder, 4)).toThrow('safety');
  });

  it('ignores unrelated notes without a supported derived path during external repair', () => {
    const { folder, scan } = fixture();
    scan.notes.push({
      hasExnf: false,
      notePath: path.join(scan.vaultRoot, 'README.MD'),
      relativePath: 'README.MD',
      status: 'missing-property',
      uuid: '',
      value: ''
    });
    expect(buildExternalRepair(scan, folder, 4).rows).toHaveLength(1);
  });

  it('rejects moving an external folder into its own subtree', () => {
    const { folder, scan } = fixture('Folder/Child.md');
    expect(() => buildExternalRepair(scan, folder, 0)).toThrow('overlap');
  });

  it('plans only a note move preserving identity and aliases', () => {
    const { folder, scan } = fixture();
    const plan = buildNoteRepair(scan, folder, { aliases: ['Keep'], path: 'Elsewhere.md' }, 3, []);
    expect(plan).toMatchObject({
      aliases: ['Keep', 'Elsewhere'],
      mutationSequence: 3,
      notePath: 'Folder.md',
      repair: true,
      sourcePath: 'Elsewhere.md',
      uuid: UUID
    });
  });
});
