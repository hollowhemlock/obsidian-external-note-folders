import type { App } from 'obsidian';

import type { VaultScanResult } from '../core/verify.ts';

import { getExnfFrontmatterValue } from '../core/frontmatter.ts';
import { registerUuidBinding } from '../core/scanResult.ts';
import { buildTemplateExclusionMatcher } from '../core/templateExclusions.ts';
import { readMarkerRepairNote } from './markerRepairVault.ts';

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
