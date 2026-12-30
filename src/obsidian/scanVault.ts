import type { App } from 'obsidian';

import type { VaultScanResult } from '../core/verify.ts';

import { getExnfFrontmatterValue } from '../core/frontmatter.ts';
import { overlappingNotePaths } from '../core/identifiedNoteTargets.ts';
import { registerUuidBinding } from '../core/scanResult.ts';
import { buildTemplateExclusionMatcher } from '../core/templateExclusions.ts';
import { readMarkerRepairNote } from './markerRepairVault.ts';

/** Check each proposed binding path, including notes added while reading the vault. */
export async function assertLiveBindingPaths(
  app: App,
  paths: () => string[],
  notePaths: readonly string[],
  root: string
): Promise<void> {
  function candidates(): string[] {
    const current = paths().filter((file) => !notePaths.includes(file));
    return [...new Set(notePaths.flatMap((source) => overlappingNotePaths(source, current, root)))].sort();
  }
  const before = candidates();
  for (const candidate of before) {
    const note = await readMarkerRepairNote(app, candidate);
    if (note.identity.kind !== 'missing') {
      throw new Error(`Review the overlapping binding in ${candidate}.`);
    }
  }
  if (JSON.stringify(before) !== JSON.stringify(candidates())) {
    throw new Error('Overlapping vault paths changed. Review the notes and try again.');
  }
}

/** Read the eligible paths selected by the command. Cache misses cannot establish absence for a write. */
export async function readVaultBindings(
  app: App,
  paths: readonly string[],
  signal?: AbortSignal,
  mode: 'adoption' | 'strict' = 'strict'
): Promise<VaultScanResult> {
  const bindings = new Map<string, string>();
  const duplicatePaths = new Map<string, string[]>();
  const invalidFrontmatter: VaultScanResult['invalidFrontmatter'] = [];
  const batchSize = 8;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    signal?.throwIfAborted();
    const notes = await Promise.all(
      paths.slice(offset, offset + batchSize).map(async (notePath) => {
        try {
          return await readMarkerRepairNote(app, notePath);
        } catch (error: unknown) {
          if (mode !== 'adoption' || (error instanceof Error && error.name === 'AbortError')) {
            throw error;
          }
          return { message: `Could not verify identity: ${String(error)}`, notePath };
        }
      })
    );
    for (const note of notes) {
      if ('message' in note) {
        invalidFrontmatter.push({ location: note.notePath, message: note.message });
        continue;
      }
      const { identity, notePath } = note;
      if (identity.kind === 'valid') {
        registerUuidBinding(bindings, duplicatePaths, identity.uuid, notePath);
      } else if (identity.kind === 'invalid') {
        invalidFrontmatter.push({ location: notePath, message: `${identity.reason}.` });
      }
    }
  }
  signal?.throwIfAborted();
  return { bindings, duplicatePaths, invalidFrontmatter };
}

export function scanVault(app: App, templateExcludePatterns: readonly string[] = []): VaultScanResult {
  const templates = buildTemplateExclusionMatcher(templateExcludePatterns);
  const bindings = new Map<string, string>();
  const duplicatePaths = new Map<string, string[]>();
  const invalidFrontmatter: VaultScanResult['invalidFrontmatter'] = [];

  for (const file of app.vault.getMarkdownFiles()) {
    if (templates.ignoresRelativeFilePath(file.path)) {
      continue;
    }
    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter as
      | Record<string, unknown>
      | undefined;
    const exnfValue = getExnfFrontmatterValue(frontmatter);
    if (exnfValue.kind === 'missing') {
      continue;
    }

    if (exnfValue.kind === 'invalid') {
      invalidFrontmatter.push({
        location: file.path,
        message: `${exnfValue.reason}.`
      });
      continue;
    }

    registerUuidBinding(bindings, duplicatePaths, exnfValue.uuid, file.path);
  }

  return {
    bindings,
    duplicatePaths,
    invalidFrontmatter: invalidFrontmatter.sort((left, right) => left.location.localeCompare(right.location))
  };
}
