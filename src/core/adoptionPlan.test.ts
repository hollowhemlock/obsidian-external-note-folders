import path from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import type {
  ExternalScanResult,
  VaultScanResult
} from './verify.ts';

import {
  buildAdoptionPlan,
  getAdoptionRows,
  groupAdoptionBlockedRows,
  haveSameAdoptionRows
} from './adoptionPlan.ts';
import { buildExnfMarkerFileName } from './marker.ts';
import { deriveExternalFolderPath } from './pathPolicy.ts';

const EXTERNAL_ROOT = path.resolve('X:/External');
const EXISTING_UUID = '123e4567-e89b-42d3-a456-426614174000';

describe('adoption plan', () => {
  it.each(['Alpha/Alpha.md', 'Alpha/Child.md', 'Alpha.md'])('blocks only rows overlapping an invalid reservation at %s', (location) => {
    const candidate = location === 'Alpha.md' ? 'Alpha/Research.md' : 'Alpha.md';
    const directories = [candidate, 'Beta.md'].map((note) => deriveExternalFolderPath(note, EXTERNAL_ROOT));
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories }),
      mutationSequence: 0,
      notePaths: [candidate, location, 'Beta.md'],
      vaultScan: buildVaultScan({ invalidFrontmatter: [{ location, message: 'Invalid UUID' }] })
    });
    expect(getAdoptionRows(plan).map((row) => row.notePath)).toEqual(['Beta.md']);
    const blocked = plan.rows.find((row) => row.notePath === candidate);
    expect(blocked?.kind).toBe('blocked-note');
    expect(blocked?.kind === 'blocked-note' && blocked.message).toContain(location);
    expect(plan.summary.prunedExistingBindings).toBe(0);
  });

  it('blocks a parent of an identified child too deep to mirror without hiding independent candidates', () => {
    const child = `Alpha/${'123456789012/'.repeat(20)}Research.md`;
    const directories = ['Alpha', 'Beta'].map((name) => path.join(EXTERNAL_ROOT, name));
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories }),
      mutationSequence: 0,
      notePaths: ['Alpha.md', child, 'Beta.md'],
      vaultScan: buildVaultScan({ bindings: new Map([[EXISTING_UUID, child]]) })
    });
    expect(getAdoptionRows(plan).map((row) => row.notePath)).toEqual(['Beta.md']);
    expect(plan.rows).toContainEqual(expect.objectContaining({ notePath: 'Alpha.md', reason: 'descendant-identified-note' }));
  });

  it('keeps logical branch reservations and leaf selection when the physical ancestor was shortened', () => {
    const rootPath = path.resolve('/Backups', 'x'.repeat(100));
    const name = 'a'.repeat(233 - rootPath.length);
    const parent = `${name}.md`;
    const child = `${name}/Research.md`;
    const notePaths = [parent, child];
    const directories = notePaths.map((note) => deriveExternalFolderPath(note, rootPath));
    const input = { externalScan: buildExternalScan({ directories, rootPath }), mutationSequence: 0, notePaths };
    const fresh = buildAdoptionPlan({ ...input, vaultScan: buildVaultScan() });
    expect(getAdoptionRows(fresh).map((row) => row.notePath)).toEqual([child]);
    const owned = buildAdoptionPlan({ ...input, vaultScan: buildVaultScan({ bindings: new Map([[EXISTING_UUID, parent]]) }) });
    expect(owned.rows).toEqual([expect.objectContaining({ notePath: child, reason: 'ancestor-identified-note' })]);
  });

  it('adopts exact one-to-one derived path matches', () => {
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [
          path.join(EXTERNAL_ROOT, 'Projects'),
          path.join(EXTERNAL_ROOT, 'Projects', 'Alpha')
        ]
      }),
      mutationSequence: 4,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(plan.hasGlobalErrors).toBe(false);
    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects/Alpha',
        folderPath: path.join(EXTERNAL_ROOT, 'Projects', 'Alpha'),
        kind: 'adopt',
        notePath: 'Projects/Alpha.md'
      }
    ]);
    expect(plan.summaryText).toContain('1 adoptable match(es)');
  });

  it('uses folder-note collapse when matching existing directories', () => {
    const folderPath = path.join(EXTERNAL_ROOT, '0_unsorted', '2025-08-04_wood storage cart');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories: [folderPath] }),
      mutationSequence: 0,
      notePaths: ['0_unsorted/2025-08-04_wood storage cart/2025-08-04_wood storage cart.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: '0_unsorted/2025-08-04_wood storage cart',
        folderPath,
        kind: 'adopt',
        notePath: '0_unsorted/2025-08-04_wood storage cart/2025-08-04_wood storage cart.md'
      }
    ]);
  });

  it('selects the deepest exact candidate and suppresses its ancestor', () => {
    const parentFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const childFolderPath = path.join(parentFolderPath, 'Research');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [
          path.join(EXTERNAL_ROOT, 'Projects'),
          parentFolderPath,
          childFolderPath
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Alpha/Research.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects/Alpha/Research',
        folderPath: childFolderPath,
        kind: 'adopt',
        notePath: 'Projects/Alpha/Research.md'
      }
    ]);
    expect(plan.summary.suppressedAncestorCandidates).toBe(1);
    expect(plan.residualGroups).toEqual([]);
  });

  it('selects only the deepest candidate in a three-level chain', () => {
    const deepestFolderPath = path.join(EXTERNAL_ROOT, 'A', 'B', 'C');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [
          path.join(EXTERNAL_ROOT, 'A'),
          path.join(EXTERNAL_ROOT, 'A', 'B'),
          deepestFolderPath
        ]
      }),
      mutationSequence: 0,
      notePaths: ['A.md', 'A/B.md', 'A/B/C.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan).map((row) => row.folderPath)).toEqual([deepestFolderPath]);
    expect(plan.summary.suppressedAncestorCandidates).toBe(2);
  });

  it('selects multiple deepest sibling candidates', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Beta');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [
          path.join(EXTERNAL_ROOT, 'Projects'),
          alphaFolderPath,
          betaFolderPath
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects.md', 'Projects/Alpha.md', 'Projects/Beta.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan).map((row) => row.folderPath)).toEqual([
      alphaFolderPath,
      betaFolderPath
    ]);
    expect(plan.summary.suppressedAncestorCandidates).toBe(1);
  });

  it('suppresses an ancestor even when the deepest candidate is blocked', () => {
    const parentFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const childFolderPath = path.join(parentFolderPath, 'Research');
    const malformedMarkerPath = path.join(childFolderPath, buildExnfMarkerFileName(EXISTING_UUID));
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [parentFolderPath, childFolderPath],
        malformedMarkers: [{
          location: malformedMarkerPath,
          message: 'Invalid marker'
        }]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Alpha/Research.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([]);
    expect(plan.rows).toEqual([
      {
        externalFolder: 'Projects/Alpha/Research',
        kind: 'blocked-note',
        message: 'Derived external folder path contains a malformed marker.',
        notePath: 'Projects/Alpha/Research.md',
        reason: 'target-has-malformed-marker'
      }
    ]);
    expect(plan.summary.suppressedAncestorCandidates).toBe(1);
  });

  it('summarizes unrelated existing identities and markers without warning rows', () => {
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        bindings: new Map([[EXISTING_UUID, path.join(EXTERNAL_ROOT, 'Projects', 'Alpha')]]),
        directories: [path.join(EXTERNAL_ROOT, 'Projects', 'Beta')]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Beta.md'],
      vaultScan: buildVaultScan({
        bindings: new Map([[EXISTING_UUID, 'Projects/Alpha.md']])
      })
    });

    expect(plan.hasGlobalErrors).toBe(false);
    expect(plan.errors).toEqual([]);
    expect(plan.warnings).toEqual([]);
    expect(plan.summary.prunedExistingBindings).toBe(1);
    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects/Beta',
        folderPath: path.join(EXTERNAL_ROOT, 'Projects', 'Beta'),
        kind: 'adopt',
        notePath: 'Projects/Beta.md'
      }
    ]);
  });

  it('adopts an exact match when unrelated markers and skipped directories exist', () => {
    const healthFolderPath = path.join(EXTERNAL_ROOT, 'projects', 'health_mental');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        bindings: new Map([[EXISTING_UUID, path.join(EXTERNAL_ROOT, 'projects', 'old')]]),
        directories: [
          healthFolderPath,
          path.join(EXTERNAL_ROOT, 'projects', 'old'),
          path.join(EXTERNAL_ROOT, 'tmp')
        ],
        skippedDirectories: [
          {
            location: path.join(EXTERNAL_ROOT, 'tmp'),
            message: 'EPERM'
          }
        ]
      }),
      mutationSequence: 0,
      notePaths: ['projects/health_mental/health_mental.md'],
      vaultScan: buildVaultScan({
        bindings: new Map([[EXISTING_UUID, 'projects/old.md']])
      })
    });

    expect(plan.hasGlobalErrors).toBe(false);
    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'projects/health_mental',
        folderPath: healthFolderPath,
        kind: 'adopt',
        notePath: 'projects/health_mental/health_mental.md'
      }
    ]);
    expect(plan.warnings).toContain('Skipped 1 external directory (EPERM): tmp');
  });

  it('blocks only the note whose target folder has an existing marker', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Beta');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        bindings: new Map([[EXISTING_UUID, alphaFolderPath]]),
        directories: [alphaFolderPath, betaFolderPath]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Beta.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects/Beta',
        folderPath: betaFolderPath,
        kind: 'adopt',
        notePath: 'Projects/Beta.md'
      }
    ]);
    expect(plan.rows).toContainEqual({
      externalFolder: 'Projects/Alpha',
      kind: 'blocked-note',
      message: `Derived external folder path already has marker UUID(s): ${EXISTING_UUID}`,
      notePath: 'Projects/Alpha.md',
      reason: 'target-already-bound'
    });
  });

  it('blocks only the note whose target folder has a malformed marker', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Beta');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [alphaFolderPath, betaFolderPath],
        malformedMarkers: [
          {
            location: path.join(alphaFolderPath, buildExnfMarkerFileName(EXISTING_UUID)),
            message: 'Invalid marker'
          }
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Beta.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects/Beta',
        folderPath: betaFolderPath,
        kind: 'adopt',
        notePath: 'Projects/Beta.md'
      }
    ]);
    expect(plan.rows).toContainEqual({
      externalFolder: 'Projects/Alpha',
      kind: 'blocked-note',
      message: 'Derived external folder path contains a malformed marker.',
      notePath: 'Projects/Alpha.md',
      reason: 'target-has-malformed-marker'
    });
  });

  it('blocks only the note whose target is inside an ancestor marker', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Other', 'Beta');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        bindings: new Map([[EXISTING_UUID, path.join(EXTERNAL_ROOT, 'Projects')]]),
        directories: [alphaFolderPath, betaFolderPath]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Other/Beta.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Other/Beta',
        folderPath: betaFolderPath,
        kind: 'adopt',
        notePath: 'Other/Beta.md'
      }
    ]);
    expect(plan.rows).toContainEqual({
      externalFolder: 'Projects/Alpha',
      kind: 'blocked-note',
      message: `Ancestor bound folder overlaps the derived external folder path: ${EXISTING_UUID}`,
      notePath: 'Projects/Alpha.md',
      reason: 'ancestor-bound-folder'
    });
  });

  it('blocks candidates that overlap existing identified note targets', () => {
    const parentFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const childFolderPath = path.join(parentFolderPath, 'Research');
    const descendantCandidatePlan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories: [parentFolderPath, childFolderPath] }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Alpha/Research.md'],
      vaultScan: buildVaultScan({
        bindings: new Map([[EXISTING_UUID, 'Projects/Alpha.md']])
      })
    });
    const ancestorCandidatePlan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories: [parentFolderPath, childFolderPath] }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Alpha/Research.md'],
      vaultScan: buildVaultScan({
        bindings: new Map([[EXISTING_UUID, 'Projects/Alpha/Research.md']])
      })
    });

    expect(descendantCandidatePlan.rows).toContainEqual(expect.objectContaining({
      notePath: 'Projects/Alpha/Research.md',
      reason: 'ancestor-identified-note'
    }));
    expect(ancestorCandidatePlan.rows).toContainEqual(expect.objectContaining({
      notePath: 'Projects/Alpha.md',
      reason: 'descendant-identified-note'
    }));
    expect(getAdoptionRows(descendantCandidatePlan)).toEqual([]);
    expect(getAdoptionRows(ancestorCandidatePlan)).toEqual([]);
  });

  it('blocks only the note whose target contains a descendant marker', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Other', 'Beta');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        bindings: new Map([[EXISTING_UUID, path.join(EXTERNAL_ROOT, 'Projects', 'Alpha', 'Child')]]),
        directories: [alphaFolderPath, betaFolderPath]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Other/Beta.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Other/Beta',
        folderPath: betaFolderPath,
        kind: 'adopt',
        notePath: 'Other/Beta.md'
      }
    ]);
    expect(plan.rows).toContainEqual({
      externalFolder: 'Projects/Alpha',
      kind: 'blocked-note',
      message: `Descendant bound folder overlaps the derived external folder path: ${EXISTING_UUID}`,
      notePath: 'Projects/Alpha.md',
      reason: 'descendant-bound-folder'
    });
  });

  it('blocks overlapping malformed marker topology conflicts', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Other', 'Beta');
    const malformedMarkerPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha', 'Child', buildExnfMarkerFileName(EXISTING_UUID));
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [alphaFolderPath, betaFolderPath],
        malformedMarkers: [
          {
            location: malformedMarkerPath,
            message: 'Invalid marker'
          }
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Other/Beta.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Other/Beta',
        folderPath: betaFolderPath,
        kind: 'adopt',
        notePath: 'Other/Beta.md'
      }
    ]);
    expect(plan.rows).toContainEqual({
      externalFolder: 'Projects/Alpha',
      kind: 'blocked-note',
      message: `Descendant bound folder overlaps the derived external folder path: ${malformedMarkerPath}: Invalid marker`,
      notePath: 'Projects/Alpha.md',
      reason: 'descendant-bound-folder'
    });
  });

  it('blocks notes whose derived target is ignored', () => {
    const folderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [],
        ignoredDirectories: [
          {
            folderPath,
            relativePath: 'Projects/Alpha'
          }
        ],
        ignorePatterns: ['Projects/Alpha/']
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([]);
    expect(plan.rows).toEqual([
      {
        externalFolder: 'Projects/Alpha',
        kind: 'blocked-note',
        message: 'Derived external folder path is ignored by external root ignore patterns.',
        notePath: 'Projects/Alpha.md',
        reason: 'ignored-target'
      }
    ]);
    expect(plan.warnings).toEqual([]);
    expect(plan.notices).toEqual([
      'Ignored 1 external directory: Projects/Alpha. Ignored paths are unchecked and excluded from adoption topology.'
    ]);
    expect(plan.summary.ignoredDirectories).toBe(1);
  });

  it('blocks notes whose derived target is inside an ignored directory', () => {
    const folderPath = path.join(EXTERNAL_ROOT, 'Projects');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [],
        ignoredDirectories: [
          {
            folderPath,
            relativePath: 'Projects'
          }
        ],
        ignorePatterns: ['Projects/']
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([]);
    expect(plan.rows).toEqual([
      {
        externalFolder: 'Projects/Alpha',
        kind: 'blocked-note',
        message: 'Derived external folder path is ignored by external root ignore patterns.',
        notePath: 'Projects/Alpha.md',
        reason: 'ignored-target'
      }
    ]);
    expect(plan.warnings).toEqual([]);
    expect(plan.notices).toEqual([
      'Ignored 1 external directory: Projects. Ignored paths are unchecked and excluded from adoption topology.'
    ]);
  });

  it('blocks notes whose derived target is inside a skipped directory', () => {
    const skippedFolderPath = path.join(EXTERNAL_ROOT, 'Projects');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        skippedDirectories: [
          {
            location: skippedFolderPath,
            message: 'EPERM'
          }
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([]);
    expect(plan.rows).toEqual([
      {
        externalFolder: 'Projects/Alpha',
        kind: 'blocked-note',
        message: 'Derived external folder path is inside a skipped external directory.',
        notePath: 'Projects/Alpha.md',
        reason: 'target-skipped'
      }
    ]);
    expect(plan.warnings).toEqual([
      'Skipped 1 external directory (EPERM): Projects'
    ]);
  });

  it('blocks an exact candidate that contains a skipped descendant without blocking an unrelated candidate', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Beta');
    const skippedFolderPath = path.join(alphaFolderPath, '.tmp');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [alphaFolderPath, skippedFolderPath, betaFolderPath],
        skippedDirectories: [
          {
            code: 'EPERM',
            location: skippedFolderPath,
            message: `EPERM: operation not permitted, scandir '${skippedFolderPath}'`
          }
        ]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Beta.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects/Beta',
        folderPath: betaFolderPath,
        kind: 'adopt',
        notePath: 'Projects/Beta.md'
      }
    ]);
    expect(plan.rows).toContainEqual({
      externalFolder: 'Projects/Alpha',
      kind: 'blocked-note',
      message: 'Derived external folder contains a skipped external directory, so descendant marker evidence is incomplete.',
      notePath: 'Projects/Alpha.md',
      reason: 'target-contains-skipped-directory'
    });
  });

  it('allows an exact candidate that contains an explicitly ignored descendant', () => {
    const folderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const ignoredFolderPath = path.join(folderPath, '.tmp');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [folderPath],
        ignoredDirectories: [
          {
            folderPath: ignoredFolderPath,
            relativePath: 'Projects/Alpha/.tmp'
          }
        ],
        ignorePatterns: ['**/.tmp/']
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toHaveLength(1);
    expect(plan.warnings).toEqual([]);
    expect(plan.notices).toEqual([
      'Ignored 1 external directory: Projects/Alpha/.tmp. Ignored paths are unchecked and excluded from adoption topology.'
    ]);
  });

  it('does not let a note target inside an ignored subtree suppress an adoptable ancestor', () => {
    const projectsFolderPath = path.join(EXTERNAL_ROOT, 'Projects');
    const ignoredFolderPath = path.join(projectsFolderPath, 'Private');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [projectsFolderPath],
        ignoredDirectories: [
          {
            folderPath: ignoredFolderPath,
            relativePath: 'Projects/Private'
          }
        ],
        ignorePatterns: ['Projects/Private/']
      }),
      mutationSequence: 0,
      notePaths: ['Projects.md', 'Projects/Private.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects',
        folderPath: projectsFolderPath,
        kind: 'adopt',
        notePath: 'Projects.md'
      }
    ]);
    expect(plan.rows).toContainEqual({
      externalFolder: 'Projects/Private',
      kind: 'blocked-note',
      message: 'Derived external folder path is ignored by external root ignore patterns.',
      notePath: 'Projects/Private.md',
      reason: 'ignored-target'
    });
    expect(plan.summary.suppressedAncestorCandidates).toBe(0);
  });

  it('groups skipped directory warnings by code with relative capped samples', () => {
    const skippedDirectories = Array.from({ length: 7 }, (_, index) => {
      const location = path.join(EXTERNAL_ROOT, 'Projects', `Skipped-${String(6 - index)}`);
      return {
        code: 'EPERM',
        location,
        message: `EPERM: operation not permitted, scandir '${location}'`
      };
    });
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({ skippedDirectories }),
      mutationSequence: 0,
      notePaths: [],
      vaultScan: buildVaultScan()
    });

    expect(plan.warnings).toEqual([
      'Skipped 7 external directories (EPERM): Projects/Skipped-0, Projects/Skipped-1, Projects/Skipped-2, Projects/Skipped-3, Projects/Skipped-4; 2 more omitted'
    ]);
    expect(plan.warnings[0]).not.toContain(EXTERNAL_ROOT);
  });

  it('groups blocked candidates for reports without removing execution rows', () => {
    const ignoredFolderPath = path.join(EXTERNAL_ROOT, 'Projects');
    const notePaths = Array.from({ length: 7 }, (_, index) => `Projects/Blocked-${String(index)}.md`);
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        ignoredDirectories: [
          {
            folderPath: ignoredFolderPath,
            relativePath: 'Projects'
          }
        ],
        ignorePatterns: ['Projects/']
      }),
      mutationSequence: 0,
      notePaths,
      vaultScan: buildVaultScan()
    });
    const blockedRows = plan.rows.filter((row) => row.kind === 'blocked-note');
    const groups = groupAdoptionBlockedRows(blockedRows);

    expect(blockedRows).toHaveLength(7);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.rowCount).toBe(7);
    expect(groups[0]?.sampleRows).toHaveLength(5);
    expect(plan.markdownReport).toContain('## Blocked Candidates');
    expect(plan.markdownReport).toContain('2 more omitted');
    expect(plan.markdownReport).not.toContain('Projects/Blocked-6.md');
    expect(plan.markdownReport).not.toContain('| Kind |');
    expect(plan.markdownReport).not.toContain('## Topology Summary');
  });

  it('excludes all notes that already have duplicate vault identities', () => {
    const alphaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const betaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Beta');
    const gammaFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Gamma');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [alphaFolderPath, betaFolderPath, gammaFolderPath]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Beta.md', 'Projects/Gamma.md'],
      vaultScan: buildVaultScan({
        bindings: new Map([[EXISTING_UUID, 'Projects/Alpha.md']]),
        duplicatePaths: new Map([[EXISTING_UUID, ['Projects/Alpha.md', 'Projects/Beta.md']]])
      })
    });

    expect(getAdoptionRows(plan)).toEqual([
      {
        externalFolder: 'Projects/Gamma',
        folderPath: gammaFolderPath,
        kind: 'adopt',
        notePath: 'Projects/Gamma.md'
      }
    ]);
    expect(plan.warnings).toContain(`Vault UUID ${EXISTING_UUID} is duplicated at: Projects/Alpha.md, Projects/Beta.md`);
  });

  it('reports duplicate note targets without adopting either note', () => {
    const folderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories: [folderPath] }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Alpha/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([]);
    expect(plan.rows.filter((row) => row.kind === 'blocked-note')).toEqual([
      {
        externalFolder: 'Projects/Alpha',
        kind: 'blocked-note',
        message: 'Multiple notes derive the same external folder: Projects/Alpha.md, Projects/Alpha/Alpha.md',
        notePath: 'Projects/Alpha.md',
        reason: 'duplicate-note-target'
      },
      {
        externalFolder: 'Projects/Alpha',
        kind: 'blocked-note',
        message: 'Multiple notes derive the same external folder: Projects/Alpha.md, Projects/Alpha/Alpha.md',
        notePath: 'Projects/Alpha/Alpha.md',
        reason: 'duplicate-note-target'
      }
    ]);
  });

  it('does not report unbound notes when their derived folders are absent', () => {
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan(),
      mutationSequence: 0,
      notePaths: [
        'Projects/Alpha.md',
        'Projects/Beta/Beta.md'
      ],
      vaultScan: buildVaultScan()
    });

    expect(plan.rows).toEqual([]);
    expect(plan.summaryText).not.toContain('unmatched note');
  });

  it('does not report duplicate note targets when no matching external branch exists', () => {
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan(),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Alpha/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(plan.rows).toEqual([]);
  });

  it('blocks duplicate external directories that collide after Unicode path normalization', () => {
    const composedFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Café');
    const decomposedFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Cafe\u0301');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [composedFolderPath, decomposedFolderPath]
      }),
      mutationSequence: 0,
      notePaths: ['Projects/Café.md'],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toEqual([]);
    expect(plan.rows).toEqual([
      {
        externalFolder: 'Projects/Café',
        kind: 'blocked-note',
        message: 'Multiple external directories have the same normalized identity.',
        notePath: 'Projects/Café.md',
        reason: 'duplicate-target-directory'
      }
    ]);
  });

  it('keeps blocked candidate directories in the residual summary', () => {
    const folderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories: [folderPath] }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md', 'Projects/Alpha/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(plan.residualGroups).toEqual([
      {
        directoryCount: 1,
        groupPath: 'Projects',
        samplePaths: ['Projects/Alpha']
      }
    ]);
  });

  it('groups residual directories after pruning adoptable folders and structural ancestors', () => {
    const parentFolderPath = path.join(EXTERNAL_ROOT, 'tests');
    const adoptionRootPath = path.join(parentFolderPath, 'exnf-adoption');
    const folderNotePath = path.join(adoptionRootPath, 'adopt-exnf-from-folder-note');
    const plainNotePath = path.join(adoptionRootPath, 'adopt-exnf-from-plain-note');
    const unrelatedLeafPath = path.join(parentFolderPath, 'unrelated-folder');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [
          parentFolderPath,
          adoptionRootPath,
          folderNotePath,
          plainNotePath,
          unrelatedLeafPath
        ]
      }),
      mutationSequence: 0,
      notePaths: [
        'tests/exnf-adoption/adopt-exnf-from-folder-note/adopt-exnf-from-folder-note.md',
        'tests/exnf-adoption/adopt-exnf-from-plain-note.md'
      ],
      vaultScan: buildVaultScan()
    });

    expect(getAdoptionRows(plan)).toHaveLength(2);
    expect(plan.residualGroups).toEqual([
      {
        directoryCount: 1,
        groupPath: 'tests',
        samplePaths: ['tests/unrelated-folder']
      }
    ]);
  });

  it('groups residual directories after pruning descendants of marked folders', () => {
    const markedFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const childFolderPath = path.join(markedFolderPath, 'Research');
    const unrelatedFolderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Beta');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        bindings: new Map([[EXISTING_UUID, markedFolderPath]]),
        directories: [
          path.join(EXTERNAL_ROOT, 'Projects'),
          markedFolderPath,
          childFolderPath,
          path.join(childFolderPath, 'Images'),
          unrelatedFolderPath
        ]
      }),
      mutationSequence: 0,
      notePaths: [],
      vaultScan: buildVaultScan()
    });

    expect(plan.residualGroups).toEqual([
      {
        directoryCount: 1,
        groupPath: 'Projects',
        samplePaths: ['Projects/Beta']
      }
    ]);
  });

  it('caps deterministic residual samples without materializing plan rows', () => {
    const residualFolderPaths = Array.from({ length: 1_000 }, (_, index) => path.join(EXTERNAL_ROOT, 'Archive', `Folder-${String(index).padStart(4, '0')}`));
    const absentNotePaths = Array.from({ length: 1_000 }, (_, index) => `Notes/Absent-${String(index).padStart(4, '0')}.md`);
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [path.join(EXTERNAL_ROOT, 'Archive'), ...residualFolderPaths.reverse()]
      }),
      mutationSequence: 0,
      notePaths: absentNotePaths,
      vaultScan: buildVaultScan()
    });

    expect(plan.rows).toEqual([]);
    expect(plan.residualGroups).toEqual([
      {
        directoryCount: 1_001,
        groupPath: 'Archive',
        samplePaths: [
          'Archive',
          'Archive/Folder-0000',
          'Archive/Folder-0001',
          'Archive/Folder-0002',
          'Archive/Folder-0003'
        ]
      }
    ]);
    expect(plan.markdownReport).not.toContain('Folder-0999');
  });

  it('documents leaf-first confirmation and prospective marker paths', () => {
    const folderPath = path.join(EXTERNAL_ROOT, 'Projects', 'Alpha');
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan({ directories: [folderPath] }),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(plan.markdownReport).toContain('Leaf-first policy');
    expect(plan.markdownReport).toContain('Confirmation applies to the entire plan');
    expect(plan.markdownReport).toContain('Projects/Alpha/<new-uuid>.exnf');
    expect(plan.markdownReport).toContain('Residual directories are informational only and will not be modified.');
  });

  it('reports notes that cannot derive an external path as blocked rows', () => {
    const plan = buildAdoptionPlan({
      externalScan: buildExternalScan(),
      mutationSequence: 0,
      notePaths: ['Projects/Alpha.txt'],
      vaultScan: buildVaultScan()
    });

    expect(plan.rows).toEqual([
      {
        externalFolder: null,
        kind: 'blocked-note',
        message: 'Expected a markdown note path, received \'Projects/Alpha.txt\'.',
        notePath: 'Projects/Alpha.txt',
        reason: 'derived-path-error'
      }
    ]);
  });

  it('compares adoption row identity independent of row order', () => {
    const left = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [
          path.join(EXTERNAL_ROOT, 'Projects', 'Alpha'),
          path.join(EXTERNAL_ROOT, 'Projects', 'Beta')
        ]
      }),
      mutationSequence: 1,
      notePaths: ['Projects/Alpha.md', 'Projects/Beta.md'],
      vaultScan: buildVaultScan()
    });
    const right = buildAdoptionPlan({
      externalScan: buildExternalScan({
        directories: [
          path.join(EXTERNAL_ROOT, 'Projects', 'Beta'),
          path.join(EXTERNAL_ROOT, 'Projects', 'Alpha')
        ]
      }),
      mutationSequence: 2,
      notePaths: ['Projects/Beta.md', 'Projects/Alpha.md'],
      vaultScan: buildVaultScan()
    });

    expect(haveSameAdoptionRows(left, right)).toBe(true);
  });
});

function buildExternalScan(input: Partial<ExternalScanResult> = {}): ExternalScanResult {
  return {
    accessErrors: [],
    bindings: new Map(),
    directories: [],
    duplicatePaths: new Map(),
    ignoredDirectories: [],
    ignoreErrors: [],
    ignorePatterns: [],
    malformedMarkers: [],
    rootPath: EXTERNAL_ROOT,
    skippedDirectories: [],
    ...input
  };
}

function buildVaultScan(input: Partial<VaultScanResult> = {}): VaultScanResult {
  return {
    bindings: new Map(),
    duplicatePaths: new Map(),
    invalidFrontmatter: [],
    ...input
  };
}
