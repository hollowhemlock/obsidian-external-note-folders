import {
  deriveExternalFolderPath,
  deriveExternalFolderRelativeSegments,
  normalizePathForIdentity
} from './pathPolicy.ts';

export interface NotePathConflict {
  expectedPath: string;
  message: string;
  notePaths: string[];
}

export class NotePathConflictError extends Error {
  public constructor(public readonly conflict: NotePathConflict) {
    super(conflict.message);
  }
}

/** A move writes the source frontmatter first, then relocates exactly that note. */
export function assertDistinctBindingPaths(notePath: string, sourcePath: null | string, eligiblePaths: readonly string[], root: string): void {
  const others = eligiblePaths.filter((candidate) => candidate !== sourcePath);
  const sourceConflict = sourcePath && sourcePath !== notePath ? findNotePathConflict(sourcePath, others, root) : null;
  const conflict = sourceConflict ?? findNotePathConflict(notePath, others, root);
  if (conflict) {
    throw new NotePathConflictError(conflict);
  }
  if (others.includes(notePath)) {
    throw new Error(`Destination exists: ${notePath}. Another note derives the same target.`);
  }
}

/** Assign can check a vault even before an external root has been configured. */
export function findNotePathConflict(
  notePath: string,
  eligibleNotePaths: readonly string[],
  externalRoot?: string
): NotePathConflict | null {
  function expected(note: string): string {
    return externalRoot ? deriveExternalFolderPath(note, externalRoot) : deriveExternalFolderRelativeSegments(note).join('/');
  }
  const expectedPath = expected(notePath);
  const target = normalizePathForIdentity(expectedPath);
  const notePaths = [notePath];
  for (const candidate of eligibleNotePaths) {
    if (candidate === notePath) {
      continue;
    }
    try {
      if (normalizePathForIdentity(expected(candidate)) === target) {
        notePaths.push(candidate);
      }
    } catch {
      // An unrelated note without a supported derived path cannot claim this folder.
    }
  }
  if (notePaths.length === 1) {
    return null;
  }
  return {
    expectedPath,
    message: `These notes have the same target ${expectedPath}: ${notePaths.join(', ')}. Rename or move one note before binding.`,
    notePaths
  };
}
