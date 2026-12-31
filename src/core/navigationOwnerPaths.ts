import {
  logicalNoteIdentity,
  tryExternalIdentity
} from './identifiedNoteTargets.ts';
import {
  deriveExternalFolderRelativeSegments,
  normalizePathForIdentity,
  sanitizePathComponent
} from './pathPolicy.ts';

/** Keep vault names intact even when the external path needs sanitizing or shortening. */
export function navigationOwnerPaths(notePath: string, notePaths: readonly string[] = [], root = ''): { direct: string[]; enclosing: string[] } {
  const depth = deriveExternalFolderRelativeSegments(notePath).length;
  const segments = notePath.slice(0, -'.md'.length).split('/').slice(0, depth);
  if (notePath.includes('\\') || segments.some((name) => !name || name === '.' || name === '..')) {
    throw new Error(`Expected a vault-relative markdown path: ${notePath}`);
  }
  const candidates = new Set([notePath]);
  for (const [index, name] of segments.entries()) {
    const folder = segments.slice(0, index + 1).join('/');
    candidates.add(`${folder}.md`);
    candidates.add(`${folder}/${name}.md`);
  }
  const direct: string[] = [];
  const enclosing: string[] = [];
  for (const candidate of candidates) {
    // With repeated names, a beside note may itself collapse to its parent.
    const group = deriveExternalFolderRelativeSegments(candidate).length === depth ? direct : enclosing;
    group.push(candidate);
  }
  if (notePaths.length) {
    includeAliases(direct, enclosing, notePaths, root);
  }
  return { direct, enclosing };
}

/** Compare in-memory paths only. Sanitization and shortening can make a differently named note an owner. */
function includeAliases(direct: string[], enclosing: string[], notePaths: readonly string[], root: string): void {
  const candidates = new Set([...direct, ...enclosing]);
  const groups = new Map<string, string[]>();
  const names = new Set<string>();
  const shortened = new Map<string, string[]>();
  const prefixLength = normalizePathForIdentity(root).length;
  for (const group of [direct, enclosing]) {
    for (const candidate of group) {
      groups.set(logicalNoteIdentity(candidate), group);
      names.add(noteName(candidate));
      const target = root ? tryExternalIdentity(candidate, root) : null;
      // Shortening always inserts a tilde. Otherwise a sanitized filename match is necessary.
      if (target?.slice(prefixLength).includes('~')) {
        shortened.set(target, group);
      }
    }
  }
  for (const candidate of notePaths) {
    if (candidates.has(candidate) || !candidate.endsWith('.md') || candidate.includes('\\')) {
      continue;
    }
    if (!shortened.size && !names.has(noteName(candidate))) {
      continue;
    }
    const group = groups.get(logicalNoteIdentity(candidate)) ?? (shortened.size ? shortened.get(tryExternalIdentity(candidate, root) ?? '') : undefined);
    group?.push(candidate);
  }
}

function noteName(candidate: string): string {
  const name = candidate.slice(candidate.lastIndexOf('/') + 1, -'.md'.length);
  return normalizePathForIdentity(sanitizePathComponent(name));
}
