import type { Dirent } from 'node:fs';

import {
  readdir,
  readFile,
  realpath
} from 'node:fs/promises';
import path from 'node:path';

import type {
  ExternalMarkerRecord,
  ExternalScanResult
} from '../core/verify.ts';

import { runAuditSteps } from '../auditScheduler.ts';
import { sortAuditSteps } from '../core/auditSteps.ts';
import { buildExternalRootIgnoreMatcher } from '../core/externalRootIgnore.ts';
import {
  classifyExnfMarkerFileName,
  findLegacyMarkerConflict,
  formatLegacyMarkerConflictMessage,
  parseLegacyExnfMarkerFile,
  parseUuidNamedExnfMarkerFile
} from '../core/marker.ts';
import { registerUuidBinding } from '../core/scanResult.ts';

export interface ScanExternalRootFileSystem {
  readDirectoryEntries: (directoryPath: string) => Promise<Dirent[]>;
  readMarkerFile: (markerPath: string) => Promise<string>;
  resolveRealPath: (inputPath: string) => Promise<string>;
}

export interface ScanExternalRootOptions {
  fileSystem?: ScanExternalRootFileSystem;
  ignorePatterns?: readonly string[];
  onProgress?: (counts: { directories: number; markers: number }) => void;
  signal?: AbortSignal;
}

const WIDE_DIRECTORY_THRESHOLD = 1024;
const SLICE_MS = 8;

interface WalkContext {
  fileSystem: ScanExternalRootFileSystem;
  ignoreMatcher: ReturnType<typeof buildExternalRootIgnoreMatcher>;
  options: ScanExternalRootOptions;
  result: ExternalScanResult;
}

const DEFAULT_FILE_SYSTEM: ScanExternalRootFileSystem = {
  readDirectoryEntries: async (directoryPath) =>
    readdir(directoryPath, {
      encoding: 'utf8',
      withFileTypes: true
    }),
  readMarkerFile: async (markerPath) => readFile(markerPath, 'utf8'),
  resolveRealPath: realpath
};

export async function scanExternalRoot(
  externalRootPath: string,
  options: ScanExternalRootOptions = {}
): Promise<ExternalScanResult> {
  options.signal?.throwIfAborted();
  const fileSystem = options.fileSystem ?? DEFAULT_FILE_SYSTEM;
  const trimmedRootPath = externalRootPath.trim();
  const result: ExternalScanResult = {
    accessErrors: [],
    bindings: new Map<string, string>(),
    directories: [],
    duplicatePaths: new Map<string, string[]>(),
    ignoredDirectories: [],
    ignoreErrors: [],
    ignorePatterns: [],
    legacyMarkers: [],
    malformedMarkers: [],
    markerConflicts: [],
    markerReadErrors: [],
    markers: [],
    rootPath: trimmedRootPath,
    skippedDirectories: []
  };

  if (!trimmedRootPath) {
    result.accessErrors.push({
      location: '(settings)',
      message: 'External root is not configured.'
    });
    return result;
  }

  if (!path.isAbsolute(trimmedRootPath)) {
    result.accessErrors.push({
      location: trimmedRootPath,
      message: 'External root must be an absolute path.'
    });
    return result;
  }

  let canonicalRootPath: string;
  try {
    canonicalRootPath = await fileSystem.resolveRealPath(trimmedRootPath);
  } catch (error: unknown) {
    options.signal?.throwIfAborted();
    result.accessErrors.push({
      location: trimmedRootPath,
      message: getErrorMessage(error)
    });
    return result;
  }

  options.signal?.throwIfAborted();
  result.rootPath = canonicalRootPath;
  const ignoreMatcher = buildExternalRootIgnoreMatcher(canonicalRootPath, options.ignorePatterns ?? []);
  result.ignoreErrors = ignoreMatcher.errors;
  result.ignorePatterns = ignoreMatcher.patterns;
  const context = { fileSystem, ignoreMatcher, options, result };
  await walkDirectory(canonicalRootPath, context, true);
  reportProgress(context);
  return result;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error) || typeof error.code !== 'string') {
    return undefined;
  }

  return error.code;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown filesystem error.';
}

function ignoreMatcherRelativePath(externalRootPath: string, folderPath: string): string {
  return path.relative(externalRootPath, folderPath).replaceAll(path.sep, '/');
}

async function readDirectory(directoryPath: string, context: WalkContext, isRoot: boolean): Promise<Dirent[] | undefined> {
  const { fileSystem, options, result } = context;
  reportProgress(context);
  let entries: Dirent[];
  try {
    entries = await fileSystem.readDirectoryEntries(directoryPath);
  } catch (error: unknown) {
    options.signal?.throwIfAborted();
    const code = getErrorCode(error);
    const issue = {
      ...(code ? { code } : {}),
      location: directoryPath,
      message: getErrorMessage(error)
    };
    if (isRoot) {
      result.accessErrors.push(issue);
    } else {
      result.skippedDirectories.push(issue);
    }
    return undefined;
  }
  options.signal?.throwIfAborted();
  function compare(left: Dirent, right: Dirent): number {
    return left.name.localeCompare(right.name);
  }
  return entries.length >= WIDE_DIRECTORY_THRESHOLD
    ? await runAuditSteps(sortAuditSteps(entries, compare), options)
    : [...entries].sort(compare);
}

async function readLegacyMarker(markerPath: string, { fileSystem, options, result }: WalkContext): Promise<string | undefined> {
  try {
    return await fileSystem.readMarkerFile(markerPath);
  } catch (error: unknown) {
    options.signal?.throwIfAborted();
    const issue = { location: markerPath, message: getErrorMessage(error) };
    const code = getErrorCode(error);
    result.markerReadErrors?.push({ ...issue, ...(code ? { code } : {}) });
    result.malformedMarkers.push(issue);
    return undefined;
  }
}

function registerLegacyMarkerConflict(
  directoryPath: string,
  directoryMarkers: ExternalMarkerRecord[],
  result: ExternalScanResult
): void {
  const conflict = findLegacyMarkerConflict(directoryMarkers);
  if (!conflict) {
    return;
  }

  result.markerConflicts?.push({
    location: directoryPath,
    message: formatLegacyMarkerConflictMessage(conflict)
  });
}

function reportProgress({ options, result }: WalkContext): void {
  options.signal?.throwIfAborted();
  options.onProgress?.({ directories: result.directories.length, markers: result.markers?.length ?? 0 });
  options.signal?.throwIfAborted();
}

async function walkDirectory(directoryPath: string, context: WalkContext, isRoot: boolean): Promise<void> {
  const { ignoreMatcher, options, result } = context;
  const entries = await readDirectory(directoryPath, context, isRoot);
  if (!entries) {
    return;
  }
  let sliceStarted = performance.now();
  const directoryMarkers: ExternalMarkerRecord[] = [];
  for (const entry of entries) {
    if (performance.now() - sliceStarted >= SLICE_MS) {
      reportProgress(context);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      sliceStarted = performance.now();
    }
    options.signal?.throwIfAborted();
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }

    if (entry.isDirectory()) {
      if (ignoreMatcher.ignoresAbsoluteDirectoryPath(entryPath)) {
        result.ignoredDirectories.push({
          folderPath: entryPath,
          relativePath: ignoreMatcherRelativePath(result.rootPath, entryPath)
        });
        continue;
      }

      result.directories.push(entryPath);
      await walkDirectory(entryPath, context, false);
      sliceStarted = performance.now();
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    let markerFileName: ReturnType<typeof classifyExnfMarkerFileName>;
    try {
      markerFileName = classifyExnfMarkerFileName(entry.name);
      if (markerFileName.kind === 'not-marker') {
        continue;
      }
    } catch (error: unknown) {
      result.malformedMarkers.push({
        location: entryPath,
        message: getErrorMessage(error)
      });
      continue;
    }

    const legacyContents = markerFileName.kind === 'legacy' ? await readLegacyMarker(entryPath, context) : '';
    options.signal?.throwIfAborted();
    if (legacyContents === undefined) {
      continue;
    }

    try {
      const marker = markerFileName.kind === 'uuid-named'
        ? parseUuidNamedExnfMarkerFile(entry.name)
        : parseLegacyExnfMarkerFile(entry.name, legacyContents);
      const record: ExternalMarkerRecord = {
        folderPath: directoryPath,
        format: marker.format,
        markerPath: entryPath,
        uuid: marker.uuid
      };
      result.markers?.push(record);
      directoryMarkers.push(record);
      if (record.format === 'legacy') {
        result.legacyMarkers?.push(record);
      }
      registerUuidBinding(result.bindings, result.duplicatePaths, record.uuid, directoryPath, { ignoreExactDuplicate: true });
    } catch (error: unknown) {
      result.malformedMarkers.push({
        location: entryPath,
        message: getErrorMessage(error)
      });
    }
  }

  registerLegacyMarkerConflict(directoryPath, directoryMarkers, result);
}
