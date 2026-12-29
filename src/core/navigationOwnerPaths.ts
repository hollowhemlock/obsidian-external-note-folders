import { deriveExternalFolderRelativeSegments } from './pathPolicy.ts';

/** Keep vault names intact even when the external path needs sanitizing or shortening. */
export function navigationOwnerPaths(notePath: string): { direct: string[]; enclosing: string[] } {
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
  return { direct, enclosing };
}
