import type { WorkspaceLeaf } from 'obsidian';

import {
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { AuditScanOptions } from '../storage/auditScan.ts';
import type { LeafReportHost } from '../ui/leafReportView.ts';

import { auditFixture } from '../../test/support/auditFixture.ts';
import { scanAdoptionAudit } from '../storage/auditScan.ts';
import { scanExternalRoot } from '../storage/scanExternalRoot.ts';
import { mountLeafReport } from '../ui/leafReportView.ts';
import { ExternalScanCoordinator } from './ExternalScanCoordinator.ts';
import { LeafReportTab } from './LeafReportTab.ts';

vi.mock('../storage/auditScan.ts', () => ({ scanAdoptionAudit: vi.fn() }));
vi.mock('../ui/leafReportView.ts', () => ({ mountLeafReport: vi.fn() }));

const snapshot = auditFixture(2);
const observed = vi.fn();
const busy = vi.fn();
const status = vi.fn();
const update = vi.fn();
const hosts: LeafReportHost[] = [];

function tab(scans: ExternalScanCoordinator): LeafReportTab {
  const view = new LeafReportTab({} as WorkspaceLeaf, {
    externalRoot: (): string => snapshot.externalRoot,
    mutationState: (): import('../ui/auditSession.ts').AuditMutationState => ({ active: false, activity: 0, sequence: 0 }),
    observed,
    scans
  });
  Object.assign(view, {
    app: { vault: { adapter: { getBasePath: () => snapshot.vaultRoot } } },
    contentEl: { replaceChildren: vi.fn() }
  });
  return view;
}

describe('shared scans across external folder status tabs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hosts.length = 0;
    vi.mocked(mountLeafReport).mockImplementation((_container, host) => {
      hosts.push(host);
      return { adopted: vi.fn(), dispose: vi.fn(), scanFailure: vi.fn(), status, update };
    });
    vi.mocked(scanAdoptionAudit).mockImplementation(async (_vault, _external, options) => ({
      ...snapshot,
      statusScanMode: options?.statusScanMode ?? 'filtered'
    }));
  });

  it('rejects other tabs and Open without queuing them, and lets the busy notice cancel the active tab', async () => {
    const scans = new ExternalScanCoordinator(busy);
    const reading = Promise.withResolvers<undefined>();
    const first = tab(scans);
    const second = tab(scans);
    vi.mocked(scanAdoptionAudit).mockImplementationOnce(async (_vault, _external, options) => {
      options?.onProgress?.({ directories: 12, markers: 0, notes: 5 });
      await reading.promise;
      return snapshot;
    });
    const opened = first.onOpen();
    expect(scans.active?.message).toContain('12 folders checked');
    await second.onOpen();
    expect(busy).toHaveBeenCalledWith(scans.active);
    expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/12 folders.*Try again/u), false, 'scan');
    await second.refreshAfterRepair();
    const openScan = vi.fn(async () => scanExternalRoot(snapshot.externalRoot));
    await expect(scans.run('Open', openScan)).rejects.toThrow('External folder status');
    scans.active?.cancel?.();
    await hosts[1]?.refresh?.();
    reading.resolve(undefined);
    await opened;
    expect(scanAdoptionAudit).toHaveBeenCalledTimes(1);
    expect(openScan).not.toHaveBeenCalled();
    expect(status).toHaveBeenLastCalledWith(expect.stringContaining('cancelled'), false, 'scan');
    expect(update).not.toHaveBeenCalled();
    expect(observed).not.toHaveBeenCalled();
    await hosts[1]?.refresh?.();
    second.shutdown();
    expect(observed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ externalRoot: snapshot.externalRoot }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('defers only required repair refreshes, retaining stale evidence and the original mode across tabs', async () => {
    const scans = new ExternalScanCoordinator(busy);
    let concurrent = 0;
    let peak = 0;
    async function track<T>(traverse: () => Promise<T>): Promise<T> {
      concurrent++;
      peak = Math.max(peak, concurrent);
      try {
        return await traverse();
      } finally {
        concurrent--;
      }
    }
    vi.mocked(scanAdoptionAudit).mockImplementation(async (_vault, _external, options) =>
      track(async () => ({ ...snapshot, statusScanMode: options?.statusScanMode ?? 'filtered' }))
    );
    const first = tab(scans);
    const second = tab(scans);
    await first.onOpen();
    await second.onOpen();
    await hosts[1]?.rescanUnfiltered?.();
    const pending = Promise.withResolvers<[]>();
    const search = scans.run('Open', async (control) =>
      track(async () =>
        scanExternalRoot(snapshot.externalRoot, {
          ...control,
          fileSystem: {
            readDirectoryEntries: async () => pending.promise,
            readMarkerFile: async () => '',
            resolveRealPath: async () => snapshot.externalRoot
          }
        })
      ));
    await hosts[0]?.rescanUnfiltered?.();
    expect(busy).toHaveBeenCalledTimes(1);
    await first.refreshAfterRepair();
    await first.refreshAfterRepair();
    await second.refreshAfterRepair();
    expect(status).toHaveBeenLastCalledWith(expect.stringMatching(/stale.*Open/u), false, 'scan');
    expect(scanAdoptionAudit).toHaveBeenCalledTimes(3);
    expect(busy).toHaveBeenCalledTimes(1);
    pending.resolve([]);
    await search;
    await vi.waitFor(() => {
      expect(observed).toHaveBeenCalledTimes(5);
    });
    const modes = vi.mocked(scanAdoptionAudit).mock.calls.map(([, , options]) => options?.statusScanMode);
    expect(modes).toEqual(['filtered', 'filtered', 'unfiltered', 'filtered', 'unfiltered']);
    expect(peak).toBe(1);
    expect(concurrent).toBe(0);
  });

  it('never refreshes a disposed tab or publishes results from its interrupted read', async () => {
    const scans = new ExternalScanCoordinator();
    const first = tab(scans);
    const pending = Promise.withResolvers<undefined>();
    let scanOptions: AuditScanOptions | undefined;
    vi.mocked(scanAdoptionAudit).mockImplementationOnce(async (_vault, _external, options) => {
      scanOptions = options;
      await pending.promise;
      return snapshot;
    });
    const opened = first.onOpen();
    await first.refreshAfterRepair();
    first.shutdown();
    expect(scanOptions?.signal?.aborted).toBe(true);
    pending.resolve(undefined);
    await opened;
    expect(scans.active).toBeUndefined();
    expect(scanAdoptionAudit).toHaveBeenCalledTimes(1);
    expect(observed).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
