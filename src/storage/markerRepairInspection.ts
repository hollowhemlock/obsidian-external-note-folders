import { lstat } from 'node:fs/promises';
import path from 'node:path';

import type { MarkerRepairContext } from '../core/markerRepair.ts';
import type { SetupTargetInspection } from '../core/setupPlan.ts';
import type { GitIgnoreRepository } from './gitStatusIgnore.ts';

import { buildExternalRootIgnoreMatcher } from '../core/externalRootIgnore.ts';
import { pathsOverlap } from '../core/groupAdoption.ts';
import {
  assertPathIsWithinRoot,
  normalizePathForIdentity as identity
} from '../core/pathPolicy.ts';
import {
  assertSelectedDirectory,
  inspectFolderMarkers,
  navigationDirectoryId,
  resolveExternalRootPath,
  sameDirectory
} from './boundExternalFolder.ts';
import { GitStatusIgnore } from './gitStatusIgnore.ts';
import { inspectSetupTarget } from './setupTarget.ts';

export type ObserveMarkers = (root: string, markers: readonly ObservedMarker[]) => void;

interface ObservedMarker {
  folderPath: string;
  uuid: string;
}

/** Recheck positive observations even if a filtered inspection omitted the folder. */
export async function findKnownMarkerConflicts(
  root: string,
  target: string,
  uuid: string,
  folders: readonly string[],
  signal?: AbortSignal,
  observedMarkers?: ObserveMarkers
): Promise<string[]> {
  const conflicts: string[] = [];
  const observed: ObservedMarker[] = [];
  try {
    for (const folder of [...new Set(folders)].sort()) {
      signal?.throwIfAborted();
      if (folder === target) {
        continue;
      }
      const overlaps = identity(folder) === identity(root) || pathsOverlap(folder, target);
      if (await knownMarkerMatches(root, folder, overlaps ? undefined : uuid, observed)) {
        // Normalized spelling cannot prove that two physical directories are aliases.
        if (identity(folder) === identity(target) && await sameDirectory(folder, target)) {
          continue;
        }
        conflicts.push(folder);
      }
    }
    signal?.throwIfAborted();
    return conflicts;
  } finally {
    if (!signal?.aborted && observed.length) {
      observedMarkers?.(root, observed);
    }
  }
}

export async function inspectMarkerRepair(
  context: MarkerRepairContext,
  signal?: AbortSignal,
  observedMarkers?: ObserveMarkers
): Promise<{ directoryId: string | undefined; inspection: SetupTargetInspection; knownMatches: string[] }> {
  const root = await resolveExternalRootPath(context.externalRootPath);
  if (root !== context.externalRootPath) {
    throw new Error('External root changed. Preview again.');
  }
  assertPathIsWithinRoot(root, context.targetPath);
  const matcher = buildExternalRootIgnoreMatcher(root, context.ignorePatterns);
  if (matcher.errors.length) {
    throw new Error('Invalid external exclusion settings.');
  }
  const git = new GitStatusIgnore(signal);
  const repositories = new Map<string, GitIgnoreRepository | null>();
  let observed: ObservedMarker[] = [];
  try {
    repositories.set(root, await git.initialize(root));
    const inspection = await inspectSetupTarget({
      externalRootPath: root,
      ignorePatterns: [],
      notePath: context.notePath,
      ...(signal ? { signal } : {}),
      directoryPolicy: async (directory) => {
        if (directory === root) {
          return null;
        }
        if (matcher.ignoresAbsoluteDirectoryPath(directory)) {
          return 'Excluded by external root ignore patterns.';
        }
        if (path.basename(directory) === '.git') {
          return 'Git metadata excluded from filtered scans.';
        }
        const parent = repositories.get(path.dirname(directory)) ?? null;
        const ignored = await parent?.ignores(directory);
        if (ignored) {
          return ignored;
        }
        // Never ask Git to enter a linked directory.
        const stat = await lstat(directory);
        if (!stat.isSymbolicLink()) {
          repositories.set(directory, await git.context(directory, parent));
        }
        return null;
      }
    });
    observed = inspection.observedMarkers ?? [];
    let directoryId: string | undefined;
    if (inspection.targetKind === 'directory') {
      await assertSelectedDirectory(root, context.targetPath, inspection.targetPath);
      directoryId = await navigationDirectoryId(inspection.targetPath);
    }
    const knownMatches = await findKnownMarkerConflicts(root, context.targetPath, context.uuid, context.knownFolders, signal, (_root, markers) => {
      observed = observed.concat(markers);
    });
    await git.finish();
    return { directoryId, inspection, knownMatches };
  } finally {
    git.dispose();
    if (!signal?.aborted && observed.length) {
      observedMarkers?.(root, observed);
    }
  }
}

function isMissing(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

async function knownMarkerMatches(root: string, folder: string, uuid: string | undefined, observed: ObservedMarker[]): Promise<boolean> {
  if (folder !== root) {
    assertPathIsWithinRoot(root, folder);
  }
  let current = root;
  try {
    for (const segment of path.relative(root, folder).split(path.sep)) {
      current = path.join(current, segment);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Known binding path is unsafe: ${current}`);
      }
    }
    const markers = await inspectFolderMarkers(folder, { rejectNonFileMarkers: true });
    for (const id of markers.uuids) {
      observed.push({ folderPath: folder, uuid: id });
    }
    if (uuid === undefined) {
      // Any marker evidence on an overlapping path blocks a nested binding.
      return markers.hasMarkerEvidence;
    }
    if (markers.malformedMarker) {
      throw new Error(`Known marker cannot be checked: ${markers.malformedMarker.markerPath}`);
    }
    return markers.uuids.includes(uuid);
  } catch (error: unknown) {
    if (isMissing(error)) {
      try {
        await lstat(folder);
      } catch (missing: unknown) {
        if (isMissing(missing)) {
          return false;
        }
      }
    }
    throw error;
  }
}
