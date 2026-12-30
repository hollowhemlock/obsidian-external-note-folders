import type { VaultScanResult } from './verify.ts';

import { normalizeDisplayPath } from './displayPath.ts';
import {
  deriveExternalFolderPath,
  deriveExternalFolderRelativeSegments,
  normalizePathForIdentity
} from './pathPolicy.ts';

export interface IdentifiedNoteConflict {
  message: string;
  reason: 'ancestor-identified-note' | 'descendant-identified-note' | 'target-already-identified';
}

export interface IdentifiedNoteTarget {
  identified: boolean;
  identity: null | string;
  logicalIdentity: string;
  message: string;
}

export function buildExistingIdentifiedNoteTargets(
  vaultScan: VaultScanResult,
  externalRootPath: string,
  excludedNotePath?: string
): IdentifiedNoteTarget[] {
  const uuidByNotePath = new Map<string, null | string>();
  for (const issue of vaultScan.invalidFrontmatter) {
    uuidByNotePath.set(issue.location, null);
  }
  for (const [uuid, notePath] of vaultScan.bindings) {
    uuidByNotePath.set(notePath, uuid);
  }
  for (const [uuid, notePaths] of vaultScan.duplicatePaths) {
    for (const notePath of notePaths) {
      uuidByNotePath.set(notePath, uuid);
    }
  }

  const targets: IdentifiedNoteTarget[] = [];
  for (const [notePath, uuid] of [...uuidByNotePath.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (notePath === excludedNotePath || !notePath.endsWith('.md')) {
      continue;
    }
    targets.push({
      identified: uuid !== null,
      identity: tryExternalIdentity(notePath, externalRootPath),
      logicalIdentity: logicalNoteIdentity(notePath),
      message: `note ${notePath} (${uuid ?? 'invalid or unchecked identity'})`
    });
  }
  return targets;
}

export function findIdentifiedNoteConflict(
  identifiedNoteTargets: readonly IdentifiedNoteTarget[],
  targetIdentity: string,
  notePath?: string
): IdentifiedNoteConflict | null {
  const logical = notePath ? logicalNoteIdentity(notePath) : undefined;
  const exact = identifiedNoteTargets.find((target) => target.identity === targetIdentity || target.logicalIdentity === logical);
  if (exact) {
    return { message: `Derived external folder path is already reserved by ${exact.message}.`, reason: 'target-already-identified' };
  }
  const ancestor = identifiedNoteTargets.find((target) =>
    (target.identity !== null && isDescendantIdentity(targetIdentity, target.identity))
    || (logical !== undefined && isDescendantIdentity(logical, target.logicalIdentity))
  );
  if (ancestor) {
    return { message: `Identified ancestor note reserves a folder containing this target: ${ancestor.message}`, reason: 'ancestor-identified-note' };
  }
  const descendant = identifiedNoteTargets.find((target) =>
    (target.identity !== null && isDescendantIdentity(target.identity, targetIdentity))
    || (logical !== undefined && isDescendantIdentity(target.logicalIdentity, logical))
  );
  return descendant
    ? { message: `Identified descendant note reserves a folder inside this target: ${descendant.message}`, reason: 'descendant-identified-note' }
    : null;
}

/** Shortening a deep path can change a parent component, but cannot detach the note from its vault owner. */
export function logicalNoteIdentity(notePath: string): string {
  return normalizePathForIdentity(deriveExternalFolderRelativeSegments(notePath).join('/'));
}

/** Assign must check the relevant notes even when their metadata has not loaded yet. */
export function overlappingNotePaths(notePath: string, paths: readonly string[], root: string): string[] {
  const target = identifiedTargetIdentity(notePath, root);
  const logical = logicalNoteIdentity(notePath);
  return paths.filter((candidate) => {
    if (candidate === notePath || !candidate.endsWith('.md')) {
      return false;
    }
    if (identitiesOverlap(logical, logicalNoteIdentity(candidate))) {
      return true;
    }
    const other = tryExternalIdentity(candidate, root);
    return other !== null && identitiesOverlap(target, other);
  });
}

/** A synced note can reserve its vault branch even when this device cannot mirror it. */
export function tryExternalIdentity(notePath: string, root: string): null | string {
  try {
    return identifiedTargetIdentity(notePath, root);
  } catch {
    return null;
  }
}

/** Assign can run before a device has an external root. */
function identifiedTargetIdentity(notePath: string, externalRootPath: string): string {
  return externalRootPath ? normalizePathForIdentity(deriveExternalFolderPath(notePath, externalRootPath)) : logicalNoteIdentity(notePath);
}

function identitiesOverlap(left: string, right: string): boolean {
  return left === right || isDescendantIdentity(left, right) || isDescendantIdentity(right, left);
}

function isDescendantIdentity(childIdentity: string, parentIdentity: string): boolean {
  const parent = normalizeDisplayPath(parentIdentity);
  return normalizeDisplayPath(childIdentity).startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}
