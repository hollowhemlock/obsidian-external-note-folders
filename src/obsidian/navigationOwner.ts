import type { App } from 'obsidian';

import { navigationOwnerPaths } from '../core/navigationOwnerPaths.ts';
import { buildTemplateExclusionMatcher } from '../core/templateExclusions.ts';
import {
  readMarkerRepairNote,
  readMarkerRepairNotes
} from './markerRepairVault.ts';

export interface NavigationOwner {
  notePath: string;
  uuid: string;
}

/** Only needed when an otherwise unbound path contains another note's marker. */
export async function findMarkerOwners(app: App, uuid: string, templatePatterns: readonly string[] = []): Promise<string[]> {
  const notes = await readMarkerRepairNotes(app, templatePatterns);
  return notes.filter((note) => note.identity.kind === 'valid' && note.identity.uuid === uuid).map((note) => note.notePath);
}

export async function resolveNavigation(app: App, notePath: string, templatePatterns: readonly string[] = [], root = ''): Promise<NavigationOwner[]> {
  const templates = buildTemplateExclusionMatcher(templatePatterns);
  if (templates.ignoresRelativeFilePath(notePath)) {
    throw new Error(`Note is excluded from external-folder bindings by template exclusion patterns: ${notePath}`);
  }
  const paths = app.vault.getMarkdownFiles().map((file) => file.path);
  const { direct, enclosing } = navigationOwnerPaths(notePath, paths, root);
  for (const candidates of [direct, enclosing]) {
    const owners: NavigationOwner[] = [];
    for (const candidate of candidates) {
      if (candidate !== notePath && (templates.ignoresRelativeFilePath(candidate) || app.vault.getAbstractFileByPath(candidate)?.path !== candidate)) {
        continue;
      }
      const { identity } = await readMarkerRepairNote(app, candidate);
      if (identity.kind === 'invalid') {
        throw new Error(`Cannot open the external folder for ${candidate} because exnf frontmatter ${identity.reason}.`);
      }
      if (identity.kind === 'valid') {
        owners.push({ notePath: candidate, uuid: identity.uuid });
      }
    }
    if (owners.length) {
      return owners;
    }
  }
  return [];
}
