import path from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import { auditFixture } from '../../test/support/auditFixture.ts';
import {
  aliasesWithPreviousName,
  buildAdoptionResumeSnapshot,
  buildGroupAdoptionPlan,
  confirmedNoteLayout,
  noteMatchReason
} from './groupAdoption.ts';
import {
  DEFAULT_LEAF_QUERY,
  maximumGroupDepth,
  queryLeaves
} from './leafQuery.ts';
import { buildLeafReport } from './leafReport.ts';
import { deriveExternalFolderPath } from './pathPolicy.ts';

const UUID = '11111111-1111-4111-8111-111111111111';
function addNote(input: ReturnType<typeof fixture>, relativePath: string, uuid = ''): void {
  input.snapshot.notes.push({
    hasExnf: !!uuid,
    notePath: path.join(input.snapshot.vaultRoot, relativePath),
    relativePath,
    status: uuid ? 'valid' : 'missing-property',
    uuid,
    value: uuid
  });
}
function fixture(): Parameters<typeof buildGroupAdoptionPlan>[0] {
  const snapshot = auditFixture();
  const folderPath = path.join(snapshot.externalRoot, 'Projects', 'Example');
  snapshot.folders.push(folderPath);
  return { folderPath, ignorePatterns: [], move: false, mutationSequence: 0, note: null, snapshot, uuid: UUID };
}
function resumeFixture(): { note: { aliases: undefined; path: string } } & ReturnType<typeof fixture> {
  const input = fixture();
  const notePath = 'Projects/Example.md';
  addNote(input, notePath, UUID);
  input.snapshot.markers.push({
    folderPath: input.folderPath,
    format: 'uuid-named',
    markerPath: path.join(input.folderPath, `${UUID}.exnf`),
    status: 'valid',
    uuid: UUID
  });
  input.inspectionPolicy = {
    externalRoot: input.snapshot.externalRoot,
    ignorePatterns: [],
    kind: 'filtered-adoption-v1',
    knownMarkerPaths: [],
    omissions: [],
    templatePatterns: [],
    vaultRoot: input.snapshot.vaultRoot
  };
  return { ...input, note: { aliases: undefined, path: notePath } };
}

// ADR-0032: only a derived planner view masks the operation's own effects.
describe('adoption resume evidence', () => {
  it('replans completed effects while preserving the original verification evidence and indexes', () => {
    const input = resumeFixture();
    const { snapshot } = input;
    snapshot.markers.push({ ...snapshot.markers[0]! });
    snapshot.vault.bindings.set(UUID, input.note.path);
    snapshot.external.bindings.set(UUID, input.folderPath);
    const before = structuredClone(snapshot);
    expect(() => buildGroupAdoptionPlan(input)).toThrow('Existing UUID adoption');

    const projected = buildAdoptionResumeSnapshot(snapshot, { folderPath: input.folderPath, notePath: input.note.path, uuid: UUID });

    expect(buildGroupAdoptionPlan({ ...input, snapshot: projected })).toMatchObject({ notePath: input.note.path, uuid: UUID });
    expect(projected.markers).toEqual([]);
    expect(projected.notes).toEqual([{ ...before.notes[0], hasExnf: false, status: 'missing-property', uuid: '' }]);
    expect({ ...projected, markers: before.markers, notes: before.notes }).toEqual(before);
    expect(snapshot).toEqual(before);
  });

  it.each([
    ['other owner', 'another note'],
    ['other local marker', 'Conflicting marker'],
    ['same UUID elsewhere', 'Conflicting marker'],
    ['unchecked target', 'Unchecked evidence']
  ])(
    'retains %s as a planner blocker',
    (conflict, expectedError) => {
      const input = resumeFixture();
      if (conflict === 'other owner') {
        addNote(input, 'Other.md', UUID);
      } else if (conflict === 'unchecked target') {
        input.snapshot.issues.push({ location: input.folderPath, reason: 'Unreadable', unchecked: true });
      } else {
        const folderPath = conflict === 'other local marker' ? input.folderPath : path.join(input.snapshot.externalRoot, 'Other');
        const uuid = conflict === 'other local marker' ? '22222222-2222-4222-8222-222222222222' : UUID;
        input.snapshot.markers.push({ folderPath, format: 'uuid-named', markerPath: path.join(folderPath, `${uuid}.exnf`), status: 'valid', uuid });
      }
      const projected = buildAdoptionResumeSnapshot(input.snapshot, { folderPath: input.folderPath, notePath: input.note.path, uuid: UUID });
      expect(() => buildGroupAdoptionPlan({ ...input, snapshot: projected })).toThrow(expectedError);
    }
  );

  it.each(['invalid', 'unchecked', 'legacy', 'different case', 'unnormalized path'])(
    'retains a marker with %s instead of masking it as an own effect',
    (difference) => {
      const input = resumeFixture();
      const marker = input.snapshot.markers[0]!;
      if (difference === 'invalid' || difference === 'unchecked') {
        marker.status = difference;
      } else if (difference === 'legacy') {
        marker.format = 'legacy';
        marker.markerPath = path.join(input.folderPath, '.exnf');
      } else if (difference === 'different case') {
        marker.markerPath = marker.markerPath.toUpperCase();
      } else {
        marker.markerPath = `${input.folderPath}${path.sep}.${path.sep}${UUID}.exnf`;
      }
      const projected = buildAdoptionResumeSnapshot(input.snapshot, { folderPath: input.folderPath, notePath: input.note.path, uuid: UUID });
      expect(projected.markers).toEqual(input.snapshot.markers);
      expect(() => buildGroupAdoptionPlan({ ...input, snapshot: projected })).toThrow('Conflicting marker');
    }
  );

  it.each([UUID, '22222222-2222-4222-8222-222222222222'])('checks only the first exact note-path match with UUID %s', (firstUuid) => {
    const input = resumeFixture();
    input.snapshot.notes[0]!.uuid = firstUuid;
    addNote(input, input.note.path, UUID);
    const before = structuredClone(input.snapshot);
    const projected = buildAdoptionResumeSnapshot(input.snapshot, { folderPath: input.folderPath, notePath: input.note.path, uuid: UUID });
    expect(projected.notes[0]).toEqual(firstUuid === UUID ? { ...before.notes[0], hasExnf: false, status: 'missing-property', uuid: '' } : before.notes[0]);
    expect(projected.notes[1]).toEqual(before.notes[1]);
    expect(input.snapshot).toEqual(before);
  });

  it('leaves note evidence unchanged when the supplied path differs', () => {
    const input = resumeFixture();
    const projected = buildAdoptionResumeSnapshot(input.snapshot, { folderPath: input.folderPath, notePath: input.note.path.toUpperCase(), uuid: UUID });
    expect(projected.notes).toEqual(input.snapshot.notes);
    expect(() => buildGroupAdoptionPlan({ ...input, snapshot: projected })).toThrow('Existing UUID adoption');
  });
});

describe('explicit folder group adoption', () => {
  it('warns when a move breaks inheritance through a sanitized owner name', () => {
    const input = fixture();
    const note = { aliases: [], path: 'Old..md' };
    addNote(input, note.path);
    addNote(input, 'Old/Research.md');
    expect(buildGroupAdoptionPlan({ ...input, move: true, note }).warnings.join(' ')).toContain('Old/Research.md');
  });

  it('retains logical descendants even when their paths cannot be mirrored', () => {
    const input = fixture();
    const child = `Projects/Example/${'123456789012/'.repeat(20)}Research.md`;
    addNote(input, child);
    expect(buildGroupAdoptionPlan(input).descendants).toEqual([child]);
    input.snapshot.notes = [];
    addNote(input, child, '223e4567-e89b-42d3-a456-426614174000');
    expect(() => buildGroupAdoptionPlan(input)).toThrow(child);
    addNote(input, 'Projects/Example.md');
    expect(() => buildGroupAdoptionPlan({ ...input, note: { aliases: [], path: 'Projects/Example.md' } })).toThrow(child);
  });

  it('blocks reservations in a shortened branch for both in-place binding and pre-rename assignment', () => {
    const input = fixture();
    const root = path.resolve('/Backups', 'x'.repeat(100));
    input.snapshot.externalRoot = root;
    input.folderPath = path.join(root, 'Beta');
    input.snapshot.folders = [input.folderPath];
    const name = 'a'.repeat(233 - root.length);
    const note = { aliases: [], path: `${name}/Research.md` };
    addNote(input, note.path);
    addNote(input, `${name}.md`, '223e4567-e89b-42d3-a456-426614174000');
    input.snapshot.folders.push(deriveExternalFolderPath(note.path, root));
    for (const move of [true, false]) {
      expect(() => buildGroupAdoptionPlan({ ...input, move, note })).toThrow(`${name}.md`);
    }
  });

  it.each(['inside', 'beside'] as const)('honors the %s layout only on creation and explicit note moves', (layout) => {
    const input = fixture();
    const target = layout === 'inside' ? 'Projects/Example/Example.md' : 'Projects/Example.md';
    const create = buildGroupAdoptionPlan({ ...input, layout });
    expect(create.notePath).toBe(target);
    expect(confirmedNoteLayout(create)).toBe(layout);
    const note = { aliases: ['Existing'], path: 'Old/Old.md' };
    addNote(input, note.path);
    addNote(input, 'Old/Research.md');
    const move = buildGroupAdoptionPlan({ ...input, layout, move: true, note });
    expect(move).toMatchObject({ aliases: ['Existing', 'Old'], notePath: target, sourcePath: note.path });
    expect(move.warnings.join(' ')).toContain('Old/Research.md');
    const bind = buildGroupAdoptionPlan({ ...input, layout, note });
    expect(bind.notePath).toBe(note.path);
    expect(bind.warnings.join(' ')).not.toContain('Old/Research.md');
  });

  it('allows an inside layout when the beside path would collapse to the parent folder', () => {
    const input = fixture();
    input.folderPath = path.join(input.folderPath, 'Example');
    input.snapshot.folders.push(input.folderPath);
    expect(() => buildGroupAdoptionPlan(input)).toThrow('does not map back');
    expect(buildGroupAdoptionPlan({ ...input, layout: 'inside' }).notePath).toBe('Projects/Example/Example/Example.md');
  });

  it('requires distinct paths even when neither owner has a UUID', () => {
    const input = fixture();
    const paths = ['Projects/Example.md', 'Projects/Example/Example.md'];
    for (const note of paths) {
      addNote(input, note);
    }
    for (const source of paths) {
      function bind(): void {
        buildGroupAdoptionPlan({ ...input, note: { aliases: [], path: source } });
      }
      expect(bind).toThrow('Projects/Example.md');
      expect(bind).toThrow('Projects/Example/Example.md');
    }
  });

  it('rejects excluded sources and destinations for binding, creation, and note moves', () => {
    const input = fixture();
    addNote(input, 'Draft.tpl.md');
    input.snapshot.templateExclusions = { paths: [], patterns: ['*.tpl.md'] };
    for (const move of [false, true]) {
      expect(() => buildGroupAdoptionPlan({ ...input, move, note: { aliases: [], path: 'Draft.tpl.md' } })).toThrow('excluded');
    }
    input.snapshot.templateExclusions.patterns = ['/Projects/'];
    expect(() => buildGroupAdoptionPlan(input)).toThrow('excluded');
    addNote(input, 'Other.md');
    expect(() => buildGroupAdoptionPlan({ ...input, move: true, note: { aliases: [], path: 'Other.md' } })).toThrow('excluded');
    expect(buildGroupAdoptionPlan({ ...input, note: { aliases: [], path: 'Other.md' } }).templateExcludePatterns).toEqual(['/Projects/']);
  });

  it('creates minimal matching paths and recognizes folder notes', () => {
    const input = fixture();
    expect(buildGroupAdoptionPlan(input).notePath).toBe('Projects/Example.md');
    addNote(input, 'Projects/Example/Example.md');
    expect(buildGroupAdoptionPlan({ ...input, note: { aliases: undefined, path: 'Projects/Example/Example.md' } }).warnings).toEqual([]);
    expect(() => buildGroupAdoptionPlan(input)).toThrow('same target');
  });
  it('supports alias suggestions and arbitrary vault search without duplicate suggestions', () => {
    const note = { aliases: ['Example', 'Alternate'], path: 'Elsewhere/Old.md' };
    const input = fixture();
    expect(noteMatchReason(note, input.folderPath, input.snapshot.externalRoot)).toBe('Alias: Example');
    expect(noteMatchReason(note, input.folderPath, input.snapshot.externalRoot, 'alternate')).toBe('Alias: Example');
    expect(noteMatchReason(note, input.folderPath, input.snapshot.externalRoot, 'absent')).toBeNull();
  });
  it('preserves aliases and rejects unsafe alias coercion', () => {
    expect(aliasesWithPreviousName('Old', 'old')).toEqual(['Old']);
    expect(aliasesWithPreviousName(['Other'], 'Old')).toEqual(['Other', 'Old']);
    expect(() => aliasesWithPreviousName({ name: 'Other' }, 'Old')).toThrow('malformed');
  });
  it('binds without moving and explains occupied reconcile destinations', () => {
    const input = fixture();
    addNote(input, 'Elsewhere/Old.md');
    input.snapshot.folders.push(path.join(input.snapshot.externalRoot, 'Elsewhere', 'Old'));
    const plan = buildGroupAdoptionPlan({ ...input, note: { aliases: [], path: 'Elsewhere/Old.md' } });
    expect(plan.notePath).toBe('Elsewhere/Old.md');
    expect(plan.warnings.join(' ')).toContain('already exists');
    expect(buildGroupAdoptionPlan({ ...input, move: true, note: { aliases: [], path: 'Elsewhere/Old.md' } }).aliases).toEqual(['Old']);
  });
  it('reuses unique UUIDs but blocks missing evidence and duplicate notes', () => {
    const input = fixture();
    addNote(input, 'Projects/Example.md', UUID);
    const args = { ...input, note: { aliases: [], path: 'Projects/Example.md' } };
    expect(buildGroupAdoptionPlan(args).uuid).toBe(UUID);
    input.snapshot.issues.push({ location: path.join(input.snapshot.externalRoot, 'unrelated'), reason: 'EACCES', unchecked: true });
    expect(() => buildGroupAdoptionPlan(args)).toThrow('Unchecked');
    input.snapshot.issues = [];
    addNote(input, 'Duplicate.md', UUID);
    expect(() => buildGroupAdoptionPlan(args)).toThrow('another note');
  });
  it('blocks markers in sibling branches hidden from the leaf report', () => {
    const input = fixture();
    input.snapshot.markers.push({
      folderPath: path.join(input.folderPath, 'hidden'),
      format: 'unknown',
      markerPath: path.join(input.folderPath, 'hidden', 'broken.EXNF'),
      status: 'invalid-marker',
      uuid: ''
    });
    expect(() => buildGroupAdoptionPlan(input)).toThrow('Conflicting marker');
  });
  it('allows unassigned descendants but rejects identified and unchecked descendants', () => {
    const input = fixture();
    addNote(input, 'Projects/Example/Child.md');
    expect(buildGroupAdoptionPlan(input).descendants).toEqual(['Projects/Example/Child.md']);
    input.snapshot.issues.push({ location: path.join(input.folderPath, 'link'), reason: 'link', unchecked: true });
    expect(() => buildGroupAdoptionPlan(input)).toThrow('Unchecked');
    input.snapshot.issues = [];
    input.snapshot.notes[0]!.hasExnf = true;
    expect(() => buildGroupAdoptionPlan(input)).toThrow('reserves');
  });
  it('blocks ignored targets and root adoption', () => {
    const input = fixture();
    expect(() => buildGroupAdoptionPlan({ ...input, ignorePatterns: ['Projects/'] })).toThrow('Ignored');
    expect(() => buildGroupAdoptionPlan({ ...input, folderPath: input.snapshot.externalRoot })).toThrow('root');
  });
  it('groups terminal leaves at every depth with actual folder paths', () => {
    const scan = auditFixture();
    scan.folders = ['Receipts', 'Projects/Example/Documents', 'Projects/Example/Images', 'a/b/c/d/e/f'].map((p) => path.join(scan.externalRoot, p));
    const model = buildLeafReport(scan);
    expect(maximumGroupDepth(model)).toBe(6);
    const result = queryLeaves(model, { ...DEFAULT_LEAF_QUERY, depth: 3 });
    expect(result.groups.some((group) => group.key === 'Receipts' && group.folderPath === path.join(scan.externalRoot, 'Receipts'))).toBe(true);
    expect(result.groups.some((group) => group.key === 'Projects/Example/Documents')).toBe(true);
    expect(queryLeaves(model, { ...DEFAULT_LEAF_QUERY, depth: 99 }).groups.some((group) => group.key === 'a/b/c/d/e/f')).toBe(true);
  });
});
