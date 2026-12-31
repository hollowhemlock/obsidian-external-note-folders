// eslint-disable-next-line import-x/no-nodejs-modules -- Pure path computation follows ADR-0016.
import path from 'node:path';

import type { AdoptionInspectionPolicy } from './adoptionPolicy.ts';
import type { AuditSnapshot } from './auditTypes.ts';

import { isIntentionalExclusion } from './adoptionPolicy.ts';
import { buildExternalRootIgnoreMatcher } from './externalRootIgnore.ts';
import {
  logicalNoteIdentity,
  tryExternalIdentity
} from './identifiedNoteTargets.ts';
import { navigationOwnerPaths } from './navigationOwnerPaths.ts';
import { assertDistinctBindingPaths } from './notePathConflict.ts';
import {
  assertPathIsWithinRoot,
  deriveExternalFolderPath,
  normalizePathForIdentity
} from './pathPolicy.ts';
import { assertBindingNoteAllowed } from './templateExclusions.ts';

export interface AdoptionNoteChoice {
  aliases: unknown;
  path: string;
}
export interface GroupAdoptionPlan {
  aliases: null | string[];
  descendants: string[];
  /** Physical directory selected at preview. Older journals contain only the path. */
  directoryId?: string;
  expectedFolder: string;
  externalRoot: string;
  folderPath: string;
  ignorePatterns: string[];
  inspectionPolicy?: AdoptionInspectionPolicy;
  mutationSequence: number;
  notePath: string;
  repair?: boolean;
  sourcePath: null | string;
  templateExcludePatterns?: string[];
  uuid: string;
  vaultRoot: string;
  warnings: string[];
}
export type NoteLayout = 'beside' | 'inside';
export function aliasesWithPreviousName(value: unknown, basename: string): string[] {
  let aliases = value;
  if (value === undefined) {
    aliases = [];
  }
  if (typeof value === 'string') {
    aliases = [value];
  }
  if (!Array.isArray(aliases) || !aliases.every((alias): alias is string => typeof alias === 'string')) {
    throw new Error('Cannot preserve malformed aliases. Correct aliases before moving this note.');
  }
  return aliases.some((alias) => alias.toLowerCase() === basename.toLowerCase()) ? [...aliases] : [...aliases, basename];
}
/** Planner-only view with unchanged scan indexes; use the original snapshot for verified reporting. */
export function buildAdoptionResumeSnapshot(
  snapshot: AuditSnapshot,
  operation: { folderPath: string; notePath: string; uuid: string }
): AuditSnapshot {
  const markerPath = path.join(operation.folderPath, `${operation.uuid}.exnf`);
  const notes = [...snapshot.notes];
  const ownIndex = notes.findIndex((note) => note.relativePath === operation.notePath);
  const own = notes[ownIndex];
  if (own?.uuid === operation.uuid) {
    notes[ownIndex] = { ...own, hasExnf: false, status: 'missing-property', uuid: '' };
  }
  return {
    ...snapshot,
    markers: snapshot.markers.filter((marker) => !(marker.markerPath === markerPath && marker.status === 'valid' && marker.uuid === operation.uuid)),
    notes
  };
}
export function buildGroupAdoptionPlan(input: {
  folderPath: string;
  ignorePatterns: string[];
  inspectionPolicy?: AdoptionInspectionPolicy;
  layout?: NoteLayout;
  move: boolean;
  mutationSequence: number;
  note: AdoptionNoteChoice | null;
  snapshot: AuditSnapshot;
  uuid: string;
}): GroupAdoptionPlan {
  const { folderPath, note, snapshot: scan } = input;
  assertPathIsWithinRoot(scan.externalRoot, folderPath);
  if (!scan.folders.some((folder) => normalizePathForIdentity(folder) === normalizePathForIdentity(folderPath))) {
    throw new Error('Selected folder was not inspected.');
  }
  const matcher = buildExternalRootIgnoreMatcher(scan.externalRoot, input.ignorePatterns);
  if (matcher.errors.length || matcher.ignoresAbsoluteDirectoryPath(folderPath)) {
    throw new Error('Ignored target or invalid ignore settings. Change plugin settings before adoption.');
  }
  const notePath = !note || input.move ? matchingNotePath(scan.externalRoot, folderPath, input.layout) : note.path;
  const templateScope = validateTemplateScope(scan, notePath, note);
  const expectedFolder = deriveExternalFolderPath(notePath, scan.externalRoot);
  if ((!note || input.move) && normalizePathForIdentity(expectedFolder) !== normalizePathForIdentity(folderPath)) {
    throw new Error('Proposed note does not map back to this folder. Select an existing note and bind without moving.');
  }
  if (matcher.ignoresAbsoluteDirectoryPath(expectedFolder)) {
    throw new Error('The note-derived target is ignored. Change settings first.');
  }
  const { reusing, uuid } = resolveNoteIdentity(scan, note, input.uuid);
  const sourcePath = note?.path ?? null;
  assertDistinctBindingPaths(notePath, sourcePath, scan.notes.map((entry) => entry.relativePath), scan.externalRoot);
  const targets = [folderPath, expectedFolder];
  validateEvidence(scan, targets, uuid, reusing, !!input.inspectionPolicy);
  const descendants = validateReservedTargets(scan, notePath, sourcePath, folderPath, expectedFolder);
  const warnings = inheritanceWarnings(scan, sourcePath, notePath);
  if (normalizePathForIdentity(expectedFolder) !== normalizePathForIdentity(folderPath)) {
    warnings.push(`Neither item moves. Reconcile would target ${expectedFolder}.`);
    if (scan.folders.some((folder) => normalizePathForIdentity(folder) === normalizePathForIdentity(expectedFolder))) {
      warnings.push('Reconcile destination already exists; reconciliation cannot currently move this folder there.');
    }
  }
  const previousName = note ? path.posix.basename(note.path, '.md') : '';
  const renamed = note && previousName !== path.posix.basename(notePath, '.md');
  return {
    aliases: renamed ? aliasesWithPreviousName(note.aliases, previousName) : null,
    descendants: descendants.sort(),
    expectedFolder,
    externalRoot: scan.externalRoot,
    folderPath,
    ignorePatterns: [...input.ignorePatterns],
    ...(input.inspectionPolicy ? { inspectionPolicy: input.inspectionPolicy } : {}),
    mutationSequence: input.mutationSequence,
    notePath,
    sourcePath,
    ...templateScope,
    uuid,
    vaultRoot: scan.vaultRoot,
    warnings
  };
}
/** The confirmed path is already journaled. Never consult the current preference on resume. */
export function confirmedNoteLayout(plan: GroupAdoptionPlan): NoteLayout {
  return plan.notePath === matchingNotePath(plan.externalRoot, plan.folderPath, 'inside') ? 'inside' : 'beside';
}

export function matchingNotePath(root: string, folder: string, layout: NoteLayout = 'beside'): string {
  assertPathIsWithinRoot(root, folder);
  const relative = path.relative(root, folder).split(path.sep).join('/');
  return layout === 'inside' ? `${relative}/${path.basename(folder)}.md` : `${relative}.md`;
}

export function noteMatchReason(note: AdoptionNoteChoice, folder: string, root: string, search = ''): null | string {
  const name = path.basename(folder).toLowerCase();
  let aliases: string[] = [];
  if (typeof note.aliases === 'string') {
    aliases = [note.aliases];
  } else if (Array.isArray(note.aliases)) {
    aliases = note.aliases.filter((v): v is string => typeof v === 'string');
  }
  if (search && ![note.path, ...aliases].some((value) => value.toLowerCase().includes(search.toLowerCase()))) {
    return null;
  }
  try {
    if (normalizePathForIdentity(deriveExternalFolderPath(note.path, root)) === normalizePathForIdentity(folder)) {
      return 'Exact path';
    }
  } catch { /* Invalid paths can still be inspected through search. */ }
  if (path.posix.basename(note.path, '.md').toLowerCase() === name) {
    return 'Same filename';
  }
  const alias = aliases.find((value) => value.toLowerCase() === name);
  if (alias) {
    return `Alias: ${alias}`;
  }
  return search ? 'Search result' : null;
}
export function pathsOverlap(a: string, b: string): boolean {
  const left = normalizePathForIdentity(a);
  const right = normalizePathForIdentity(b);
  return left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep);
}
function inheritanceWarnings(scan: AuditSnapshot, source: null | string, destination: string): string[] {
  if (!source || source === destination) {
    return [];
  }
  const supporting = scan.notes.find((entry) => {
    if (entry.hasExnf || entry.relativePath === source || !entry.relativePath.endsWith('.md') || entry.relativePath.includes('\\')) {
      return false;
    }
    const { enclosing } = navigationOwnerPaths(entry.relativePath, [source, destination], scan.externalRoot);
    return enclosing.includes(source) && !enclosing.includes(destination);
  });
  return supporting
    ? [`Only ${source} moves. Supporting notes such as ${supporting.relativePath} stay in place and may lose access through this binding.`]
    : [];
}
function resolveNoteIdentity(scan: AuditSnapshot, note: AdoptionNoteChoice | null, proposed: string): { reusing: boolean; uuid: string } {
  const selected = note ? scan.notes.find((entry) => entry.relativePath === note.path) : undefined;
  if (note && (!selected || !['missing-property', 'valid'].includes(selected.status))) {
    throw new Error('Selected note has invalid or unchecked frontmatter.');
  }
  let uuid = proposed;
  if (selected && selected.uuid.length > 0) {
    uuid = selected.uuid;
  }
  if (scan.notes.some((entry) => entry.relativePath !== note?.path && entry.uuid === uuid)) {
    throw new Error('UUID is already used by another note.');
  }
  return { reusing: !!selected?.uuid, uuid };
}
function validateEvidence(scan: AuditSnapshot, targets: string[], uuid: string, reusing: boolean, filtered = false): void {
  if (reusing && filtered) {
    throw new Error('Existing UUID adoption requires the original complete checks.');
  }
  for (const marker of scan.markers) {
    if (marker.uuid === uuid || targets.some((target) => pathsOverlap(marker.folderPath, target))) {
      throw new Error(`Conflicting marker: ${marker.markerPath}`);
    }
  }
  for (const issue of scan.issues.filter((entry) => entry.unchecked)) {
    if (
      filtered && isIntentionalExclusion(issue) && !targets.some((target) =>
        normalizePathForIdentity(target) === normalizePathForIdentity(issue.location)
        || normalizePathForIdentity(target).startsWith(normalizePathForIdentity(issue.location) + path.sep)
      )
    ) {
      continue;
    }
    if (reusing || pathsOverlap(issue.location, scan.vaultRoot) || targets.some((target) => pathsOverlap(issue.location, target))) {
      throw new Error(`Unchecked evidence: ${issue.location}`);
    }
  }
}
function validateReservedTargets(
  scan: AuditSnapshot,
  notePath: string,
  selectedPath: null | string,
  folderPath: string,
  expectedFolder: string
): string[] {
  const descendants: string[] = [];
  const logical = logicalNoteIdentity(notePath);
  const logicalTargets = [logical];
  const targets = [folderPath, expectedFolder];
  if (selectedPath && selectedPath !== notePath) {
    // The source receives its identity before the rename, and a failed rename can leave it there.
    logicalTargets.push(logicalNoteIdentity(selectedPath));
    targets.push(deriveExternalFolderPath(selectedPath, scan.externalRoot));
  }
  for (const entry of scan.notes) {
    if (entry.relativePath === selectedPath || !entry.relativePath.endsWith('.md')) {
      continue;
    }
    const candidate = logicalNoteIdentity(entry.relativePath);
    const target = tryExternalIdentity(entry.relativePath, scan.externalRoot);
    if (
      entry.hasExnf
      && (logicalTargets.some((other) => pathsOverlap(candidate, other)) || (target !== null && targets.some((other) => pathsOverlap(target, other))))
    ) {
      throw new Error(`Identified or invalid note reserves this branch: ${entry.relativePath}`);
    }
    if (
      target?.startsWith(normalizePathForIdentity(folderPath) + path.sep)
      || candidate.startsWith(logical + path.sep)
    ) {
      descendants.push(entry.relativePath);
    }
  }
  return descendants;
}

function validateTemplateScope(scan: AuditSnapshot, notePath: string, note: AdoptionNoteChoice | null): Pick<GroupAdoptionPlan, 'templateExcludePatterns'> {
  const patterns = scan.templateExclusions?.patterns ?? [];
  assertBindingNoteAllowed(notePath, patterns);
  if (note) {
    assertBindingNoteAllowed(note.path, patterns);
  }
  return patterns.length ? { templateExcludePatterns: [...patterns] } : {};
}
