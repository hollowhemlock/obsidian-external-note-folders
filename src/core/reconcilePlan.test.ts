import path from 'node:path';
import {
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type {
  ExternalScanResult,
  VaultScanResult
} from './verify.ts';

import { buildDriftReport } from './driftReport.ts';
import {
  buildReconcilePlan,
  checkReconcileNotePaths
} from './reconcilePlan.ts';
import { buildVerifyReport } from './verify.ts';

const DIFFERENT_UUID = '123e4567-e89b-42d3-a456-426614174999';
const MOVE_UUID = '123e4567-e89b-42d3-a456-426614174000';
const OK_UUID = '123e4567-e89b-42d3-a456-426614174001';
const ORPHAN_UUID = '123e4567-e89b-42d3-a456-426614174002';
const UNAVAILABLE_UUID = '123e4567-e89b-42d3-a456-426614174003';

describe('reconcile planner', () => {
  it('skips only moves with competing note layouts, including conflicts first seen at confirmation', () => {
    const input = moveCandidates();
    const root = input.externalScan.rootPath;
    const competing = [...input.notePaths, 'Alpha/Alpha.md'];
    const plan = buildReconcilePlan({ ...input, notePaths: competing });
    expect(plan.hasGlobalErrors).toBe(false);
    expect(plan.rows).toMatchObject([
      { kind: 'conflict', notePath: 'Alpha.md', reason: 'competing-note-path' },
      { kind: 'move', notePath: 'Beta.md' }
    ]);
    expect(plan.markdownReport).toContain('Alpha/Alpha.md');
    expect(plan.summaryText).toContain('1 move(s), 1 conflict(s)');

    const earlier = buildReconcilePlan(input);
    expect(earlier.rows.map((row) => row.kind)).toEqual(['move', 'move']);
    expect(checkReconcileNotePaths(earlier.rows, competing, root, input.vaultScan)).toEqual(plan.rows);
    expect(checkReconcileNotePaths(plan.rows, input.notePaths, root, input.vaultScan)).toEqual(plan.rows);
  });

  it('keeps two bound layouts as local conflicts while Verify and drift retain their integrity error', () => {
    const input = moveCandidates();
    const folderNote = 'Alpha/Alpha.md';
    const otherSource = path.join(input.externalScan.rootPath, 'Other');
    input.notePaths.push(folderNote);
    input.vaultScan.bindings.set(DIFFERENT_UUID, folderNote);
    input.externalScan.bindings.set(DIFFERENT_UUID, otherSource);
    input.externalScan.directories.push(otherSource);

    const plan = buildReconcilePlan(input);
    expect(plan.hasGlobalErrors).toBe(false);
    expect(plan.rows).toMatchObject([
      { kind: 'conflict', notePath: 'Alpha.md', reason: 'competing-note-path' },
      { kind: 'conflict', notePath: folderNote, reason: 'competing-note-path' },
      { kind: 'move', notePath: 'Beta.md' }
    ]);
    const report = buildVerifyReport(input.vaultScan, input.externalScan);
    expect(report.errors).toEqual(['Derived external folder path Alpha is shared by multiple notes: Alpha.md, Alpha/Alpha.md']);
    expect(buildDriftReport(input.vaultScan, input.externalScan).errors).toEqual(report.errors);

    // A second listing missing one claimant cannot authorize either move.
    const current = input.notePaths.filter((note) => note !== folderNote);
    expect(buildReconcilePlan({ ...input, notePaths: current }).rows).toMatchObject([
      { kind: 'conflict', notePath: 'Alpha.md', reason: 'competing-note-path' },
      { kind: 'conflict', notePath: folderNote, reason: 'note-ownership-changed' },
      { kind: 'move', notePath: 'Beta.md' }
    ]);

    input.vaultScan.duplicatePaths.set(MOVE_UUID, ['Alpha.md', 'Duplicate.md']);
    expect(buildReconcilePlan(input)).toMatchObject({
      errors: [`Vault UUID ${MOVE_UUID} is duplicated at: Alpha.md, Duplicate.md`],
      hasGlobalErrors: true,
      rows: []
    });
  });

  it.each(['renamed', 'excluded', 'removed UUID', 'replaced UUID', 'duplicate UUID'])('skips a move if the confirmed owner changed (%s)', (change) => {
    const input = moveCandidates();
    const plan = buildReconcilePlan(input);
    const { bindings, duplicatePaths } = input.vaultScan;
    switch (change) {
      case 'duplicate UUID':
        duplicatePaths.set(MOVE_UUID, ['Alpha.md', 'Copy.md']);
        break;
      case 'excluded':
        input.notePaths.shift();
        break;
      case 'removed UUID':
        bindings.delete(MOVE_UUID);
        break;
      case 'renamed':
        input.notePaths[0] = 'Renamed.md';
        bindings.set(MOVE_UUID, 'Renamed.md');
        break;
      case 'replaced UUID':
        bindings.delete(MOVE_UUID);
        bindings.set(DIFFERENT_UUID, 'Alpha.md');
        break;
      default:
        throw new Error(change);
    }
    expect(checkReconcileNotePaths(plan.rows, input.notePaths, input.externalScan.rootPath, input.vaultScan)).toMatchObject([
      { kind: 'conflict', notePath: 'Alpha.md', reason: 'note-ownership-changed' },
      { kind: 'move', notePath: 'Beta.md' }
    ]);
  });

  it.each(['same folder', 'descendant'])('protects a blocked binding in the %s of another move', (position) => {
    const input = moveCandidates();
    const { bindings, directories, rootPath } = input.externalScan;
    const source = bindings.get(OK_UUID)!;
    const protectedFolder = position === 'same folder' ? source : path.join(source, 'Inside');
    const unrelated = path.join(rootPath, 'Other');
    bindings.set(MOVE_UUID, protectedFolder);
    bindings.set(UNAVAILABLE_UUID, unrelated);
    directories.push(protectedFolder, unrelated);
    input.vaultScan.bindings.set(UNAVAILABLE_UUID, 'Gamma.md');
    input.vaultScan.bindings.set(DIFFERENT_UUID, 'Alpha/Alpha.md');
    input.notePaths.push('Gamma.md', 'Alpha/Alpha.md');

    const plan = buildReconcilePlan(input);
    expect(plan.rows).toContainEqual(expect.objectContaining({ kind: 'conflict', notePath: 'Alpha.md', reason: 'competing-note-path' }));
    expect(plan.rows).toContainEqual(expect.objectContaining({ kind: 'conflict', notePath: 'Beta.md', reason: 'overlapping-source' }));
    expect(plan.rows.filter((row) => row.kind === 'move').map((row) => row.notePath)).toEqual(['Gamma.md']);
    expect(plan.markdownReport).toContain(MOVE_UUID);
  });

  it('blocks a newly claimed source and a destination with a missing reserved descendant on confirmation', () => {
    const input = moveCandidates();
    const { bindings, rootPath } = input.externalScan;
    bindings.set(DIFFERENT_UUID, bindings.get(OK_UUID)!);
    const plan = buildReconcilePlan(input);
    expect(plan.rows.filter((row) => row.kind === 'move')).toHaveLength(2);
    input.vaultScan.bindings.set(DIFFERENT_UUID, 'Gamma.md');
    input.vaultScan.bindings.set(UNAVAILABLE_UUID, 'Alpha/Research.md');
    input.notePaths.push('Gamma.md', 'Alpha/Research.md');
    expect(checkReconcileNotePaths(plan.rows, input.notePaths, rootPath, input.vaultScan)).toMatchObject([
      { kind: 'conflict', notePath: 'Alpha.md', reason: 'reserved-target' },
      { kind: 'conflict', notePath: 'Beta.md', reason: 'overlapping-source' },
      { kind: 'orphan', uuid: DIFFERENT_UUID }
    ]);
  });

  it('keeps the logical branch reserved even when a synced descendant has no local path', () => {
    const input = moveCandidates();
    const deep = `Alpha/${'123456789012/'.repeat(20)}Child.md`;
    input.vaultScan.bindings.set(UNAVAILABLE_UUID, deep);
    input.notePaths.push(deep);
    const plan = buildReconcilePlan(input);
    expect(plan.rows).toContainEqual(expect.objectContaining({ kind: 'conflict', notePath: deep, reason: 'target-outside-root' }));
    expect(plan.rows).toContainEqual(expect.objectContaining({ kind: 'conflict', notePath: 'Alpha.md', reason: 'reserved-target' }));
    expect(plan.rows).toContainEqual(expect.objectContaining({ kind: 'move', notePath: 'Beta.md' }));
  });

  it('checks unrelated notes once per confirmation even when multiple moves need checking', () => {
    const input = moveCandidates();
    const plan = buildReconcilePlan(input);
    const paths = [...input.notePaths, 'A/B.md', 'Unsupported.MD'];
    const read = vi.fn(() => 'Unrelated.md');
    Object.defineProperty(paths, paths.length, { get: read });
    const rows = checkReconcileNotePaths(plan.rows, paths, input.externalScan.rootPath, input.vaultScan);
    expect(rows).toEqual(plan.rows);
    expect(read).toHaveBeenCalledOnce();
  });

  it('plans moves, already-correct rows, unavailable rows, and orphans', () => {
    const externalRootPath = path.resolve('external-root');
    const plan = buildReconcilePlan({
      externalScan: buildExternalScan(externalRootPath, {
        bindings: new Map([
          [MOVE_UUID, path.join(externalRootPath, 'Projects', 'Old Alpha')],
          [OK_UUID, path.join(externalRootPath, 'Projects', 'Beta')],
          [ORPHAN_UUID, path.join(externalRootPath, 'Archive', 'Orphan')]
        ]),
        directories: [
          path.join(externalRootPath, 'Archive'),
          path.join(externalRootPath, 'Archive', 'Orphan'),
          path.join(externalRootPath, 'Projects'),
          path.join(externalRootPath, 'Projects', 'Beta'),
          path.join(externalRootPath, 'Projects', 'Old Alpha')
        ]
      }),
      mutationSequence: 7,
      notePaths: ['Projects/Alpha.md', 'Projects/Beta.md', 'Projects/Missing.md'],
      vaultScan: buildVaultScan(
        new Map([
          [MOVE_UUID, 'Projects/Alpha.md'],
          [OK_UUID, 'Projects/Beta.md'],
          [UNAVAILABLE_UUID, 'Projects/Missing.md']
        ])
      )
    });

    expect(plan.errors).toEqual([]);
    expect(plan.mutationSequence).toBe(7);
    expect(plan.rows).toContainEqual({
      currentExternalFolder: 'Projects/Old Alpha',
      kind: 'move',
      notePath: 'Projects/Alpha.md',
      sourcePath: path.join(externalRootPath, 'Projects', 'Old Alpha'),
      targetExternalFolder: 'Projects/Alpha',
      targetPath: path.join(externalRootPath, 'Projects', 'Alpha'),
      uuid: MOVE_UUID
    });
    expect(plan.rows).toContainEqual({
      currentExternalFolder: 'Projects/Beta',
      kind: 'already-correct',
      notePath: 'Projects/Beta.md',
      targetExternalFolder: 'Projects/Beta',
      uuid: OK_UUID
    });
    expect(plan.rows).toContainEqual({
      kind: 'unavailable',
      notePath: 'Projects/Missing.md',
      targetExternalFolder: 'Projects/Missing',
      uuid: UNAVAILABLE_UUID
    });
    expect(plan.rows).toContainEqual({
      currentExternalFolder: 'Archive/Orphan',
      kind: 'orphan',
      uuid: ORPHAN_UUID
    });
    expect(plan.warnings).toEqual([]);
  });

  it('aborts planning when scan integrity errors exist', () => {
    const externalRootPath = path.resolve('external-root');
    const plan = buildReconcilePlan({
      externalScan: buildExternalScan(externalRootPath, {
        accessErrors: [
          {
            location: externalRootPath,
            message: 'missing'
          }
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan(new Map([[MOVE_UUID, 'Projects/Alpha.md']]))
    });

    expect(plan.hasGlobalErrors).toBe(true);
    expect(plan.rows).toEqual([]);
    expect(plan.errors).toEqual([
      `External root access error at ${externalRootPath}: missing`
    ]);
  });

  it('includes skipped descendant directories as warnings without blocking planning', () => {
    const externalRootPath = path.resolve('external-root');
    const plan = buildReconcilePlan({
      externalScan: buildExternalScan(externalRootPath, {
        bindings: new Map([[MOVE_UUID, path.join(externalRootPath, 'Projects', 'Old Alpha')]]),
        directories: [
          path.join(externalRootPath, 'Projects'),
          path.join(externalRootPath, 'Projects', 'Old Alpha'),
          path.join(externalRootPath, 'Unreadable')
        ],
        skippedDirectories: [
          {
            location: path.join(externalRootPath, 'Unreadable'),
            message: 'permission denied'
          }
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan(new Map([[MOVE_UUID, 'Projects/Alpha.md']]))
    });

    expect(plan.hasGlobalErrors).toBe(false);
    expect(plan.warnings).toEqual([
      `Skipped external directory at ${path.join(externalRootPath, 'Unreadable')}: permission denied`
    ]);
    expect(plan.rows).toContainEqual(expect.objectContaining({
      kind: 'move',
      uuid: MOVE_UUID
    }));
    expect(plan.markdownReport).toContain('## Warnings');
  });

  it('reports ignored target folders as conflicts instead of unavailable', () => {
    const externalRootPath = path.resolve('external-root');
    const plan = buildReconcilePlan({
      externalScan: buildExternalScan(externalRootPath, {
        ignoredDirectories: [
          {
            folderPath: path.join(externalRootPath, 'Projects', 'Alpha'),
            relativePath: 'Projects/Alpha'
          }
        ],
        ignorePatterns: ['Projects/Alpha/']
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan(new Map([[MOVE_UUID, 'Projects/Alpha.md']]))
    });

    expect(plan.rows).toContainEqual({
      currentExternalFolder: null,
      kind: 'conflict',
      message: 'Target folder is ignored by external root ignore patterns.',
      notePath: 'Projects/Alpha.md',
      reason: 'target-ignored',
      targetExternalFolder: 'Projects/Alpha',
      uuid: MOVE_UUID
    });
  });

  it('reports occupied target conflicts without aborting unrelated moves', () => {
    const externalRootPath = path.resolve('external-root');
    const plan = buildReconcilePlan({
      externalScan: buildExternalScan(externalRootPath, {
        bindings: new Map([
          [DIFFERENT_UUID, path.join(externalRootPath, 'Projects', 'Alpha')],
          [MOVE_UUID, path.join(externalRootPath, 'Projects', 'Old Alpha')]
        ]),
        directories: [
          path.join(externalRootPath, 'Projects'),
          path.join(externalRootPath, 'Projects', 'Alpha'),
          path.join(externalRootPath, 'Projects', 'Old Alpha')
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan(new Map([[MOVE_UUID, 'Projects/Alpha.md']]))
    });

    expect(plan.errors).toEqual([]);
    expect(plan.rows).toContainEqual(expect.objectContaining({
      kind: 'conflict',
      reason: 'target-bound-to-different-uuid',
      uuid: MOVE_UUID
    }));
  });

  it('reports ancestor and descendant bound-folder conflicts', () => {
    const externalRootPath = path.resolve('external-root');
    const ancestorPlan = buildReconcilePlan({
      externalScan: buildExternalScan(externalRootPath, {
        bindings: new Map([
          [DIFFERENT_UUID, path.join(externalRootPath, 'Projects')],
          [MOVE_UUID, path.join(externalRootPath, 'Old Alpha')]
        ]),
        directories: [
          path.join(externalRootPath, 'Old Alpha'),
          path.join(externalRootPath, 'Projects')
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan(new Map([[MOVE_UUID, 'Projects/Alpha.md']]))
    });
    const descendantPlan = buildReconcilePlan({
      externalScan: buildExternalScan(externalRootPath, {
        bindings: new Map([
          [DIFFERENT_UUID, path.join(externalRootPath, 'Projects', 'Alpha', 'Child')],
          [MOVE_UUID, path.join(externalRootPath, 'Old Projects')]
        ]),
        directories: [
          path.join(externalRootPath, 'Old Projects'),
          path.join(externalRootPath, 'Projects'),
          path.join(externalRootPath, 'Projects', 'Alpha'),
          path.join(externalRootPath, 'Projects', 'Alpha', 'Child')
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan(new Map([[MOVE_UUID, 'Projects/Alpha.md']]))
    });

    expect(ancestorPlan.rows).toContainEqual(expect.objectContaining({
      kind: 'conflict',
      reason: 'ancestor-bound-folder'
    }));
    expect(descendantPlan.rows).toContainEqual(expect.objectContaining({
      kind: 'conflict',
      reason: 'descendant-bound-folder'
    }));
  });
});

function buildExternalScan(
  rootPath: string,
  overrides: Partial<ExternalScanResult> = {}
): ExternalScanResult {
  return {
    accessErrors: [],
    bindings: new Map(),
    directories: [],
    duplicatePaths: new Map(),
    ignoredDirectories: [],
    ignoreErrors: [],
    ignorePatterns: [],
    malformedMarkers: [],
    rootPath,
    skippedDirectories: [],
    ...overrides
  };
}

function buildVaultScan(bindings: Map<string, string>): VaultScanResult {
  return {
    bindings,
    duplicatePaths: new Map(),
    invalidFrontmatter: []
  };
}

function moveCandidates(): { externalScan: ExternalScanResult; mutationSequence: number; notePaths: string[]; vaultScan: VaultScanResult } {
  const root = path.resolve('external-root');
  const alpha = path.join(root, 'Archive', 'Alpha');
  const beta = path.join(root, 'Archive', 'Beta');
  return {
    externalScan: buildExternalScan(root, {
      bindings: new Map([[MOVE_UUID, alpha], [OK_UUID, beta]]),
      directories: [alpha, beta]
    }),
    mutationSequence: 0,
    notePaths: ['Alpha.md', 'Beta.md', 'Beta/Research.md'],
    vaultScan: buildVaultScan(new Map([[MOVE_UUID, 'Alpha.md'], [OK_UUID, 'Beta.md']]))
  };
}
