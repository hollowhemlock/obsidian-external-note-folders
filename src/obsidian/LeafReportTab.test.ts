import type {
  App,
  WorkspaceLeaf
} from 'obsidian';

import path from 'node:path';
import {
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { AuditScanOptions } from '../storage/auditScan.ts';
import type { LeafReportHost } from '../ui/leafReportView.ts';
import type { LeafReportTabOptions } from './LeafReportTab.ts';

import { auditFixture } from '../../test/support/auditFixture.ts';
import { scanAdoptionAudit } from '../storage/auditScan.ts';
import { resolveExternalRootPath } from '../storage/boundExternalFolder.ts';
import { scanExternalRoot } from '../storage/scanExternalRoot.ts';
import { mountLeafReport } from '../ui/leafReportView.ts';
import { ExternalScanCoordinator } from './ExternalScanCoordinator.ts';
import { FolderLocations } from './FolderLocations.ts';
import { LeafReportTab } from './LeafReportTab.ts';

vi.mock('../storage/auditScan.ts', () => ({ scanAdoptionAudit: vi.fn() }));
vi.mock('../storage/boundExternalFolder.ts', () => ({ resolveExternalRootPath: vi.fn() }));
vi.mock('../ui/leafReportView.ts', () => ({ mountLeafReport: vi.fn() }));

const snapshot = auditFixture(2);
const observed = vi.fn<NonNullable<LeafReportTabOptions['observed']>>();
const mutationState = vi.fn<LeafReportTabOptions['mutationState']>();
const busy = vi.fn();
const status = vi.fn();
const update = vi.fn();
const hosts: LeafReportHost[] = [];

function tab(
  scans: ExternalScanCoordinator,
  inspectBinding?: LeafReportTabOptions['inspectBinding'],
  observe: NonNullable<LeafReportTabOptions['observed']> = observed
): LeafReportTab {
  const view = new LeafReportTab({} as WorkspaceLeaf, {
    ...(inspectBinding ? { inspectBinding } : {}),
    externalRoot: (): string => snapshot.externalRoot,
    mutationState,
    observed: observe,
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
    mutationState.mockReturnValue({ active: false, activity: 0, sequence: 0 });
    vi.mocked(resolveExternalRootPath).mockResolvedValue(snapshot.externalRoot);
    vi.mocked(mountLeafReport).mockImplementation((_container, host) => {
      hosts.push(host);
      return { adopted: vi.fn(), dispose: vi.fn(), scanFailure: vi.fn(), status, update };
    });
    vi.mocked(scanAdoptionAudit).mockImplementation(async (_vault, _external, options) => ({
      ...snapshot,
      statusScanMode: options?.statusScanMode ?? 'filtered'
    }));
  });

  it('routes binding inspection through the original resolved root and excludes browsing the root as a binding', async () => {
    const root = path.resolve('physical-root');
    vi.mocked(resolveExternalRootPath).mockResolvedValueOnce(root);
    const inspect = vi.fn<NonNullable<LeafReportTabOptions['inspectBinding']>>();
    const view = tab(new ExternalScanCoordinator(), inspect);
    await view.onOpen();
    expect(observed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ externalRoot: snapshot.externalRoot }), root);
    const notes = [{ notePath: 'Folder.md', uuid: '11111111-1111-4111-8111-111111111111' }];
    const open = hosts[0]!.inspectBinding!;
    await open(path.join(snapshot.externalRoot, 'Moved'), notes);
    expect(inspect).toHaveBeenCalledExactlyOnceWith(root, path.join(root, 'Moved'), notes);
    await expect(open(snapshot.externalRoot, notes)).rejects.toThrow('escapes');
    await expect(open(path.resolve('elsewhere'), notes)).rejects.toThrow('escapes');
    view.shutdown();
    await expect(open(path.join(snapshot.externalRoot, 'Moved'), notes)).rejects.toThrow('Refresh');
    expect(inspect).toHaveBeenCalledOnce();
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
    await vi.waitFor(() => {
      expect(scans.active?.message).toContain('12 folders checked');
    });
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
    expect(observed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ externalRoot: snapshot.externalRoot }), snapshot.externalRoot);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('keeps a cancelled Status update out of Open and repair locations after a restart (ADR-0025)', async () => {
    const store = new Map<string, unknown>();
    const app = {
      loadLocalStorage: (key: string): unknown => store.get(key),
      saveLocalStorage: (key: string, value: unknown): void => {
        store.set(key, value);
      }
    } as unknown as App;
    const locations = new FolderLocations(app);
    const root = path.resolve('physical-root');
    const uuid = '11111111-1111-4111-8111-111111111111';
    const original = path.join(root, 'Original');
    const next = structuredClone(snapshot);
    next.external.bindings.set(uuid, next.folders[0]!);
    locations.checked(root, uuid, original, true);
    vi.mocked(resolveExternalRootPath).mockResolvedValue(root);
    const view = tab(new ExternalScanCoordinator(), vi.fn(), (scan, physicalRoot) => {
      locations.observed(scan.external, physicalRoot);
    });
    await view.onOpen();
    vi.mocked(scanAdoptionAudit).mockResolvedValueOnce(next);
    update.mockImplementationOnce(async () => {
      hosts[0]!.cancel!();
    });
    await hosts[0]!.rescanUnfiltered!();
    expect(status).toHaveBeenLastCalledWith('Scan cancelled. Previous results retained.', false, 'scan');
    expect(locations.known(root, uuid)).toEqual([original]);
    expect(locations.known(snapshot.externalRoot, uuid)).toEqual([]);
    expect(new FolderLocations(app).knownForWrite(root, uuid, path.join(root, 'Target'))).toEqual([original]);
    vi.mocked(scanAdoptionAudit).mockResolvedValueOnce(next);
    await hosts[0]!.rescanUnfiltered!();
    expect(new FolderLocations(app).known(root, uuid)).toEqual([original, path.join(root, 'folder-0')]);
    view.shutdown();
  });

  it('discards a cancelled scan while resolving the device root', async () => {
    const root = Promise.withResolvers<string>();
    vi.mocked(resolveExternalRootPath).mockReturnValueOnce(root.promise);
    const view = tab(new ExternalScanCoordinator(), vi.fn());
    const opening = view.onOpen();
    hosts[0]!.cancel!();
    root.resolve(snapshot.externalRoot);
    await opening;
    expect(scanAdoptionAudit).not.toHaveBeenCalled();
    expect(observed).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    view.shutdown();
  });

  it('retains a superseded scan under its own resolved root while keeping the previous report', async () => {
    const firstRoot = path.resolve('first-root');
    const nextRoot = path.resolve('next-root');
    vi.mocked(resolveExternalRootPath).mockResolvedValueOnce(firstRoot).mockResolvedValueOnce(nextRoot);
    const inspect = vi.fn<NonNullable<LeafReportTabOptions['inspectBinding']>>();
    const view = tab(new ExternalScanCoordinator(), inspect);
    await view.onOpen();
    const next = structuredClone(snapshot);
    const notes = [{ notePath: 'Folder.md', uuid: '11111111-1111-4111-8111-111111111111' }];
    next.external.bindings.set(notes[0]!.uuid, next.folders[0]!);
    vi.mocked(scanAdoptionAudit).mockImplementationOnce(async () => {
      mutationState.mockReturnValue({ active: false, activity: 1, sequence: 1 });
      return next;
    });
    await hosts[0]!.rescanUnfiltered!();
    expect(observed).toHaveBeenLastCalledWith(next, nextRoot);
    expect(update).toHaveBeenCalledOnce();
    await hosts[0]!.inspectBinding!(snapshot.folders[0]!, notes);
    expect(inspect).toHaveBeenCalledExactlyOnceWith(firstRoot, path.join(firstRoot, 'folder-0'), notes);
    view.shutdown();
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
    await vi.waitFor(() => {
      expect(scanOptions?.signal).toBeDefined();
    });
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
