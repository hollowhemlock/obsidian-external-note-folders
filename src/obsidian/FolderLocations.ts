import type {
  App,
  FileSystemAdapter
} from 'obsidian';

// eslint-disable-next-line import-x/no-nodejs-modules -- Store only relative paths inside the configured desktop root.
import path from 'node:path';

import type { ExternalScanResult } from '../core/verify.ts';

import { pathsOverlap } from '../core/groupAdoption.ts';
import { PathBranches } from '../core/pathBranches.ts';
import { isCanonicalUuid } from '../core/uuid.ts';

type LocationsByUuid = Map<string, Map<string, number>>;

/** Positive observations only. Never infer absence from a partial or filtered scan. */
export class FolderLocations {
  private observation = 0;
  private readonly roots = new Map<string, LocationsByUuid>();

  public constructor(private readonly app: App) {}

  public checked(root: string, uuid: string, folder: string, matches: boolean): void {
    const entries = this.entries(root);
    if (matches) {
      if (this.add(entries, root, uuid, folder)) {
        this.save(root);
      }
      return;
    }
    const paths = entries.get(uuid);
    if (!paths) {
      return;
    }
    for (const relative of paths.keys()) {
      if (path.resolve(root, relative) === folder) {
        paths.delete(relative);
        this.save(root);
      }
    }
  }

  /** Bulk adoption and Reconcile check many targets against the same device snapshot. */
  public indexedForWrites(root: string): (uuid: string, targetPath: string) => string[] {
    const folders = new PathBranches();
    for (const paths of this.entries(root).values()) {
      for (const relative of paths.keys()) {
        const absolute = path.resolve(root, relative);
        folders.add(absolute, absolute);
      }
    }
    return (uuid, targetPath) => [...new Set([...this.known(root, uuid), ...folders.overlapping(targetPath)])];
  }

  public known(root: string, uuid: string): string[] {
    if (!path.isAbsolute(root)) {
      return [];
    }
    return [...this.entries(root).get(uuid)?.keys() ?? []].map((relative) => path.resolve(root, relative));
  }

  /** Include other identities when their markers could create a nested binding. */
  public knownForWrite(root: string, uuid: string, targetPath: string): string[] {
    return [...this.observationsForWrite(root, uuid, targetPath).keys()];
  }

  /** A repeat sighting can invalidate a negative check even when the path was already cached. */
  public observationsForWrite(root: string, uuid: string, targetPath: string): Map<string, number> {
    const folders = new Map<string, number>();
    if (path.isAbsolute(root)) {
      for (const [id, paths] of this.entries(root)) {
        for (const [relative, observation] of paths) {
          const folder = path.resolve(root, relative);
          if (id === uuid || !relative || pathsOverlap(folder, targetPath)) {
            folders.set(folder, Math.max(observation, folders.get(folder) ?? 0));
          }
        }
      }
    }
    return folders;
  }

  public observed(scan: ExternalScanResult, root = scan.rootPath): void {
    if (!path.isAbsolute(scan.rootPath) || !path.isAbsolute(root)) {
      return;
    }
    const entries = this.entries(root);
    let changed = false;
    for (const [uuid, folder] of scan.bindings) {
      for (const match of scan.duplicatePaths.get(uuid) ?? [folder]) {
        changed = this.add(entries, scan.rootPath, uuid, match) || changed;
      }
    }
    if (changed) {
      this.save(root);
    }
  }

  public observedMarkers(root: string, markers: readonly { folderPath: string; uuid: string }[]): void {
    if (!markers.length || !path.isAbsolute(root)) {
      return;
    }
    const entries = this.entries(root);
    let changed = false;
    for (const { folderPath, uuid } of markers) {
      changed = this.add(entries, root, uuid, folderPath) || changed;
    }
    if (changed) {
      this.save(root);
    }
  }

  private add(entries: LocationsByUuid, root: string, uuid: string, folder: string): boolean {
    if (!isCanonicalUuid(uuid) || !path.isAbsolute(folder) || folder.includes('\0')) {
      return false;
    }
    // Keep all in-root observations, including the root itself. Navigation checks eligibility separately.
    const relative = path.relative(root, folder);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return false;
    }
    const paths = entries.get(uuid) ?? new Map<string, number>();
    const isNew = !paths.has(relative);
    paths.set(relative, ++this.observation);
    entries.set(uuid, paths);
    return isNew;
  }

  private entries(root: string): LocationsByUuid {
    const key = this.key(root);
    const cached = this.roots.get(key);
    if (cached) {
      return cached;
    }
    const entries: LocationsByUuid = new Map();
    this.roots.set(key, entries);
    try {
      const local: Partial<App> = this.app;
      const data: unknown = local.loadLocalStorage
        ? local.loadLocalStorage(key)
        : JSON.parse(globalThis.localStorage.getItem(this.legacyKey(key)) ?? 'null');
      if (data && typeof data === 'object') {
        for (const [uuid, values] of Object.entries(data)) {
          if (Array.isArray(values)) {
            for (const value of values) {
              if (typeof value === 'string' && !path.isAbsolute(value) && !value.includes('\0') && !value.split(/[\\/]/u).includes('..')) {
                this.add(entries, root, uuid, path.resolve(root, value));
              }
            }
          }
        }
      }
    } catch {
      // A missing or corrupt local cache must not prevent navigation.
    }
    return entries;
  }

  private key(root: string): string {
    // Resolved device roots can differ only in Unicode composition or case.
    return `external-note-folders:locations:${path.resolve(root)}`;
  }

  // Obsidian 1.8.0–1.8.6 lacks the vault-scoped helpers. Never fall back to the non-unique vault name.
  private legacyKey(key: string): string {
    const adapter = this.app.vault.adapter as Partial<FileSystemAdapter>;
    const base = adapter.getBasePath?.();
    if (!base || !path.isAbsolute(base)) {
      throw new Error('No vault path available for local storage.');
    }
    return JSON.stringify([base, key]);
  }

  private save(root: string): void {
    try {
      const key = this.key(root);
      const data = Object.fromEntries([...this.entries(root)].map(([uuid, paths]) => [uuid, [...paths.keys()]]));
      const local: Partial<App> = this.app;
      if (local.saveLocalStorage) {
        local.saveLocalStorage(key, data);
      } else {
        globalThis.localStorage.setItem(this.legacyKey(key), JSON.stringify(data));
      }
    } catch {
      // Keep in-memory conflict evidence even when local storage is full.
    }
  }
}
