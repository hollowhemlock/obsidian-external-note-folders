import type {
  App,
  PluginManifest
} from 'obsidian';

import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { AdoptionPlan } from './core/adoptionPlan.ts';
import type { MarkerMigrationPlan } from './core/markerMigrationPlan.ts';
import type { ExternalScanCoordinator } from './obsidian/ExternalScanCoordinator.ts';
import type { GroupAdoptionHost } from './obsidian/GroupAdoptionController.ts';
import type { NavigationUi } from './obsidian/NavigationUi.ts';

import { auditFixture } from '../test/support/auditFixture.ts';
import { buildExactPathAdoptionPlan } from './core/adoptionPlan.ts';
import { buildMarkerMigrationPlan } from './core/markerMigrationPlan.ts';
import { ExternalScanBusyError } from './obsidian/ExternalScanCoordinator.ts';
import { Plugin } from './Plugin.ts';

interface Commands {
  buildExactPathAdoptionAnalysis: () => Promise<{ plan: AdoptionPlan }>;
  groupAdoption: { host: GroupAdoptionHost };
  isMutationInProgress: boolean;
  mutationActivitySequence: number;
  mutationSequence: number;
  navigationUi: NavigationUi;
  openExternalFolder: (folder: string) => Promise<void>;
  runAdoptionExecuteCommand: (plan: AdoptionPlan) => Promise<void>;
  runMarkerMigrationExecuteCommand: (plan: MarkerMigrationPlan) => Promise<void>;
  runOpenExternalFolderCommand: () => Promise<void>;
  scans: ExternalScanCoordinator;
  withProgressModal: <T>(title: string, description: string, operation: () => Promise<T>) => Promise<T>;
}

// ADR-0012 and ADR-0025 require the command adapters to share reservations and verified locations.
describe('scan and navigation coordination', () => {
  it.each(['Draft.md', 'Target/Target.md'])('isolates malformed frontmatter at %s during exact adoption', async (draft) => {
    const root = await realpath('test/fixtures/fixture/external-root/drift-report/basic-drift-matrix/Occupied');
    const app = {
      vault: {
        adapter: { read: async (note: string) => note === draft ? '---\n# draft\n' : 'plain text' },
        getMarkdownFiles: () => [{ path: draft }, { path: 'Target.md' }]
      }
    } as unknown as App;
    const plugin = new Plugin(app, {} as PluginManifest);
    plugin.settings = { ...plugin.settings, externalRootPath: root };
    const commands = plugin as unknown as Commands;
    const { plan } = await commands.buildExactPathAdoptionAnalysis();
    expect(plan.hasGlobalErrors).toBe(false);
    expect(plan.warnings.join(' ')).toContain(draft);
    expect(plan.rows).toMatchObject([{ kind: draft === 'Draft.md' ? 'adopt' : 'blocked-note', notePath: 'Target.md' }]);
  });

  it.each(['adoption', 'migration'])('rejects confirmed %s without invalidating a running Status scan', async (command) => {
    const app = { vault: { getMarkdownFiles: () => [] } } as unknown as App;
    const commands = new Plugin(app, {} as PluginManifest) as unknown as Commands;
    const busy = vi.spyOn(commands.navigationUi, 'busy').mockImplementation(() => undefined);
    const progress = vi.fn();
    commands.withProgressModal = async <T>(_title: string, _description: string, operation: () => Promise<T>): Promise<T> => {
      progress();
      return operation();
    };
    const { external, vault } = auditFixture();
    const inputs = { externalScan: external, mutationSequence: 0, notePaths: [], vaultScan: vault };
    await commands.scans.run('Status', async () => {
      const pending = command === 'migration'
        ? commands.runMarkerMigrationExecuteCommand(buildMarkerMigrationPlan(inputs))
        : commands.runAdoptionExecuteCommand(buildExactPathAdoptionPlan(inputs));
      await expect(pending).rejects.toThrow(ExternalScanBusyError);
      expect(busy).toHaveBeenCalledExactlyOnceWith(commands.scans.active);
      expect(commands.isMutationInProgress).toBe(false);
      expect(commands.mutationActivitySequence).toBe(0);
      expect(commands.mutationSequence).toBe(0);
    });
    expect(progress).not.toHaveBeenCalled();
  });

  it('rechecks a verified adoption on the next Open and compares copies without another Status scan', async () => {
    const root = await realpath('test/fixtures/fixture/external-root/drift-report/identity-conflicts/Duplicate External');
    const uuid = '123e4567-e89b-42d3-a456-426614174234';
    const adopted = path.join(root, 'Two');
    const getActiveFile = vi.fn(() => ({ extension: 'md', path: 'Alpha.md' }));
    const app = {
      vault: {
        adapter: { read: async () => `---\nexnf: ${uuid}\n---\n` },
        getAbstractFileByPath: () => null,
        getMarkdownFiles: () => [getActiveFile()]
      },
      workspace: { getActiveFile, getLeavesOfType: () => [] }
    } as unknown as App;
    const plugin = new Plugin(app, {} as PluginManifest);
    Object.assign(plugin, {
      addCommand: vi.fn(),
      addSettingTab: vi.fn(),
      loadData: async () => ({ externalRootPath: root }),
      register: vi.fn(),
      registerView: vi.fn()
    });
    await plugin.onload();
    const commands = plugin as unknown as Commands;
    const ask = vi.spyOn(commands.navigationUi, 'ask').mockImplementation(() => undefined);
    const compare = vi.spyOn(commands.navigationUi, 'compare').mockImplementation(() => undefined);
    vi.spyOn(commands.navigationUi, 'notify').mockImplementation(() => undefined);
    const open = vi.spyOn(commands, 'openExternalFolder').mockResolvedValue(undefined);
    const evidence = auditFixture();
    evidence.externalRoot = root;
    evidence.external.rootPath = root;
    evidence.external.bindings.set(uuid, adopted);
    await commands.groupAdoption.host.completed?.({
      affectedFolders: [adopted],
      evidence,
      externalRoot: root,
      ignorePatterns: [],
      mutationRevision: 1,
      newNotePath: 'Alpha.md',
      oldNotePath: null,
      operationId: 'adopt',
      templatePatterns: [],
      uuid,
      vaultRoot: evidence.vaultRoot,
      verifiedAt: evidence.finishedAt
    });
    await commands.runOpenExternalFolderCommand();
    expect(ask).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledExactlyOnceWith(adopted);
    getActiveFile.mockReturnValue({ extension: 'md', path: 'One.md' });
    await commands.runOpenExternalFolderCommand();
    expect(compare.mock.calls[0]?.[2].map((row) => row.text)).toEqual([path.join(root, 'One'), adopted]);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
