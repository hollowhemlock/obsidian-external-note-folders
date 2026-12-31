import type { AuditSnapshot } from '../core/auditTypes.ts';
import type { LeafReportModel } from '../core/leafQuery.ts';
import type { VerifiedBindingChange } from '../core/verifiedBindingChange.ts';
import type { AuditScanOptions } from '../storage/auditScan.ts';
import type {
  ScanContext,
  ScanFailure
} from './scanFailure.ts';

import { normalizeExternalRootIgnorePatterns } from '../core/externalRootIgnore.ts';
import { scanProblemSummary } from '../core/scanCoveragePresentation.ts';
import { mergeVerifiedEvidence } from '../core/verifiedBindingChange.ts';
import { createScanFailure } from './scanFailure.ts';

const PROGRESS_INTERVAL_MS = 100;

export interface AuditMutationState {
  active: boolean;
  activity: number;
  sequence: number;
}
export interface AuditSessionHost {
  actionStatus?: (message: string, busy: boolean) => void;
  analyze: (snapshot: AuditSnapshot, signal: AbortSignal) => Promise<LeafReportModel>;
  busyScan?: (notify: boolean) => { message: string; settled: Promise<void> } | undefined;
  configuration?: () => { ignorePatterns: string[]; templatePatterns: string[] };
  mutationState: () => AuditMutationState;
  observed?: (snapshot: AuditSnapshot) => void;
  scan: (options: AuditScanOptions) => Promise<AuditSnapshot>;
  scanContext?: () => ScanContext;
  scanFailure?: (failure: null | ScanFailure) => void;
  status: (message: string, busy: boolean) => void;
  update: (model: LeafReportModel, signal: AbortSignal) => Promise<void>;
}

export class AuditSession {
  public failure: null | ScanFailure = null;
  public model: LeafReportModel | undefined;
  public originalModel: LeafReportModel | undefined;
  /** Original completed scan, reserved for forensic exports. */
  public snapshot: AuditSnapshot | undefined;
  public workingSnapshot: AuditSnapshot | undefined;
  private applying = false;
  private readonly completed = new Set<string>();
  private controller: AbortController | undefined;
  private disposed = false;
  private mutationRevision = -1;
  private pendingRefresh: import('../core/auditTypes.ts').StatusScanMode | undefined;
  private revision = 0;
  private scanning = false;
  private scope: ({ configuration: string | undefined } & ScanContext) | undefined;
  private updates: Promise<void> = Promise.resolve();
  private waitingForScan: Promise<void> | undefined;

  public constructor(private readonly host: AuditSessionHost) {
  }

  public applyVerified(change: VerifiedBindingChange): Promise<void> {
    const apply = async (): Promise<void> => {
      if (this.disposed || this.completed.has(change.operationId) || change.mutationRevision < this.mutationRevision) {
        return;
      }
      const baseline = this.workingSnapshot;
      const previous = this.model;
      if (!baseline || !previous) {
        throw new Error('No usable report baseline; refresh the report.');
      }
      this.assertCompatible(change, baseline);
      if (this.scanning) {
        this.controller?.abort();
      }
      const evidence = mergeVerifiedEvidence(baseline, change);
      const control = new AbortController();
      const analyzed = await this.host.analyze(evidence, control.signal);
      if (this.isDisposed()) {
        return;
      }
      const model = {
        ...analyzed,
        mutationWarning: previous.mutationWarning,
        revision: this.revision + 1,
        stale: this.model?.stale ?? false,
        verifiedChanges: [...(previous.verifiedChanges ?? []), {
          folders: change.affectedFolders,
          operationId: change.operationId,
          verifiedAt: change.verifiedAt
        }]
      };
      await this.host.update(model, control.signal);
      if (this.isDisposed()) {
        return;
      }
      this.workingSnapshot = evidence;
      this.model = model;
      this.revision++;
      this.mutationRevision = change.mutationRevision;
      this.completed.add(change.operationId);
      this.host.status('Adoption verified. Current binding evidence updated; original scan scope retained.', false);
    };
    const next = this.updates.then(async () => {
      this.applying = true;
      try {
        await apply();
      } finally {
        this.applying = false;
        await this.flushPendingRefresh();
      }
    });
    this.updates = next.catch(() => undefined);
    return next;
  }

  public cancel(): void {
    this.controller?.abort();
  }

  public dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  public async refresh(statusScanMode: import('../core/auditTypes.ts').StatusScanMode = 'filtered'): Promise<void> {
    if (!this.canScan()) {
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    const before = this.host.mutationState();
    const configuration = configurationKey(this.host.configuration?.());
    const startedRevision = this.revision;
    this.scanning = true;
    let lastProgress = 0;
    let context: ScanContext = {};
    this.scanStatus('Scanning physical roots…', true);
    try {
      context = this.host.scanContext?.() ?? {};
      const scope = { ...context, configuration };
      if (!this.model) {
        this.scope = scope;
      }
      const snapshot = await this.host.scan({
        onProgress: (counts) => {
          if (this.disposed || performance.now() - lastProgress < PROGRESS_INTERVAL_MS) {
            return;
          }
          lastProgress = performance.now();
          this.scanStatus(
            `Scanning: ${counts.directories.toLocaleString()} folders · ${counts.notes.toLocaleString()} notes · ${counts.markers.toLocaleString()} markers`,
            true
          );
        },
        signal: controller.signal,
        statusScanMode
      });
      controller.signal.throwIfAborted();
      assertReadableRoots(snapshot);
      this.scanStatus('Analyzing leaf folders…', true);
      const model = await this.host.analyze(snapshot, controller.signal);
      controller.signal.throwIfAborted();
      const after = this.host.mutationState();
      model.mutationWarning = mutationOverlaps(before, after);
      if (this.disposed || this.pendingRefresh) {
        return;
      }
      const superseded = this.scanSuperseded(startedRevision, model);
      if (!superseded) {
        await this.host.update(model, controller.signal);
      }
      // A superseded scan can still reveal a duplicate. Publish synchronously after the last cancellable step.
      controller.signal.throwIfAborted();
      this.host.observed?.(snapshot);
      if (superseded) {
        this.scanStatus('Scan superseded by a mutation. Verified working results retained.', false);
        return;
      }
      if (startedRevision !== this.revision) {
        return;
      }
      this.scope = scope;
      this.snapshot = snapshot;
      this.workingSnapshot = snapshot;
      this.originalModel = model;
      this.model = model;
      this.revision++;
      this.mutationRevision = after.sequence;
      this.completed.clear();
      this.setFailure(null);
      this.host.status(
        scanProblemSummary(snapshot.issues)
          ? 'Scan complete with warnings. See Scan details for scan problems.'
          : 'Scan complete. Results describe the recorded scan time.',
        false
      );
    } catch (error: unknown) {
      if (!this.isDisposed()) {
        const cancelled = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');
        this.setFailure(cancelled ? null : createScanFailure(error, context, statusScanMode, !!this.snapshot));
        this.scanStatus(scanAttemptStatus(cancelled, !!this.snapshot, startedRevision !== this.revision), false);
      }
    } finally {
      this.scanning = false;
      if (this.controller === controller) {
        this.controller = undefined;
      }
      await this.flushPendingRefresh();
    }
  }

  /** Coalesce a required refresh after active scans or exports finish. */
  public async refreshAfterMutation(statusScanMode: import('../core/auditTypes.ts').StatusScanMode): Promise<void> {
    if (this.disposed || (!this.model && !this.scanning)) {
      return;
    }
    if (this.model) {
      this.model = { ...this.model, stale: true };
    }
    this.pendingRefresh = statusScanMode;
    if (this.controller) {
      this.scanStatus('Waiting to refresh after the current operation.', true);
      if (this.scanning) {
        this.controller.abort();
      }
    }
    await this.flushPendingRefresh();
  }

  public async runExport(
    operation: (snapshot: AuditSnapshot, model: LeafReportModel, signal: AbortSignal) => Promise<null | string>,
    original = false
  ): Promise<void> {
    if (!this.snapshot || !this.model || this.controller || this.disposed) {
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.exportStatus('Preparing export…', true);
    try {
      const directory = await operation(
        original ? this.snapshot : this.workingSnapshot ?? this.snapshot,
        original ? this.originalModel ?? this.model : this.model,
        controller.signal
      );
      controller.signal.throwIfAborted();
      if (!this.isDisposed()) {
        this.exportStatus(directory ? `Exported to ${directory}` : 'Export cancelled.', false);
      }
    } catch (error: unknown) {
      if (!this.isDisposed()) {
        this.exportStatus(
          controller.signal.aborted ? 'Export cancelled.' : `Export failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
          false
        );
      }
    } finally {
      if (this.controller === controller) {
        this.controller = undefined;
      }
      await this.flushPendingRefresh();
    }
  }

  private assertCompatible(change: VerifiedBindingChange, baseline: AuditSnapshot): void {
    const currentConfiguration = this.host.configuration?.();
    if (
      currentConfiguration && (configurationKey(currentConfiguration) !== this.scope?.configuration
        || configurationKey(currentConfiguration) !== configurationKey({ ignorePatterns: change.ignorePatterns, templatePatterns: change.templatePatterns }))
    ) {
      throw new Error('Report configuration changed; refresh the report.');
    }
    const context = this.host.scanContext?.();
    if (
      (context?.externalRoot && context.externalRoot !== change.externalRoot)
      || (context?.vaultRoot && context.vaultRoot !== change.vaultRoot)
    ) {
      throw new Error('Report roots changed; refresh the report.');
    }
    if (
      JSON.stringify(baseline.templateExclusions?.patterns ?? []) !== JSON.stringify(normalizeExternalRootIgnorePatterns(change.templatePatterns).patterns)
      || (baseline.statusScanMode !== 'unfiltered'
        && JSON.stringify(baseline.external.ignorePatterns) !== JSON.stringify(normalizeExternalRootIgnorePatterns(change.ignorePatterns).patterns))
    ) {
      throw new Error('Report configuration changed; refresh the report.');
    }
  }

  private canScan(): boolean {
    if (this.controller || this.applying || this.isDisposed()) {
      return false;
    }
    const busy = this.host.busyScan?.(true);
    if (busy) {
      this.scanStatus(`${busy.message}. Try again when the scan finishes.`, false);
      return false;
    }
    return true;
  }

  private exportStatus(message: string, busy: boolean): void {
    (this.host.actionStatus ?? this.host.status)(message, busy);
  }

  private async flushPendingRefresh(): Promise<void> {
    if (this.controller || this.applying || this.disposed || !this.pendingRefresh) {
      return;
    }
    // Only a required post-repair refresh may wait for a scan in another tab or command.
    const busy = this.host.busyScan?.(false);
    if (busy) {
      if (this.waitingForScan !== busy.settled) {
        this.waitingForScan = busy.settled;
        this.scanStatus(`Waiting to refresh after ${busy.message}.`, false);
        busy.settled.then(async () => {
          this.waitingForScan = undefined;
          await this.flushPendingRefresh();
        }).catch((error: unknown) => {
          if (!this.disposed) {
            this.host.status(`Results are stale. Refresh failed. ${String(error)}`, false);
          }
        });
      }
      return;
    }
    const mode = this.pendingRefresh;
    this.pendingRefresh = undefined;
    // An unfiltered scan was authorized for the original report's roots and settings only.
    const context = this.host.scanContext?.();
    if (
      context?.externalRoot !== this.scope?.externalRoot || context?.vaultRoot !== this.scope?.vaultRoot
      || configurationKey(this.host.configuration?.()) !== this.scope?.configuration
    ) {
      this.scanStatus('Report roots or settings changed. Refresh manually.', false);
      return;
    }
    await this.refresh(mode);
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private scanStatus(message: string, busy: boolean): void {
    this.host.status(this.model?.stale ? `Results are stale. ${message}` : message, busy);
  }

  private scanSuperseded(startedRevision: number, model: LeafReportModel): boolean {
    return !!this.model && (startedRevision !== this.revision || model.mutationWarning);
  }

  private setFailure(failure: null | ScanFailure): void {
    this.failure = failure;
    this.host.scanFailure?.(failure);
  }
}

function assertReadableRoots(snapshot: AuditSnapshot): void {
  const rootIssue = snapshot.issues.find((issue) => issue.unchecked && (issue.location === snapshot.vaultRoot || issue.location === snapshot.externalRoot));
  if (rootIssue) {
    throw Object.assign(new Error(`A source root could not be inspected. ${rootIssue.reason}`), { path: rootIssue.location });
  }
}

function configurationKey(configuration: { ignorePatterns: string[]; templatePatterns: string[] } | undefined): string | undefined {
  return configuration
    ? JSON.stringify({
      ignorePatterns: normalizeExternalRootIgnorePatterns(configuration.ignorePatterns),
      templatePatterns: normalizeExternalRootIgnorePatterns(configuration.templatePatterns)
    })
    : undefined;
}

function mutationOverlaps(before: AuditMutationState, after: AuditMutationState): boolean {
  return before.active || after.active || before.sequence !== after.sequence || before.activity !== after.activity;
}

function scanAttemptStatus(aborted: boolean, previous: boolean, superseded: boolean): string {
  if (aborted && superseded) {
    return 'Scan superseded by verified binding updates. Working results retained.';
  }
  const retained = previous ? 'Previous results retained.' : 'No completed scan.';
  return aborted ? `Scan cancelled. ${retained}` : `Scan failed. ${retained} See Scan details.`;
}
