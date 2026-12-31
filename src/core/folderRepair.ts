// eslint-disable-next-line import-x/no-nodejs-modules -- Pure path computation under ADR-0016.
import path from 'node:path';

import type { AuditSnapshot } from './auditTypes.ts';
import type {
  AdoptionNoteChoice,
  GroupAdoptionPlan,
  NoteLayout
} from './groupAdoption.ts';

import { buildExternalRootIgnoreMatcher } from './externalRootIgnore.ts';
import { auditIssueScope } from './folderInspectionBuild.ts';
import {
  buildGroupAdoptionPlan,
  pathsOverlap
} from './groupAdoption.ts';
import { overlappingNotePaths } from './identifiedNoteTargets.ts';
import { buildLeafReport } from './leafReport.ts';
import { assertDistinctBindingPaths } from './notePathConflict.ts';
import {
  deriveExternalFolderPath,
  normalizePathForIdentity
} from './pathPolicy.ts';
import { buildSelectedReconcilePlan } from './reconcilePlan.ts';

export function buildExternalRepair(
  scan: AuditSnapshot,
  folder: string,
  sequence: number,
  ignorePatterns: string[] = []
): ReturnType<typeof buildSelectedReconcilePlan> {
  const binding = repairBinding(scan, folder);
  assertDistinctBindingPaths(binding.note, binding.note, scan.notes.map((note) => note.relativePath), scan.externalRoot);
  const target = deriveExternalFolderPath(binding.note, scan.externalRoot);
  const matcher = buildExternalRootIgnoreMatcher(scan.externalRoot, ignorePatterns);
  if (matcher.errors.length || matcher.ignoresAbsoluteDirectoryPath(folder) || matcher.ignoresAbsoluteDirectoryPath(target)) {
    throw new Error('Mutation ignore settings exclude the source or destination, or are invalid.');
  }
  if (pathsOverlap(folder, target)) {
    throw new Error('Source and destination folders overlap.');
  }
  if (scan.markers.some((marker) => marker.folderPath !== folder && pathsOverlap(marker.folderPath, target))) {
    throw new Error('Destination overlaps another marker.');
  }
  const owners = scan.notes.filter((note) => note.hasExnf).map((note) => note.relativePath);
  if (overlappingNotePaths(binding.note, owners, scan.externalRoot).length) {
    throw new Error('Another note reserves the destination branch.');
  }
  const plan = buildSelectedReconcilePlan(scan.external, binding.note, binding.uuid, sequence);
  const row = plan.rows.find((item) => item.uuid === binding.uuid);
  if (plan.hasGlobalErrors || row?.kind !== 'move') {
    throw new Error('Reconcile safety checks block this move. Inspect the drift report.');
  }
  return { ...plan, markdownReport: `Move ${row.sourcePath} to ${row.targetPath}`, rows: [row], summaryText: 'Move one external folder' };
}
export function buildNoteRepair(
  scan: AuditSnapshot,
  folder: string,
  note: AdoptionNoteChoice,
  sequence: number,
  ignorePatterns: string[],
  layout: NoteLayout = 'beside'
): GroupAdoptionPlan {
  const binding = repairBinding(scan, folder);
  if (binding.note !== note.path) {
    throw new Error('Binding changed.');
  }
  const local = scan.markers.filter((marker) => normalizePathForIdentity(marker.folderPath) === normalizePathForIdentity(folder));
  if (local[0]?.format !== 'uuid-named') {
    throw new Error('Migrate the legacy marker before moving its note.');
  }
  const plan = buildGroupAdoptionPlan({
    folderPath: folder,
    ignorePatterns,
    layout,
    move: true,
    mutationSequence: sequence,
    note,
    snapshot: { ...binding.snapshot, markers: scan.markers.filter((marker) => !local.includes(marker)) },
    uuid: binding.uuid
  });
  return { ...plan, repair: true };
}
/** Only the planner may discard unrelated gaps. Keep the original evidence for Status and verification. */
export function checkMoveCoverage(
  scan: AuditSnapshot,
  folder: string,
  sourceNote: string | undefined,
  knownFolders: readonly string[] = []
): { snapshot: AuditSnapshot; warning?: string } {
  const rootError = scan.external.accessErrors[0];
  if (rootError) {
    throw new Error(`External root could not be checked: ${rootError.location}`);
  }
  const targets = [folder, ...knownFolders];
  if (sourceNote) {
    targets.push(deriveExternalFolderPath(sourceNote, scan.externalRoot));
  }
  const gaps = new Set<string>();
  for (const issue of scan.issues) {
    if (!issue.unchecked) {
      continue;
    }
    // A marker in a parent directory can reserve the entire branch.
    const location = issue.kind === 'marker' || issue.location.toLowerCase().endsWith('.exnf') ? path.dirname(issue.location) : issue.location;
    if (
      auditIssueScope(scan, issue) === 'vault' || !isBelowRoot(scan.externalRoot, location)
      || targets.some((target) => pathsOverlap(location, target))
    ) {
      throw new Error(`Unchecked evidence prevents this move: ${issue.location}. ${issue.reason}`);
    }
    gaps.add(issue.location);
  }
  if (!gaps.size) {
    return { snapshot: scan };
  }
  return {
    snapshot: { ...scan, issues: scan.issues.filter((issue) => !issue.unchecked) },
    warning: `Unrelated scan gaps (${String(gaps.size)}) may hide other markers. First unchecked path: ${gaps.values().next().value ?? ''}`
  };
}
export function repairBinding(scan: AuditSnapshot, folder: string): { note: string; snapshot: AuditSnapshot; uuid: string; warning?: string } {
  const node = buildLeafReport(scan).tree?.find((entry) => normalizePathForIdentity(entry.folderPath) === normalizePathForIdentity(folder));
  const evidence = node?.evidence;
  const coverage = checkMoveCoverage(scan, folder, evidence?.bindingNote);
  if (!evidence?.bindingNote || !evidence.uuid || evidence.status !== 'Bound at different path') {
    throw new Error('A unique drifted binding is required.');
  }
  if (scan.markers.some((marker) => marker.folderPath !== folder && pathsOverlap(marker.folderPath, folder))) {
    throw new Error('Overlapping marked folders prevent repair.');
  }
  return { ...coverage, note: evidence.bindingNote, uuid: evidence.uuid };
}

function isBelowRoot(root: string, location: string): boolean {
  const relative = path.relative(normalizePathForIdentity(root), normalizePathForIdentity(location));
  return path.isAbsolute(location) && relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
