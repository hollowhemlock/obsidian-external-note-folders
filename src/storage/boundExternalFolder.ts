import {
  execFile,
  spawn
} from 'node:child_process';
import {
  access,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';

import type { ParsedExnfMarkerFile } from '../core/marker.ts';

import {
  buildExnfMarkerFileName,
  classifyExnfMarkerFileName,
  findLegacyMarkerConflict,
  formatLegacyMarkerConflictMessage,
  parseLegacyExnfMarkerFile,
  parseUuidNamedExnfMarkerFile,
  serializeUuidNamedExnfMarker
} from '../core/marker.ts';
import { deriveExternalFolderPath } from '../core/pathPolicy.ts';

export interface EnsureExpectedBoundExternalFolderInput {
  createIfMissing: boolean;
  externalRootPath: string;
  notePath: string;
  uuid: string;
}

export type EnsureExpectedBoundExternalFolderResult =
  | { created: boolean; folderPath: string; kind: 'bound' }
  | { folderPath: string; kind: 'missing' };

export interface ExpectedExternalFolderInput {
  externalRootPath: string;
  notePath: string;
  observed?: MarkerObserver;
  rejectNonFileMarkers?: boolean;
  selectedFolder?: string;
  uuid: string;
}

export type ExpectedExternalFolderInspection =
  | { additionalMarkerUuids: string[]; folderPath: string; kind: 'bound-with-additional-markers' }
  | { folderPath: string; kind: 'bound' }
  | { folderPath: string; kind: 'malformed-marker'; markerPath: string; message: string }
  | { folderPath: string; kind: 'marker-conflict'; markerPath: string; message: string }
  | { folderPath: string; kind: 'mismatched-marker'; markerUuid: string }
  | { folderPath: string; kind: 'missing' }
  | { folderPath: string; kind: 'unmarked' };

export interface WriteExpectedMarkerIfUnmarkedResult {
  folderPath: string;
  markerWritten: boolean;
}

export interface WriteMarkerToExistingUnmarkedFolderInput {
  externalRootPath: string;
  folderPath: string;
  selectedDirectoryId?: string;
  uuid: string;
}

interface FolderMarkerInspection {
  hasMarkerEvidence: boolean;
  malformedMarker: { markerPath: string; message: string } | null;
  markerConflict: { markerPath: string; message: string } | null;
  uuids: string[];
}

type MarkerObserver = (folder: string, uuids: string[]) => void;

export async function assertDirectoryUnchanged(folder: string, expectedId: string | undefined): Promise<void> {
  if (expectedId !== undefined && await navigationDirectoryId(folder) !== expectedId) {
    throw new Error('The selected directory changed. Preview again.');
  }
}

export async function assertExpectedMarkerMatches(input: ExpectedExternalFolderInput): Promise<void> {
  const inspection = await inspectExpectedExternalFolder(input);
  if (inspection.kind === 'bound-with-additional-markers') {
    throw new Error(`Expected external folder contains additional marker UUID(s): ${inspection.additionalMarkerUuids.join(', ')}`);
  }
  if (inspection.kind !== 'bound') {
    if (inspection.kind === 'unmarked') {
      throw new Error(`Expected external folder marker is missing: ${inspection.folderPath}`);
    }

    throwExpectedInspectionError(inspection);
  }
}

/** Normalized path equality alone does not authorize writing to a different directory. */
export async function assertSelectedDirectory(root: string, selected: string, expected: string): Promise<void> {
  if (selected === expected) {
    return; // The caller already inspected this exact path.
  }
  await assertExistingPathHasNoSymlinks(root, selected, 'Selected external folder path');
  if (!await sameDirectory(selected, expected)) {
    throw new Error(`The selected folder and expected folder are different directories: ${selected} and ${expected}.`);
  }
}

export async function ensureExpectedBoundExternalFolder(
  input: EnsureExpectedBoundExternalFolderInput
): Promise<EnsureExpectedBoundExternalFolderResult> {
  const inspection = await inspectExpectedExternalFolder(input);
  if (inspection.kind === 'missing') {
    if (!input.createIfMissing) {
      return {
        folderPath: inspection.folderPath,
        kind: 'missing'
      };
    }

    const canonicalRootPath = await resolveExternalRootPath(input.externalRootPath);
    await assertSafeCreationPath(canonicalRootPath, inspection.folderPath);
    await mkdir(inspection.folderPath, { recursive: true });
    await writeMarker(inspection.folderPath, input.uuid);
    return {
      created: true,
      folderPath: inspection.folderPath,
      kind: 'bound'
    };
  }

  if (inspection.kind === 'bound') {
    return {
      created: false,
      folderPath: inspection.folderPath,
      kind: 'bound'
    };
  }

  if (inspection.kind === 'bound-with-additional-markers') {
    throw new Error(`Expected external folder contains additional marker UUID(s): ${inspection.additionalMarkerUuids.join(', ')}`);
  }

  throwExpectedInspectionError(inspection);
}

export async function inspectExpectedExternalFolder(
  input: ExpectedExternalFolderInput
): Promise<ExpectedExternalFolderInspection> {
  const canonicalRootPath = await resolveExternalRootPath(input.externalRootPath);
  const targetFolderPath = deriveExternalFolderPath(input.notePath, canonicalRootPath);
  if (!await checkedDirectoryExists(canonicalRootPath, targetFolderPath, 'Derived external folder path')) {
    return {
      folderPath: targetFolderPath,
      kind: 'missing'
    };
  }

  const markerInspection = await inspectFolderMarkers(targetFolderPath, input);
  if (input.selectedFolder !== undefined) {
    await assertSelectedDirectory(canonicalRootPath, input.selectedFolder, targetFolderPath);
  }
  if (markerInspection.markerConflict) {
    return {
      folderPath: targetFolderPath,
      kind: 'marker-conflict',
      markerPath: markerInspection.markerConflict.markerPath,
      message: markerInspection.markerConflict.message
    };
  }

  if (markerInspection.malformedMarker) {
    return {
      folderPath: targetFolderPath,
      kind: 'malformed-marker',
      markerPath: markerInspection.malformedMarker.markerPath,
      message: markerInspection.malformedMarker.message
    };
  }

  if (markerInspection.uuids.includes(input.uuid)) {
    if (markerInspection.uuids.length > 1) {
      return {
        additionalMarkerUuids: markerInspection.uuids.filter((uuid) => uuid !== input.uuid),
        folderPath: targetFolderPath,
        kind: 'bound-with-additional-markers'
      };
    }

    return {
      folderPath: targetFolderPath,
      kind: 'bound'
    };
  }

  if (markerInspection.uuids.length > 0) {
    return {
      folderPath: targetFolderPath,
      kind: 'mismatched-marker',
      markerUuid: markerInspection.uuids.join(', ')
    };
  }

  return {
    folderPath: targetFolderPath,
    kind: 'unmarked'
  };
}

export async function inspectFolderMarkers(
  folderPath: string,
  options: { observed?: MarkerObserver | undefined; rejectNonFileMarkers?: boolean }
): Promise<FolderMarkerInspection> {
  const entries = await readdir(folderPath, {
    encoding: 'utf8',
    withFileTypes: true
  });
  const parsedMarkers: ParsedExnfMarkerFile[] = [];
  let malformedMarker: FolderMarkerInspection['malformedMarker'] = null;

  for (const entry of entries) {
    if (!entry.isFile() && !options.rejectNonFileMarkers) {
      continue;
    }

    const markerPath = path.join(folderPath, entry.name);
    try {
      const fileNameResult = classifyExnfMarkerFileName(entry.name);
      if (fileNameResult.kind === 'not-marker') {
        continue;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error('Marker path is not a regular file.');
      }

      const marker = fileNameResult.kind === 'uuid-named'
        ? parseUuidNamedExnfMarkerFile(entry.name)
        : parseLegacyExnfMarkerFile(entry.name, await readFile(markerPath, 'utf8'));
      parsedMarkers.push({
        format: marker.format,
        markerPath,
        uuid: marker.uuid
      });
    } catch (error: unknown) {
      malformedMarker ??= { markerPath, message: toError(error).message };
    }
  }

  // Retain every positive observation even if another marker prevents opening this folder.
  const uuids = [...new Set(parsedMarkers.map((marker) => marker.uuid))].sort();
  options.observed?.(folderPath, uuids);
  const legacyMarkerConflict = findLegacyMarkerConflict(parsedMarkers);
  return {
    hasMarkerEvidence: entries.some((entry) => entry.name.toLowerCase().endsWith('.exnf')),
    malformedMarker,
    markerConflict: legacyMarkerConflict
      ? {
        markerPath: legacyMarkerConflict.legacyMarkerPath,
        message: formatLegacyMarkerConflictMessage(legacyMarkerConflict)
      }
      : null,
    uuids
  };
}

/** Inspect only this directory. Never infer an unmarked folder from unreadable marker evidence. */
export async function inspectNavigationFolder(
  root: string,
  absolutePath: string,
  observed?: MarkerObserver
): Promise<{ exists: boolean; uuids: string[] }> {
  if (!await navigationFolderExists(root, absolutePath)) {
    return { exists: false, uuids: [] };
  }
  return { exists: true, uuids: await readNavigationMarkerUuids(absolutePath, observed) };
}

/** Recheck root-level conflict evidence without admitting the root as a folder destination. */
export async function inspectRootMarkerUuids(root: string, observed?: MarkerObserver): Promise<string[]> {
  if (await resolveExternalRootPath(root) !== root) {
    throw new Error('External root changed during inspection.');
  }
  return readNavigationMarkerUuids(root, observed);
}

/** Compare only verified directories. Case variants can name one physical folder or two. */
export async function navigationDirectoryId(folder: string): Promise<string> {
  const info = await lstat(folder, { bigint: true });
  if (!info.isDirectory()) {
    throw new Error(`Folder changed during inspection: ${folder}`);
  }
  return info.ino ? `${String(info.dev)}:${String(info.ino)}` : realpath(folder);
}

/** A supporting note's competing path needs only a directory check, never a listing. */
export async function navigationFolderExists(root: string, absolutePath: string): Promise<boolean> {
  if (!path.isAbsolute(absolutePath) || absolutePath.split(/[\\/]/u).includes('..')) {
    throw new Error(`Expected an absolute folder path without parent traversal: ${absolutePath}`);
  }
  const canonicalRoot = await resolveExternalRootPath(root);
  return checkedDirectoryExists(canonicalRoot, absolutePath, 'External folder path');
}

export async function openExternalFolderInFileManager(folderPath: string): Promise<void> {
  await access(folderPath);

  const command = getOpenCommand();
  if (command.detached) {
    const childProcess = spawn(command.file, [...command.arguments, folderPath], {
      detached: true,
      stdio: 'ignore'
    });
    childProcess.unref();
    return;
  }

  await new Promise<void>((resolve, reject) => {
    execFile(command.file, [...command.arguments, folderPath], (error) => {
      if (error) {
        reject(toError(error));
        return;
      }

      resolve();
    });
  });
}

export async function resolveExternalRootPath(externalRootPath: string): Promise<string> {
  const trimmedRootPath = externalRootPath.trim();
  if (!trimmedRootPath) {
    throw new Error('External root is not configured.');
  }

  if (!path.isAbsolute(trimmedRootPath)) {
    throw new Error('External root must be an absolute path.');
  }

  return await realpath(trimmedRootPath);
}

export async function sameDirectory(folder: string, target: string): Promise<boolean> {
  try {
    return await navigationDirectoryId(folder) === await navigationDirectoryId(target);
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

export async function writeExpectedMarkerIfMissingOrMatching(
  input: { beforeWrite?: () => void; selectedDirectoryId?: string } & ExpectedExternalFolderInput
): Promise<WriteExpectedMarkerIfUnmarkedResult> {
  const inspection = await inspectExpectedExternalFolder(input);
  await assertDirectoryUnchanged(inspection.folderPath, input.selectedDirectoryId);
  if (inspection.kind === 'bound') {
    return {
      folderPath: inspection.folderPath,
      markerWritten: false
    };
  }

  if (inspection.kind === 'bound-with-additional-markers') {
    throw new Error(`Expected external folder contains additional marker UUID(s): ${inspection.additionalMarkerUuids.join(', ')}`);
  }

  if (inspection.kind !== 'unmarked') {
    throwExpectedInspectionError(inspection);
  }

  input.beforeWrite?.();
  await writeNewMarkerFile(buildMarkerPath(inspection.folderPath, input.uuid), input.uuid);
  return {
    folderPath: inspection.folderPath,
    markerWritten: true
  };
}

export async function writeExpectedMarkerIfUnmarked(
  input: ExpectedExternalFolderInput
): Promise<WriteExpectedMarkerIfUnmarkedResult> {
  const inspection = await inspectExpectedExternalFolder(input);
  if (inspection.kind !== 'unmarked') {
    if (inspection.kind === 'bound' || inspection.kind === 'bound-with-additional-markers') {
      throw new Error(`Expected external folder is already marked: ${inspection.folderPath}`);
    }

    throwExpectedInspectionError(inspection);
  }

  await writeNewMarkerFile(buildMarkerPath(inspection.folderPath, input.uuid), input.uuid);
  return {
    folderPath: inspection.folderPath,
    markerWritten: true
  };
}

export async function writeMarkerToExistingUnmarkedFolder(
  input: WriteMarkerToExistingUnmarkedFolderInput
): Promise<WriteExpectedMarkerIfUnmarkedResult> {
  const canonicalRootPath = await resolveExternalRootPath(input.externalRootPath);
  const folderPath = path.resolve(input.folderPath);
  await assertExistingPathHasNoSymlinks(canonicalRootPath, folderPath, 'Selected external folder path');

  const targetStat = await lstat(folderPath);
  if (targetStat.isSymbolicLink()) {
    throw new Error(`External folder path crosses a symbolic link or reparse point: ${folderPath}`);
  }

  if (!targetStat.isDirectory()) {
    throw new Error(`External folder path is not a directory: ${folderPath}`);
  }

  if (await folderHasMarkerFile(folderPath)) {
    throw new Error(`External folder is already marked: ${folderPath}`);
  }

  await assertDirectoryUnchanged(folderPath, input.selectedDirectoryId);
  await writeNewMarkerFile(buildMarkerPath(folderPath, input.uuid), input.uuid);
  return {
    folderPath,
    markerWritten: true
  };
}

async function assertExistingPathHasNoSymlinks(
  externalRootPath: string,
  targetFolderPath: string,
  pathDescription: string
): Promise<void> {
  const relativePath = path.relative(externalRootPath, targetFolderPath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath) || relativePath === '') {
    throw new Error(`${pathDescription} escapes the configured root: ${targetFolderPath}`);
  }

  const segments = relativePath.split(path.sep).filter((segment) => segment.length > 0);
  let currentPath = externalRootPath;
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    const stat = await lstat(currentPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`External folder path crosses a symbolic link or reparse point: ${currentPath}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${pathDescription} is already occupied: ${currentPath}`);
    }
  }
}

async function assertSafeCreationPath(externalRootPath: string, targetFolderPath: string): Promise<void> {
  const relativePath = path.relative(externalRootPath, targetFolderPath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath) || relativePath === '') {
    throw new Error(`Derived external folder path escapes the configured root: ${targetFolderPath}`);
  }

  const segments = relativePath.split(path.sep).filter((segment) => segment.length > 0);
  let currentPath = externalRootPath;
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    const stat = await tryLstat(currentPath);
    if (!stat) {
      return;
    }

    if (stat.isSymbolicLink()) {
      throw new Error(`External folder path crosses a symbolic link or reparse point: ${currentPath}`);
    }
  }

  throw new Error(`Derived external folder path is already occupied: ${targetFolderPath}`);
}

function buildMarkerPath(folderPath: string, uuid: string): string {
  return path.join(folderPath, buildExnfMarkerFileName(uuid));
}

/** Walk from the root so a missing final component cannot conceal a linked parent. */
async function checkedDirectoryExists(root: string, folder: string, description: string): Promise<boolean> {
  try {
    await assertExistingPathHasNoSymlinks(root, folder, description);
    return true;
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

async function folderHasMarkerFile(folderPath: string): Promise<boolean> {
  const entries = await readdir(folderPath, {
    encoding: 'utf8',
    withFileTypes: true
  });
  return entries.some((entry) => {
    try {
      return classifyExnfMarkerFileName(entry.name).kind !== 'not-marker';
    } catch {
      return true;
    }
  });
}

function getOpenCommand(): { arguments: string[]; detached: boolean; file: string } {
  if (process.platform === 'win32') {
    return {
      arguments: [],
      detached: true,
      file: 'explorer.exe'
    };
  }

  if (process.platform === 'darwin') {
    return {
      arguments: [],
      detached: false,
      file: 'open'
    };
  }

  return {
    arguments: [],
    detached: false,
    file: 'xdg-open'
  };
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'ENOENT'
  );
}

function isPathAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'EEXIST'
  );
}

async function readNavigationMarkerUuids(folder: string, observed?: MarkerObserver): Promise<string[]> {
  const markers = await inspectFolderMarkers(folder, { observed, rejectNonFileMarkers: true });
  const issue = markers.markerConflict ?? markers.malformedMarker;
  if (issue) {
    throw new Error(`Cannot verify external folder marker at ${issue.markerPath}: ${issue.message}`);
  }
  return markers.uuids;
}

function throwExpectedInspectionError(
  inspection: Exclude<ExpectedExternalFolderInspection, { kind: 'bound-with-additional-markers' | 'bound' }>
): never {
  if (inspection.kind === 'missing') {
    throw new Error(`Expected external folder is missing: ${inspection.folderPath}`);
  }

  if (inspection.kind === 'unmarked') {
    throw new Error(`Derived external folder path is already occupied: ${inspection.folderPath}`);
  }

  if (inspection.kind === 'malformed-marker') {
    throw new Error(`Derived external folder marker is malformed at ${inspection.markerPath}: ${inspection.message}`);
  }

  if (inspection.kind === 'marker-conflict') {
    throw new Error(`Derived external folder marker conflict at ${inspection.markerPath}: ${inspection.message}`);
  }

  throw new Error(`Derived external folder path is already bound to UUID ${inspection.markerUuid}: ${inspection.folderPath}`);
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  if (typeof error === 'string') {
    return new Error(error);
  }

  return new Error('Unable to open external folder.');
}

async function tryLstat(targetPath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(targetPath);
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      return null;
    }

    throw error;
  }
}

async function writeMarker(boundFolderPath: string, uuid: string): Promise<void> {
  await writeNewMarkerFile(buildMarkerPath(boundFolderPath, uuid), uuid);
}

async function writeNewMarkerFile(markerPath: string, uuid: string): Promise<void> {
  try {
    await writeFile(markerPath, serializeUuidNamedExnfMarker(uuid), {
      encoding: 'utf8',
      flag: 'wx'
    });
  } catch (error: unknown) {
    if (isPathAlreadyExistsError(error)) {
      const existingMarkerStat = await lstat(markerPath);
      if (existingMarkerStat.isFile() && !existingMarkerStat.isSymbolicLink()) {
        return;
      }
      throw new Error(`Existing marker path is not a regular file: ${markerPath}`, { cause: error });
    }

    throw error;
  }
}
