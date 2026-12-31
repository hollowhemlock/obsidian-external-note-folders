import path from 'node:path';
import {
  describe,
  expect,
  it,
  vi
} from 'vitest';

import { scanExternalRoot } from '../storage/scanExternalRoot.ts';
import {
  ExternalScanBusyError,
  ExternalScanCoordinator
} from './ExternalScanCoordinator.ts';

describe('external scan reservations', () => {
  it('holds a cancelled search until the pending read drains and never queues a competing command', async () => {
    const busy = vi.fn();
    const scans = new ExternalScanCoordinator(busy);
    const pending = Promise.withResolvers<[]>();
    const started = Promise.withResolvers<undefined>();
    const root = path.resolve('external');
    const search = scans.run('Searching for Alpha', async (control) =>
      scanExternalRoot(root, {
        ...control,
        fileSystem: {
          readDirectoryEntries: async () => {
            started.resolve(undefined);
            return pending.promise;
          },
          readMarkerFile: async () => '',
          resolveRealPath: async () => root
        }
      }), { cancellable: true });
    await started.promise;
    const first = scans.active!;
    const cancel = first.cancel!;
    cancel();
    expect(first.cancel).toBeUndefined();
    const next = vi.fn(async () => 'done');
    await expect(scans.run('Drift report', next)).rejects.toThrow(/Cancelling… Searching for Alpha.*Try again/u);
    expect(busy).toHaveBeenCalledWith(first);
    expect(scans.active).toBe(first);
    pending.resolve([]);
    await expect(search).rejects.toMatchObject({ name: 'AbortError' });
    expect(scans.active).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
    const retry = scans.run('Drift report', next, { cancellable: true });
    cancel();
    await expect(retry).resolves.toBe('done');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('protects verification after the write and releases a failed reservation', async () => {
    const scans = new ExternalScanCoordinator();
    const events: string[] = [];
    const repair = scans.run('Repair', async (control) => {
      events.push('preflight', 'write');
      control.onProgress({ directories: 12, markers: 2, notes: 5 });
      expect(scans.active?.message).toContain('12 folders checked');
      expect(scans.active?.cancel).toBeUndefined();
      await expect(scans.run('Open', async () => events.push('other scan'))).rejects.toThrow(ExternalScanBusyError);
      events.push('verification');
      throw new Error('verification failed');
    });
    await expect(repair).rejects.toThrow('verification failed');
    await scans.run('Retry', async () => events.push('retry'));
    expect(events).toEqual(['preflight', 'write', 'verification', 'retry']);
  });

  it.each(['external cancellation', 'unload'] as const)('suppresses late results after %s', async (reason) => {
    const scans = new ExternalScanCoordinator();
    const controller = new AbortController();
    const pending = Promise.withResolvers<string>();
    const read = scans.run('Open', async () => pending.promise, { cancellable: true, signal: controller.signal });
    if (reason === 'unload') {
      scans.dispose();
    } else {
      controller.abort();
    }
    pending.resolve('late result');
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    expect(scans.active).toBeUndefined();
    if (reason === 'unload') {
      await expect(scans.run('After unload', async () => 'no')).rejects.toMatchObject({ name: 'AbortError' });
    }
  });
});
