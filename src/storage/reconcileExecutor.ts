import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  rename,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';

import type {
  ReconcileMoveRow,
  ReconcilePlan
} from '../core/reconcilePlan.ts';
import type { ObserveMarkers } from './markerRepairInspection.ts';

import { buildExternalRootIgnoreMatcher } from '../core/externalRootIgnore.ts';
import { assertPathIsWithinRoot } from '../core/pathPolicy.ts';
import { blockReconcileLocations } from '../core/reconcilePlan.ts';
import {
  inspectFolderMarkers,
  resolveExternalRootPath
} from './boundExternalFolder.ts';
import { findKnownMarkerConflicts } from './markerRepairInspection.ts';
import { inspectSetupTarget } from './setupTarget.ts';

const JSON_INDENT = 2;

export interface ReconcileExecutionResult {
  journal: ReconcileJournal;
  journalPath: string;
  succeeded: boolean;
}

export interface ReconcileJournal {
  completedAt: null | string;
  entries: ReconcileJournalEntry[];
  externalRootPath: string;
  planMutationSequence: number;
  runId: string;
  schemaVersion: 1;
  startedAt: string;
}

export interface ReconcileJournalEntry {
  completedAt: null | string;
  message: null | string;
  notePath: string;
  outcome: 'failure' | 'success';
  sourcePath: string;
  startedAt: string;
  targetPath: string;
  uuid: string;
}

interface MoveEvidence {
  checkMove?: (row: ReconcileMoveRow, markers: readonly string[]) => Promise<void>;
  configuredRoot?: () => string;
  ignorePatterns?: readonly string[];
  observedMarkers?: ObserveMarkers;
  onSkippedMove?: (row: ReconcileMoveRow, message: string) => void;
}

/** A verified binding conflict can invalidate one approval without failing the run. */
export class BindingConflictError extends Error {}

/** Recheck remembered copies and overlaps. At confirmation, inspect both paths before indexing conflicts. */
export async function checkReconcileLocations(
  plan: ReconcilePlan,
  locations: {
    indexedForWrites: (root: string) => (uuid: string, path: string) => string[];
    known: (root: string, uuid: string) => string[];
    observedMarkers: ObserveMarkers;
  },
  ignorePatterns: readonly string[],
  currentOwners: Iterable<string>,
  stage: 'confirmation' | 'preview' = 'preview'
): Promise<ReconcilePlan> {
  if (!plan.rows.some((row) => row.kind === 'move')) {
    return plan;
  }
  const root = plan.externalRootPath;
  const matcher = buildExternalRootIgnoreMatcher(root, ignorePatterns);
  const blockers = new Map<string, string>();
  const observed: { folderPath: string; uuid: string }[] = [];
  const evidence: MoveEvidence = {
    ignorePatterns,
    observedMarkers: (_root, markers) => {
      observed.push(...markers);
    }
  };
  for (const row of plan.rows) {
    if (row.kind !== 'move') {
      continue;
    }
    if (matcher.errors.length || matcher.ignoresAbsoluteDirectoryPath(row.sourcePath) || matcher.ignoresAbsoluteDirectoryPath(row.targetPath)) {
      blockers.set(row.uuid, 'External exclusions are invalid or now exclude the source or destination. Run reconcile again.');
    } else if (stage === 'confirmation') {
      try {
        await assertSafeMovePath(root, row.sourcePath, 'Source', evidence);
        await assertSafeMovePath(root, row.targetPath, 'Target', evidence);
      } catch (error: unknown) {
        blockers.set(row.uuid, `Could not verify the move: ${String(error)}`);
      }
    }
  }
  // Either path can contain a newly synced copy of another row's UUID, even an earlier row.
  locations.observedMarkers(root, observed);
  const known = locations.indexedForWrites(root);
  const report = locations.observedMarkers.bind(locations);
  const reserved = reservedUuids(plan, currentOwners);
  const shared = new Set<string>();
  const seen = new Set<string>();
  for (const uuid of reserved) {
    for (const folder of locations.known(root, uuid)) {
      if (seen.has(folder)) {
        shared.add(folder);
      }
      seen.add(folder);
    }
  }
  for (const row of plan.rows) {
    if (row.kind !== 'move' || blockers.has(row.uuid)) {
      continue;
    }
    const { sourcePath, targetPath, uuid } = row;
    try {
      if (shared.has(sourcePath)) {
        await assertNoSymlinkInMovePath(root, sourcePath);
        await assertMarkerMatches(root, sourcePath, uuid, reserved, locations);
      }
      const conflicts = await findKnownMarkerConflicts(root, sourcePath, uuid, known(uuid, sourcePath), undefined, report);
      conflicts.push(...await findKnownMarkerConflicts(root, targetPath, uuid, known('', targetPath), undefined, report));
      if (conflicts.length) {
        blockers.set(uuid, `Known marker locations conflict with this move: ${conflicts.join(', ')}.`);
      }
    } catch (error: unknown) {
      blockers.set(uuid, `Could not verify a known marker location: ${String(error)}`);
    }
  }
  return blockReconcileLocations(plan, blockers);
}

export async function executeReconcilePlan(
  input: {
    currentOwners?: Iterable<string>;
    journalRootPath: string;
    plan: ReconcilePlan;
  } & MoveEvidence
): Promise<ReconcileExecutionResult> {
  const runId = randomUUID();
  const journalPath = path.join(input.journalRootPath, `${runId}.json`);
  const journal: ReconcileJournal = {
    completedAt: null,
    entries: [],
    externalRootPath: input.plan.externalRootPath,
    planMutationSequence: input.plan.mutationSequence,
    runId,
    schemaVersion: 1,
    startedAt: new Date().toISOString()
  };

  await mkdir(input.journalRootPath, { recursive: true });
  await writeJournal(journalPath, journal);

  const reserved = reservedUuids(input.plan, input.currentOwners);
  let succeeded = true;
  for (const row of input.plan.rows) {
    if (row.kind !== 'move') {
      continue;
    }

    // Persist the exact intent before a rename can succeed or be interrupted.
    const index = journal.entries.length;
    journal.entries.push({
      completedAt: null,
      message: 'Move pending or interrupted. Inspect both paths before retrying.',
      notePath: row.notePath,
      outcome: 'failure',
      sourcePath: row.sourcePath,
      startedAt: new Date().toISOString(),
      targetPath: row.targetPath,
      uuid: row.uuid
    });
    await writeJournal(journalPath, journal);
    const entry = await executeMove(input.plan.externalRootPath, row, reserved, input);
    if (!entry) {
      // A stale row was skipped before attempting a move.
      journal.entries.pop();
      continue;
    }
    journal.entries[index] = entry;
    await writeJournal(journalPath, journal);
    if (entry.outcome === 'failure') {
      succeeded = false;
      break;
    }
  }

  journal.completedAt = new Date().toISOString();
  await writeJournal(journalPath, journal);

  return {
    journal,
    journalPath,
    succeeded
  };
}

async function assertMarkerMatches(
  root: string,
  folderPath: string,
  uuid: string,
  reserved: ReadonlySet<string>,
  evidence: MoveEvidence
): Promise<void> {
  const { malformedMarker, markerConflict, uuids } = await inspectFolderMarkers(folderPath, { rejectNonFileMarkers: true });
  // A rename carries every marker, including UUIDs with no current vault owner (ADR-0025).
  evidence.observedMarkers?.(root, uuids.map((id) => ({ folderPath, uuid: id })));
  if (malformedMarker) {
    throw new Error(`Marker at ${malformedMarker.markerPath} is malformed: ${malformedMarker.message}`);
  }
  if (markerConflict) {
    throw new Error(`Marker conflict at ${folderPath}: ${markerConflict.message}`);
  }
  for (const other of uuids) {
    if (other !== uuid && reserved.has(other)) {
      throw new Error(`Moving this source would also move the binding for UUID ${other}.`);
    }
  }
  if (uuids.includes(uuid)) {
    return;
  }

  const detail = uuids.length ? ` Found marker UUID(s): ${uuids.join(', ')}.` : '';
  throw new Error(`Expected marker UUID ${uuid} was not found in ${folderPath}.${detail}`);
}

async function assertNoSymlinkInMovePath(externalRootPath: string, candidatePath: string): Promise<void> {
  const relativePath = path.relative(externalRootPath, candidatePath);
  const segments = relativePath.split(path.sep).filter((segment) => segment.length > 0);
  let currentPath = externalRootPath;

  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    const stat = await tryLstat(currentPath);
    if (!stat) {
      return;
    }

    if (stat.isSymbolicLink()) {
      throw new Error(`Reconcile move path crosses a symbolic link or reparse point: ${currentPath}`);
    }
  }
}

/** Reuse Setup's strict marker and link checks on both sides of a rename. */
async function assertSafeMovePath(root: string, folder: string, side: 'Source' | 'Target', evidence: MoveEvidence): Promise<string[]> {
  const inspection = await inspectSetupTarget({ externalRootPath: root, ignorePatterns: evidence.ignorePatterns ?? [], targetPath: folder });
  if (inspection.externalRootPath !== root) {
    throw new Error('External root changed. Run reconcile again.');
  }
  evidence.observedMarkers?.(root, inspection.observedMarkers ?? []);
  if (inspection.errors.length || inspection.skippedDirectories.length || inspection.targetIgnored) {
    throw new Error(inspection.errors[0] ?? `${side} folder is unchecked: ${inspection.skippedDirectories[0] ?? folder}`);
  }
  if (inspection.ancestorMarkerPaths[0]) {
    throw new Error(`${side} is inside an existing bound folder: ${inspection.ancestorMarkerPaths[0]}`);
  }
  if (inspection.descendantMarkerPaths[0]) {
    throw new Error(`${side} contains a descendant bound folder: ${inspection.descendantMarkerPaths[0]}`);
  }
  if (side === 'Target' && inspection.targetKind !== 'missing') {
    throw new Error(`Target path already exists: ${folder}`);
  }
  return inspection.targetMarkerUuids;
}

async function executeMove(
  externalRootPath: string,
  row: ReconcileMoveRow,
  reserved: ReadonlySet<string>,
  evidence: MoveEvidence
): Promise<null | ReconcileJournalEntry> {
  const entry: ReconcileJournalEntry = {
    completedAt: null,
    message: null,
    notePath: row.notePath,
    outcome: 'failure',
    sourcePath: row.sourcePath,
    startedAt: new Date().toISOString(),
    targetPath: row.targetPath,
    uuid: row.uuid
  };

  try {
    assertPathIsWithinRoot(externalRootPath, row.sourcePath);
    assertPathIsWithinRoot(externalRootPath, row.targetPath);
    const markers = await assertSafeMovePath(externalRootPath, row.sourcePath, 'Source', evidence);
    // Only a stale approval can skip a row. Filesystem failures still stop the run.
    try {
      await evidence.checkMove?.(row, markers);
    } catch (error: unknown) {
      if (!(error instanceof BindingConflictError) || !evidence.onSkippedMove) {
        throw error;
      }
      evidence.onSkippedMove(row, error.message);
      return null;
    }
    await assertNoSymlinkInMovePath(externalRootPath, row.sourcePath);
    await assertSafeMovePath(externalRootPath, row.targetPath, 'Target', evidence);
    await assertMarkerMatches(externalRootPath, row.sourcePath, row.uuid, reserved, evidence);
    if (evidence.configuredRoot && await resolveExternalRootPath(evidence.configuredRoot()) !== externalRootPath) {
      throw new Error('External root changed. Run reconcile again.');
    }
    await mkdir(path.dirname(row.targetPath), { recursive: true });
    if (await tryLstat(row.targetPath)) {
      throw new Error(`Target path already exists: ${row.targetPath}`);
    }
    await rename(row.sourcePath, row.targetPath);
    await assertMarkerMatches(externalRootPath, row.targetPath, row.uuid, reserved, evidence);
    entry.outcome = 'success';
  } catch (error: unknown) {
    entry.message = error instanceof Error ? error.message : 'Unknown reconcile move failure.';
  } finally {
    entry.completedAt = new Date().toISOString();
  }

  return entry;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'ENOENT'
  );
}

/** Protect both approved bindings and notes synced since the preview. */
function reservedUuids(plan: ReconcilePlan, currentOwners?: Iterable<string>): Set<string> {
  const reserved = new Set(currentOwners);
  for (const row of plan.rows) {
    if (row.kind !== 'orphan') {
      reserved.add(row.uuid);
    }
  }
  return reserved;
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

async function writeJournal(journalPath: string, journal: ReconcileJournal): Promise<void> {
  await writeFile(journalPath, `${JSON.stringify(journal, null, JSON_INDENT)}\n`, 'utf8');
}
