import path from 'node:path';
import {
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { AuditSnapshot } from '../core/auditTypes.ts';
import type { VerifiedBindingChange } from '../core/verifiedBindingChange.ts';

import { auditFixture } from '../../test/support/auditFixture.ts';
import { buildLeafReport } from '../core/leafReport.ts';
import { AuditSession } from './auditSession.ts';

function completedChange(snapshot: AuditSnapshot): VerifiedBindingChange {
  const evidence = structuredClone(snapshot);
  const folder = evidence.folders[0]!;
  const uuid = 'd03a808c-92b4-47be-825a-13fa489a11dc';
  const relativePath = `${path.relative(evidence.externalRoot, folder).replaceAll('\\', '/')}.md`;
  evidence.notes = [{ hasExnf: true, notePath: path.join(evidence.vaultRoot, relativePath), relativePath, status: 'valid', uuid, value: uuid }];
  evidence.markers = [{ folderPath: folder, format: 'uuid-named', markerPath: path.join(folder, `${uuid}.exnf`), status: 'valid', uuid }];
  evidence.checkedDirectories = [{ entries: [`${uuid}.exnf`], path: folder }];
  return {
    affectedFolders: [folder],
    evidence,
    externalRoot: evidence.externalRoot,
    ignorePatterns: [],
    mutationRevision: 1,
    newNotePath: relativePath,
    oldNotePath: null,
    operationId: 'first',
    templatePatterns: [],
    uuid,
    vaultRoot: evidence.vaultRoot,
    verifiedAt: '2026-10-08T23:00:00Z'
  };
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- Preserve inferred Vitest mock signatures in this test helper.
function fixture() {
  const snapshot = auditFixture(1);

  const state = { active: false, activity: 0, sequence: 0 };

  const host = {
    actionStatus: vi.fn(),
    analyze: vi.fn(async (input: import('../core/auditTypes.ts').AuditSnapshot) => buildLeafReport(input)),
    mutationState: (): { active: boolean; activity: number; sequence: number } => ({ ...state }),
    scan: vi.fn(async () => snapshot),
    scanContext: (): { externalRoot: string; vaultRoot: string } => ({ externalRoot: snapshot.externalRoot, vaultRoot: snapshot.vaultRoot }),
    scanFailure: vi.fn(),
    status: vi.fn(),
    update: vi.fn(async () => {
      await Promise.resolve();
    })
  };

  return { host, session: new AuditSession(host), snapshot, state };
}

describe('audit tab session', () => {
  it.each(['filtered', 'unfiltered'] as const)('publishes immutable %s revisions with identities, idempotence, and pinned exports', async (mode) => {
    const { host, session, snapshot } = fixture();
    snapshot.statusScanMode = mode;
    await session.refresh(mode);
    const original = session.model;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const exporting = session.runExport(async (captured, model) => {
      await gate;
      expect(captured).toBe(snapshot);
      expect(model).toBe(original);
      expect(model.verifiedChanges).toBeUndefined();
      return null;
    });
    const change = completedChange(snapshot);
    await session.applyVerified(change);
    expect(session.snapshot).toBe(snapshot);
    expect(session.model).not.toBe(original);
    expect(session.model?.finishedAt).toBe(original?.finishedAt);
    expect(session.model?.tree?.find((node) => node.folderPath === change.affectedFolders[0])?.evidence).toMatchObject({ marker: 'present', yaml: 'present' });
    expect(session.workingSnapshot?.statusScanMode).toBe(mode);
    const revision = session.model;
    await session.applyVerified(change);
    expect(session.model).toBe(revision);
    expect(host.scan).toHaveBeenCalledTimes(1);
    finish();
    await exporting;
  });
  it('compares effective scope without rejecting comments in configured exclusions', async () => {
    const { host, snapshot } = fixture();
    const configuration = { ignorePatterns: ['# comment'], templatePatterns: ['# templates'] };
    const session = new AuditSession({ ...host, configuration: (): typeof configuration => configuration });
    await session.refresh();
    await session.applyVerified({
      ...completedChange(snapshot),
      ignorePatterns: configuration.ignorePatterns,
      templatePatterns: configuration.templatePatterns
    });
    expect(session.model?.verifiedChanges).toHaveLength(1);
  });
  it('retains a committed revision after presentation failure and permits a read-only retry', async () => {
    const { host, session, snapshot } = fixture();
    await session.refresh();
    const previous = session.model;
    host.update.mockRejectedValueOnce(new Error('render failed'));
    const change = completedChange(snapshot);
    await expect(session.applyVerified(change)).rejects.toThrow('render failed');
    expect(session.model).toBe(previous);
    expect(session.workingSnapshot).toBe(snapshot);
    await session.applyVerified(change);
    expect(session.model?.verifiedChanges).toHaveLength(1);
    expect(host.scan).toHaveBeenCalledTimes(1);
  });
  it('rejects incompatible configurations and ignores obsolete or disposed completions', async () => {
    const { session, snapshot } = fixture();
    await session.refresh();
    const change = completedChange(snapshot);
    await expect(session.applyVerified({ ...change, externalRoot: 'different' })).rejects.toThrow('roots');
    await expect(session.applyVerified({ ...change, ignorePatterns: ['new'] })).rejects.toThrow('configuration');
    await session.applyVerified(change);
    const previous = session.model;
    await session.applyVerified({ ...change, mutationRevision: 0, operationId: 'late' });
    expect(session.model).toBe(previous);
    session.dispose();
    await session.applyVerified({ ...change, mutationRevision: 2, operationId: 'closed' });
    expect(session.model).toBe(previous);
  });
  it('retains unrelated stale conditions and supersedes a full scan overlapping a verified update', async () => {
    const { host, session, snapshot } = fixture();
    await session.refresh();
    session.model = { ...session.model!, stale: true };
    let finish!: () => void;
    host.scan.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return snapshot;
    });
    const scan = session.refresh();
    await session.applyVerified(completedChange(snapshot));
    const current = session.model;
    finish();
    await scan;
    expect(session.model).toBe(current);
    expect(session.model.stale).toBe(true);
  });
  it.each(['scan', 'export'] as const)('queues repair refresh behind an active %s without publishing pre-repair evidence', async (kind) => {
    const { host, session, snapshot } = fixture();
    await session.refresh('unfiltered');
    let finish: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    if (kind === 'scan') {
      host.scan.mockImplementationOnce(async () => {
        await gate;
        return snapshot;
      });
    }
    let active: Promise<void>;
    if (kind === 'scan') {
      active = session.refresh('unfiltered');
    } else {
      active = session.runExport(async () => {
        await gate;
        return null;
      });
    }
    await session.refreshAfterMutation('unfiltered');
    await session.refreshAfterMutation('unfiltered');
    expect(session.model?.stale).toBe(true);
    finish?.();
    await active;
    expect(host.scan).toHaveBeenCalledTimes(kind === 'scan' ? 3 : 2);
    expect(host.scan).toHaveBeenLastCalledWith(expect.objectContaining({ statusScanMode: 'unfiltered' }));
    expect(host.update).toHaveBeenCalledTimes(2);
    expect(session.model?.stale).not.toBe(true);
  });
  it.each(['failure', 'cancel'] as const)('preserves stale completed evidence when required repair refresh ends in %s', async (outcome) => {
    const { host, session, snapshot } = fixture();
    await session.refresh();
    const previous = session.model;
    host.scan.mockImplementationOnce(async () => {
      if (outcome === 'cancel') {
        session.cancel();
      }
      throw new Error('refresh failed');
    });
    await session.refreshAfterMutation('filtered');
    expect(session.snapshot).toBe(snapshot);
    expect(session.model).toEqual({ ...previous, stale: true });
    expect(previous?.stale).not.toBe(true);
    expect(session.model?.stale).toBe(true);
    expect(host.status).toHaveBeenLastCalledWith(expect.stringContaining('Results are stale.'), false);
  });
  it.each(['external root', 'vault root', 'exclusions', 'templates'])('drops a deferred unfiltered refresh after changing the %s', async (field) => {
    const { host, snapshot } = fixture();
    const context = host.scanContext();
    const configuration = { ignorePatterns: [] as string[], templatePatterns: [] as string[] };
    const gate = Promise.withResolvers<undefined>();
    const busy = { message: 'Searching for Alpha', settled: gate.promise };
    const busyScan = vi.fn(() => undefined as typeof busy | undefined);
    const session = new AuditSession({
      ...host,
      busyScan,
      configuration: (): typeof configuration => configuration,
      scanContext: (): typeof context => ({ ...context })
    });
    snapshot.statusScanMode = 'unfiltered';
    await session.refresh('unfiltered');
    busyScan.mockReturnValue(busy);
    await session.refreshAfterMutation('unfiltered');
    if (field === 'external root') {
      context.externalRoot = path.resolve('new-external');
    } else if (field === 'vault root') {
      context.vaultRoot = path.resolve('new-vault');
    } else if (field === 'exclusions') {
      configuration.ignorePatterns.push('Archive/');
    } else {
      configuration.templatePatterns.push('Templates/');
    }
    busyScan.mockReturnValue(undefined);
    gate.resolve(undefined);
    await gate.promise;
    expect(host.scan).toHaveBeenCalledTimes(1);
    expect(session.snapshot).toBe(snapshot);
    expect(session.model?.stale).toBe(true);
    expect(host.status).toHaveBeenLastCalledWith(expect.stringMatching(/stale.*changed/u), false);
    await session.refresh();
    expect(host.scan).toHaveBeenCalledTimes(2);
    expect(host.scan).toHaveBeenLastCalledWith(expect.objectContaining({ statusScanMode: 'filtered' }));
  });
  it('preserves diagnostics while a competing scan is busy and never retries a declined request', async () => {
    const { host } = fixture();
    const gate = Promise.withResolvers<undefined>();
    const busy = { message: 'Searching for Alpha', settled: gate.promise };
    const busyScan = vi.fn(() => undefined as typeof busy | undefined);
    const observed = vi.fn();
    const session = new AuditSession({ ...host, busyScan, observed });
    host.scan.mockRejectedValueOnce(new Error('Read failed'));
    await session.refresh();
    const failure = session.failure;
    expect(failure?.error).toContain('Read failed');
    busyScan.mockReturnValue(busy);
    await session.refresh('unfiltered');
    await session.refreshAfterMutation('filtered');
    expect(busyScan).toHaveBeenLastCalledWith(true);
    expect(host.status).toHaveBeenLastCalledWith(expect.stringContaining('Searching for Alpha'), false);
    busyScan.mockReturnValue(undefined);
    gate.resolve(undefined);
    await gate.promise;
    expect(session.failure).toBe(failure);
    expect(host.scan).toHaveBeenCalledTimes(1);
    expect(observed).not.toHaveBeenCalled();
  });
  it('retains first-failure diagnostics during retries and clears them only when an attempt finishes', async () => {
    const { host, session, snapshot } = fixture();
    host.scan.mockRejectedValueOnce(Object.assign(new Error('Git diagnostic\nsecond line'), { root: '/broken/repository' }));
    await session.refresh('unfiltered');
    expect(session.failure).toMatchObject({
      affectedPath: '/broken/repository',
      error: 'Git diagnostic\nsecond line',
      externalRoot: snapshot.externalRoot,
      retainedResults: false,
      statusScanMode: 'unfiltered',
      vaultRoot: snapshot.vaultRoot
    });
    expect(host.scanFailure).toHaveBeenLastCalledWith(session.failure);
    expect(session.snapshot).toBeUndefined();
    expect(host.status).toHaveBeenLastCalledWith('Scan failed. No completed scan. See Scan details.', false);
    const failure = session.failure;
    let finish: (() => void) | undefined;
    host.scan.mockImplementationOnce(() =>
      new Promise((resolve) => {
        finish = (): void => {
          resolve(snapshot);
        };
      })
    );
    const pending = session.refresh();
    expect(session.failure).toBe(failure);
    expect(host.scanFailure).toHaveBeenCalledTimes(1);
    finish?.();
    await pending;
    expect(session.failure).toBeNull();
    expect(host.scanFailure).toHaveBeenLastCalledWith(null);
    expect(session.snapshot).toBe(snapshot);
  });

  it('keeps failures separate from snapshot and export state and treats cancellation as non-error', async () => {
    const { host, session, snapshot } = fixture();
    await session.refresh();
    host.scan.mockRejectedValueOnce('diagnostic without an Error object');
    host.scanContext = (): { externalRoot: string; vaultRoot: string } => ({ externalRoot: '/changed-external', vaultRoot: snapshot.vaultRoot });
    await session.refresh();
    const failure = session.failure;
    expect(failure).toMatchObject({ error: 'diagnostic without an Error object', externalRoot: '/changed-external', retainedResults: true });
    expect(session.snapshot).toBe(snapshot);
    await session.runExport(async () => null);
    expect(session.failure).toBe(failure);
    host.scan.mockImplementationOnce(async () => {
      session.cancel();
      throw new Error('cancelled');
    });
    await session.refresh();
    expect(session.failure).toBeNull();
    expect(session.snapshot).toBe(snapshot);
    expect(host.status).toHaveBeenLastCalledWith('Scan cancelled. Previous results retained.', false);
  });
  it('clears a retained Git failure when the parent listing confirms the repository is gone', async () => {
    const { session, snapshot } = fixture();
    snapshot.statusScanMode = 'filtered';
    const location = path.join(snapshot.externalRoot, 'Other');
    snapshot.folders.push(location);
    snapshot.issues.push({ code: 'git-repository-unavailable', kind: 'directory', location, reason: 'Invalid gitfile', scope: 'external', unchecked: true });
    await session.refresh();
    const change = completedChange(snapshot);
    change.evidence.issues = [];
    change.evidence.statusScanMode = 'unfiltered';
    change.evidence.checkedDirectories!.push({ entries: ['.git'], path: location });
    await session.applyVerified(change);
    expect(session.workingSnapshot?.issues).toEqual(snapshot.issues);

    const next = structuredClone(change);
    next.operationId = 'second';
    next.evidence.folders = next.evidence.folders.filter((folder) => folder !== location);
    next.evidence.checkedDirectories = [{ entries: ['folder-0'], path: snapshot.externalRoot }];
    await session.applyVerified(next);
    expect(session.workingSnapshot?.issues).toEqual([]);
    expect(session.snapshot?.issues).toHaveLength(1);
  });
  it('publishes a new snapshot with repository warnings after a previous completed scan', async () => {
    const { host, session, snapshot } = fixture();
    await session.refresh();
    const next = {
      ...snapshot,
      issues: [{
        code: 'git-repository-unavailable' as const,
        kind: 'directory' as const,
        location: `${snapshot.externalRoot}/broken`,
        reason: 'Skipped repository: invalid metadata',
        scope: 'external' as const,
        unchecked: true
      }]
    };
    host.scan.mockResolvedValueOnce(next);
    await session.refresh();
    expect(session.snapshot).toBe(next);
    expect(host.update).toHaveBeenCalledTimes(2);
    expect(host.status).toHaveBeenLastCalledWith('Scan complete with warnings. See Scan details for scan problems.', false);
  });
  it.each(['directory', 'note', 'marker', 'link'] as const)('distinguishes unexpected %s failures from intentional skips', async (kind) => {
    const { host, session, snapshot } = fixture();
    snapshot.issues.push({ kind, location: `${snapshot.externalRoot}/item`, reason: 'Unchecked', unchecked: true });
    await session.refresh();
    expect(host.status).toHaveBeenLastCalledWith(
      kind === 'link' ? 'Scan complete. Results describe the recorded scan time.' : 'Scan complete with warnings. See Scan details for scan problems.',
      false
    );
  });
  it('defaults to filtered scans, preserves successful mode on failure, and discloses an empty first failure', async () => {
    const { host, session, snapshot } = fixture();
    host.scan.mockRejectedValueOnce(new Error('Git filtering failed'));
    await session.refresh();
    expect(host.status).toHaveBeenLastCalledWith(expect.stringContaining('No completed scan.'), false);
    expect(host.scan).toHaveBeenLastCalledWith(expect.objectContaining({ statusScanMode: 'filtered' }));
    snapshot.statusScanMode = 'unfiltered';
    await session.refresh('unfiltered');
    expect(host.scan).toHaveBeenLastCalledWith(expect.objectContaining({ statusScanMode: 'unfiltered' }));
    const previous = session.snapshot;
    host.scan.mockRejectedValueOnce(new Error('Git filtering failed after partial scanning'));
    await session.refresh();
    expect(session.snapshot).toBe(previous);
    expect(session.snapshot?.statusScanMode).toBe('unfiltered');
    expect(host.update).toHaveBeenCalledTimes(1);
  });

  it('retains the completed snapshot on failed, cancelled and unreadable-root refresh', async () => {
    const { host, session, snapshot } = fixture();

    await session.refresh();

    const previous = session.model;

    host.scan.mockRejectedValueOnce(new Error('Scan unavailable'));

    await session.refresh();

    expect(session.model).toBe(previous);

    expect(host.status).toHaveBeenLastCalledWith(expect.stringContaining('Scan failed'), false);

    host.analyze.mockImplementationOnce(async () => {
      session.cancel();

      return buildLeafReport(snapshot);
    });

    await session.refresh();

    expect(session.model).toBe(previous);

    expect(host.update).toHaveBeenCalledTimes(1);

    snapshot.issues.push({ location: snapshot.externalRoot, reason: 'Permission denied', unchecked: true });

    await session.refresh();

    expect(session.model).toBe(previous);

    expect(session.failure?.error).toContain('source root');
    expect(session.failure?.error).toContain('Permission denied');
    expect(session.failure?.affectedPath).toBe(snapshot.externalRoot);
  });

  it('publishes observations only after cancellable report preparation finishes', async () => {
    const { host, snapshot } = fixture();
    const observed = vi.fn();
    const session = new AuditSession({ ...host, observed });
    const preparing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    host.update.mockImplementationOnce(async () => {
      preparing.resolve(undefined);
      await release.promise;
    });
    const pending = session.refresh('unfiltered');
    await preparing.promise;
    session.cancel();
    release.resolve(undefined);
    await pending;
    expect(observed).not.toHaveBeenCalled();
    expect(session.snapshot).toBeUndefined();
    expect(host.status).toHaveBeenLastCalledWith('Scan cancelled. No completed scan.', false);
    await session.refresh('unfiltered');
    expect(observed).toHaveBeenCalledExactlyOnceWith(snapshot);
  });

  it('keeps positive evidence from a superseded rescan without publishing an obsolete report or cancelled evidence', async () => {
    const { host, snapshot, state } = fixture();
    const observed = vi.fn();
    const session = new AuditSession({ ...host, observed });
    await session.refresh();
    const previous = session.model;
    observed.mockClear();
    const next = structuredClone(snapshot);
    const uuid = 'd03a808c-92b4-47be-825a-13fa489a11dc';
    next.external.bindings.set(uuid, 'Alpha');
    next.external.duplicatePaths.set(uuid, ['Alpha', 'Copy']);
    host.scan.mockImplementationOnce(async () => {
      state.activity++;
      return next;
    });
    await session.refresh('unfiltered');
    expect(session.model).toBe(previous);
    expect(observed).toHaveBeenCalledExactlyOnceWith(next);
    host.scan.mockImplementationOnce(async () => {
      session.cancel();
      return next;
    });
    await session.refresh();
    expect(observed).toHaveBeenCalledOnce();
  });

  it('warns when mutation activity overlaps even if the sequence is unchanged', async () => {
    const { host, session, snapshot, state } = fixture();

    host.scan.mockImplementationOnce(async () => {
      state.activity++;

      return snapshot;
    });

    await session.refresh();

    expect(session.model?.mutationWarning).toBe(true);

    await session.refresh();

    expect(session.model?.mutationWarning).toBe(false);

    state.active = true;
    const previous = session.model;
    await session.refresh();
    expect(session.model).toBe(previous);
    expect(host.status).toHaveBeenLastCalledWith(expect.stringContaining('superseded'), false);
  });

  it('prevents overlapping work and disposes pending scans without publishing', async () => {
    const { host, session, snapshot } = fixture();

    let finish: (() => void) | undefined;

    host.scan.mockImplementationOnce(() =>
      new Promise((resolve) => {
        finish = (): void => {
          resolve(snapshot);
        };
      })
    );

    const pending = session.refresh();

    await session.refresh();

    expect(host.scan).toHaveBeenCalledTimes(1);

    session.dispose();

    finish?.();

    await pending;

    expect(host.update).not.toHaveBeenCalled();
    expect(host.scanFailure).not.toHaveBeenCalled();

    expect(session.snapshot).toBeUndefined();
  });

  it('exports the captured snapshot and retains it when export is cancelled', async () => {
    const { host, session, snapshot } = fixture();

    await session.refresh();

    await session.runExport(async (captured, model, signal) => {
      expect(captured).toBe(snapshot);

      expect(model).toBe(session.model);

      await session.refresh();

      expect(host.scan).toHaveBeenCalledTimes(1);

      session.cancel();

      expect(signal.aborted).toBe(true);

      return null;
    });

    expect(session.snapshot).toBe(snapshot);

    expect(host.actionStatus).toHaveBeenLastCalledWith('Export cancelled.', false);
    expect(host.status).toHaveBeenLastCalledWith('Scan complete. Results describe the recorded scan time.', false);
  });
});
