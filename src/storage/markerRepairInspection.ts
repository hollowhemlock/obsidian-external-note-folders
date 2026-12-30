import {
  lstat,
  readdir,
  readFile
} from 'node:fs/promises';
import path from 'node:path';

import type { MarkerRepairContext } from '../core/markerRepair.ts';
import type { SetupTargetInspection } from '../core/setupPlan.ts';
import type { GitIgnoreRepository } from './gitStatusIgnore.ts';

import { buildExternalRootIgnoreMatcher } from '../core/externalRootIgnore.ts';
import { pathsOverlap } from '../core/groupAdoption.ts';
import {
  classifyExnfMarkerFileName,
  parseLegacyExnfMarkerFile
} from '../core/marker.ts';
import {
  assertPathIsWithinRoot,
  normalizePathForIdentity as identity
} from '../core/pathPolicy.ts';
import {
  assertSelectedDirectory,
  navigationDirectoryId,
  resolveExternalRootPath,
  sameDirectory
} from './boundExternalFolder.ts';
import { GitStatusIgnore } from './gitStatusIgnore.ts';
import { inspectSetupTarget } from './setupTarget.ts';

/** Recheck positive observations even if a filtered inspection omitted the folder. */
export async function findKnownMarkerConflicts(
  root: string,
  target: string,
  uuid: string,
  folders: readonly string[],
  signal?: AbortSignal
): Promise<string[]> {
  const conflicts: string[] = [];
  for (const folder of [...new Set(folders)].sort()) {
    signal?.throwIfAborted();
    if (folder === target) {
      continue;
    }
    const overlaps = identity(folder) === identity(root) || pathsOverlap(folder, target);
    if (await knownMarkerMatches(root, folder, overlaps ? undefined : uuid)) {
      // Normalized spelling cannot prove that two physical directories are aliases.
      if (identity(folder) === identity(target) && await sameDirectory(folder, target)) {
        continue;
      }
      conflicts.push(folder);
    }
  }
  return conflicts;
}

export async function inspectMarkerRepair(
  context: MarkerRepairContext,
  signal?: AbortSignal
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
    let directoryId: string | undefined;
    if (inspection.targetKind === 'directory') {
      await assertSelectedDirectory(root, context.targetPath, inspection.targetPath);
      directoryId = await navigationDirectoryId(inspection.targetPath);
    }
    const knownMatches = await findKnownMarkerConflicts(root, context.targetPath, context.uuid, context.knownFolders, signal);
    await git.finish();
    return { directoryId, inspection, knownMatches };
  } finally {
    git.dispose();
  }
}

function isMissing(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

async function knownMarkerMatches(root: string, folder: string, uuid: string | undefined): Promise<boolean> {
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
    let matches = false;
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (uuid === undefined && entry.name.toLowerCase().endsWith('.exnf')) {
        // Any marker evidence on an overlapping path blocks a nested binding.
        return true;
      }
      let marker;
      try {
        marker = classifyExnfMarkerFileName(entry.name);
      } catch (error: unknown) {
        throw new Error(`Known marker cannot be checked: ${path.join(folder, entry.name)}`, { cause: error });
      }
      if (marker.kind === 'not-marker') {
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`Known marker cannot be checked: ${path.join(folder, entry.name)}`);
      }
      if (marker.kind === 'uuid-named') {
        matches ||= marker.uuid === uuid;
      } else {
        const content = await readFile(path.join(folder, entry.name), 'utf8');
        try {
          matches ||= parseLegacyExnfMarkerFile(entry.name, content).uuid === uuid;
        } catch (error: unknown) {
          throw new Error(`Known marker cannot be checked: ${path.join(folder, entry.name)}`, { cause: error });
        }
      }
    }
    return matches;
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
