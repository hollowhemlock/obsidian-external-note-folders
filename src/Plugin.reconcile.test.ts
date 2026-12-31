import type {
  App,
  PluginManifest
} from 'obsidian';

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { ReconcilePlan } from './core/reconcilePlan.ts';
import type { FolderLocations } from './obsidian/FolderLocations.ts';
import type { MarkerRepairController } from './obsidian/MarkerRepairController.ts';

import { Plugin } from './Plugin.ts';
import { DEFAULT_SETTINGS } from './PluginSettings.ts';
import { scanExternalRoot } from './storage/scanExternalRoot.ts';

const preview = vi.hoisted(() => vi.fn<(plan: ReconcilePlan) => void>());
vi.mock('./ReconcilePlanModal.ts', () => ({
  ReconcilePlanModal: class {
    public constructor(_app: App, private readonly plan: ReconcilePlan) {}
    public open(): void {
      preview(this.plan);
    }
  }
}));

const alpha = '123e4567-e89b-42d3-a456-426614174000';
const beta = '223e4567-e89b-42d3-a456-426614174000';
const third = '323e4567-e89b-42d3-a456-426614174000';

interface Commands {
  locations: FolderLocations;
  markerRepairs: () => MarkerRepairController;
  runReconcileCommand: () => Promise<void>;
  runReconcileExecuteCommand: (plan: ReconcilePlan) => Promise<void>;
  withProgressModal: <T>(title: string, description: string, operation: () => Promise<T>) => Promise<T>;
}

describe('reconcile location checks', () => {
  const roots: string[] = [];

  afterEach(async () => {
    preview.mockClear();
    await Promise.all(roots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })));
  });

  it.each(['newly observed copy', 'changed owner', 'duplicate owner', 'newly owned marker'])(
    'skips only the stale move after preflight (ADR-0022, %s)',
    async (change) => {
      const notes = new Map([['Alpha.md', alpha], ['Beta.md', beta]]);
      const { commands, root } = await prepareMoves(roots, notes);
      await commands.runReconcileCommand();
      const plan = preview.mock.calls[0]![0];
      expect(plan.rows.map((row) => row.kind)).toEqual(['move', 'move']);

      // A concurrent status scan can publish a copy outside reconcile's coverage after confirmation.
      if (change === 'newly observed copy') {
        const backup = path.join(root, 'Backup', 'Alpha');
        await mkdir(backup, { recursive: true });
        await writeFile(path.join(backup, `${alpha}.exnf`), '');
      } else if (change === 'newly owned marker') {
        await writeFile(path.join(root, 'Archive', 'Alpha', `${third}.exnf`), '');
      }
      const scan = await scanExternalRoot(root);
      commands.withProgressModal = async <T>(title: string, _description: string, operation: () => Promise<T>): Promise<T> => {
        const result = await operation();
        if (title === 'Reconcile preflight') {
          if (change === 'newly observed copy') {
            commands.locations.observed(scan);
          } else if (change === 'duplicate owner') {
            notes.set('Unrelated.md', alpha);
          } else if (change === 'newly owned marker') {
            notes.set('Gamma.md', third);
          } else {
            notes.set('Alpha.md', third);
          }
        }
        return result;
      };

      await commands.runReconcileExecuteCommand(plan);
      expect((await readdir(path.join(root, 'Archive', 'Alpha'))).sort()).toEqual([
        `${alpha}.exnf`,
        ...change === 'newly owned marker' ? [`${third}.exnf`] : []
      ]);
      await expect(readdir(path.join(root, 'Alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(path.join(root, 'Beta'))).toEqual([`${beta}.exnf`]);
    }
  );

  it('journals a vault read failure during a move check and stops before the next move (ADR-0011)', async () => {
    const notes = new Map([['Alpha.md', alpha], ['Beta.md', beta]]);
    const { commands, plugin, root } = await prepareMoves(roots, notes);
    await commands.runReconcileCommand();
    const plan = preview.mock.calls[0]![0];
    expect(plan.rows.map((row) => row.kind)).toEqual(['move', 'move']);
    const failure = new Error('EIO: vault read failed');
    commands.withProgressModal = async <T>(title: string, _description: string, operation: () => Promise<T>): Promise<T> => {
      if (title === 'Reconcile execution started') {
        vi.spyOn(plugin.app.vault.adapter, 'read').mockRejectedValueOnce(failure);
      }
      return operation();
    };

    await commands.runReconcileExecuteCommand(plan);
    const vault = path.dirname(root);
    const journals = (await readdir(vault, { recursive: true })).filter((file) => file.endsWith('.json'));
    expect(journals).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(vault, journals[0]!), 'utf8'))).toMatchObject({
      entries: [{ message: failure.message, notePath: 'Alpha.md', outcome: 'failure' }]
    });
    expect(await readdir(path.join(root, 'Archive', 'Alpha'))).toEqual([`${alpha}.exnf`]);
    expect(await readdir(path.join(root, 'Archive', 'Beta'))).toEqual([`${beta}.exnf`]);
  });

  it('keeps the source intact when a destination ancestor has a marker-shaped directory (ADR-0022)', async () => {
    const notes = new Map([['Beta.md', beta], ['Projects/Alpha.md', alpha]]);
    const { commands, root } = await prepareMoves(roots, notes);
    const parent = path.join(root, 'Projects');
    await mkdir(path.join(parent, `${third}.exnf`), { recursive: true });
    await commands.runReconcileCommand();
    await commands.runReconcileExecuteCommand(preview.mock.calls[0]![0]);
    expect(await readdir(parent)).toEqual([`${third}.exnf`]);
    expect(await readdir(path.join(root, 'Archive', 'Alpha'))).toEqual([`${alpha}.exnf`]);
    expect(await readdir(path.join(root, 'Beta'))).toEqual([`${beta}.exnf`]);
  });

  it('retains every moved marker after restart so a later repair cannot duplicate an orphan (ADR-0025)', async () => {
    const notes = new Map([['Alpha.md', alpha], ['Beta.md', beta]]);
    const { commands, plugin, root } = await prepareMoves(roots, notes);
    await writeFile(path.join(root, 'Archive', 'Alpha', `${third}.exnf`), '');
    await commands.runReconcileCommand();
    const plan = preview.mock.calls[0]![0];
    expect(plan.rows).toContainEqual({ currentExternalFolder: 'Archive/Alpha', kind: 'orphan', uuid: third });
    await commands.runReconcileExecuteCommand(plan);
    const moved = path.join(root, 'Alpha');
    expect((await readdir(moved)).sort()).toEqual([`${alpha}.exnf`, `${third}.exnf`]);

    // The orphan's note arrives on this device after the rename. No intervening root scan.
    const restarted = new Plugin(plugin.app, plugin.manifest);
    restarted.settings = plugin.settings;
    const fresh = restarted as unknown as Commands;
    notes.set('Gamma.md', third);
    const targetPath = path.join(root, 'Gamma');
    await mkdir(targetPath);
    const repair = fresh.markerRepairs();
    const previewRepair = await repair.check({
      externalRootPath: root,
      ignorePatterns: restarted.settings.externalRootIgnorePatterns,
      knownFolders: [],
      notePath: 'Gamma.md',
      targetPath,
      templatePatterns: [],
      uuid: third
    });
    expect(previewRepair.knownMatches).toEqual([moved]);
    await expect(repair.execute(previewRepair)).rejects.toThrow(moved);
    expect(await readdir(targetPath)).toEqual([]);
    expect(fresh.locations.known(root, alpha)).toContain(moved);
    expect(fresh.locations.known(root, third)).toContain(moved);
  });

  it('skips a source that gained an unavailable binding after preview and still moves its safe sibling', async () => {
    const notes = new Map([['Alpha.md', alpha], ['Beta.md', beta], ['Gamma.md', third], ['Gamma/Gamma.md', '423e4567-e89b-42d3-a456-426614174000']]);
    const { commands, root } = await prepareMoves(roots, notes);
    await commands.runReconcileCommand();
    const plan = preview.mock.calls[0]![0];
    expect(plan.rows.filter((row) => row.kind === 'move').map((row) => row.uuid)).toEqual([alpha, beta]);
    const nested = path.join(root, 'Archive', 'Alpha', 'Child');
    await mkdir(nested);
    await writeFile(path.join(nested, `${third}.exnf`), '');
    // No Status refresh after the external sync.
    await commands.runReconcileExecuteCommand(plan);
    expect(await readdir(nested)).toEqual([`${third}.exnf`]);
    expect(await readdir(path.join(root, 'Beta'))).toEqual([`${beta}.exnf`]);
    expect(commands.locations.known(root, third)).toContain(nested);
  });

  it.each(['new binding', 'new duplicate', 'known excluded', 'ignored fixture'])(
    'rechecks the source subtree and respects exclusions at confirmation (%s)',
    async (scenario) => {
      const notes = new Map([['Alpha.md', alpha], ['Beta.md', beta]]);
      const { commands, plugin, root } = await prepareMoves(roots, notes);
      await commands.runReconcileCommand();
      const plan = preview.mock.calls[0]![0];
      expect(plan.rows.map((row) => row.kind)).toEqual(['move', 'move']);

      // A sync brings a new binding into the second source while the preview is open.
      const nested = path.join(root, 'Archive', 'Beta', 'Work', 'Nested');
      const uuid = scenario === 'new duplicate' ? alpha : third;
      await mkdir(nested, { recursive: true });
      await writeFile(path.join(nested, `${uuid}.exnf`), '');
      if (scenario === 'new binding') {
        notes.set('Gamma.md', third);
      }
      if (scenario === 'known excluded') {
        commands.locations.observed(await scanExternalRoot(root));
      }
      if (scenario === 'known excluded' || scenario === 'ignored fixture') {
        plugin.settings.externalRootIgnorePatterns = ['Work/'];
      }
      await commands.runReconcileExecuteCommand(plan);

      const archive = path.join(root, 'Archive');
      expect(await readdir(path.join(scenario === 'new duplicate' ? archive : root, 'Alpha'))).toEqual([`${alpha}.exnf`]);
      if (scenario === 'ignored fixture') {
        expect(commands.locations.known(root, uuid)).toEqual([]);
        expect(await readdir(path.join(root, 'Beta', 'Work', 'Nested'))).toEqual([`${uuid}.exnf`]);
      } else {
        expect(commands.locations.known(root, uuid)).toContain(nested);
        expect(await readdir(nested)).toEqual([`${uuid}.exnf`]);
        await expect(readdir(path.join(root, 'Beta'))).rejects.toMatchObject({ code: 'ENOENT' });
      }
    }
  );

  it.each(['excluded', 'unchecked', 'after preview', 'shared after preview', 'new owner after preview', 'disproved', 'ignored source', 'ignored destination'])(
    'checks known copies without moving the wrong folder or blocking a safe sibling (%s)',
    async (scenario) => {
      const shared = ['new owner after preview', 'shared after preview'].includes(scenario);
      const notes = new Map([['Alpha.md', alpha], ['Beta.md', beta]]);
      if (scenario === 'shared after preview') {
        notes.set('Gamma.md', third);
      }
      const { commands, plugin, root } = await prepareMoves(roots, notes);
      const backup = path.join(root, 'Backup', 'Alpha');
      await mkdir(backup, { recursive: true });
      const marker = path.join(backup, `${alpha}.exnf`);
      if (!shared) {
        await writeFile(marker, '');
      }
      if (scenario !== 'after preview' && !scenario.startsWith('ignored')) {
        commands.locations.observed(await scanExternalRoot(root));
      }
      if (scenario === 'unchecked' || scenario === 'disproved') {
        await rm(marker);
        if (scenario === 'unchecked') {
          await mkdir(marker);
        }
      }

      await commands.runReconcileCommand();
      const plan = preview.mock.calls[0]![0];
      const blocked = ['excluded', 'unchecked'].includes(scenario);
      expect(plan.rows.map((row) => row.kind)).toEqual([blocked ? 'conflict' : 'move', 'move', ...scenario === 'shared after preview' ? ['unavailable'] : []]);
      if (blocked) {
        expect(plan.summaryText).toContain('1 move(s), 1 conflict(s)');
        expect(plan.markdownReport).toContain(backup);
      }
      if (shared) {
        notes.set('Gamma.md', third);
        await writeFile(path.join(root, 'Archive', 'Alpha', `${third}.exnf`), '');
      }
      if (scenario === 'after preview' || shared) {
        commands.locations.observed(await scanExternalRoot(root));
      }
      if (scenario.startsWith('ignored')) {
        plugin.settings.externalRootIgnorePatterns = [scenario === 'ignored source' ? 'Archive/Alpha/' : 'Alpha/'];
      }
      await commands.runReconcileExecuteCommand(plan);
      const expected = scenario === 'disproved' ? root : path.join(root, 'Archive');
      expect((await readdir(path.join(expected, 'Alpha'))).sort()).toEqual([`${alpha}.exnf`, ...shared ? [`${third}.exnf`] : []]);
      expect(await readdir(path.join(root, 'Beta'))).toEqual([`${beta}.exnf`]);
      expect(commands.locations.known(root, beta)).toContain(path.join(root, 'Beta'));
    }
  );
});

async function prepareMoves(roots: string[], notes: Map<string, string>): Promise<{ commands: Commands; plugin: Plugin; root: string }> {
  const vault = await realpath(await mkdtemp(path.join(os.tmpdir(), 'exnf-reconcile-')));
  roots.push(vault);
  const root = path.join(vault, 'external');
  const store = new Map<string, unknown>();
  const app = {
    loadLocalStorage: (key: string): unknown => store.get(key),
    saveLocalStorage: (key: string, value: unknown): void => {
      store.set(key, value);
    },
    vault: {
      adapter: {
        getBasePath: () => vault,
        list: async () => ({ files: [...notes.keys()], folders: [] }),
        read: async (file: string) => `---\nexnf: ${notes.get(file)!}\n---\n`
      },
      configDir: '.test-config',
      getMarkdownFiles: () => [...notes.keys()].map((file) => ({ path: file }))
    },
    workspace: { getLeavesOfType: () => [] }
  } as unknown as App;
  const plugin = new Plugin(app, { id: 'external-note-folders' } as PluginManifest);
  plugin.settings = { ...DEFAULT_SETTINGS, externalRootIgnorePatterns: ['Backup/'], externalRootPath: root };
  const commands = plugin as unknown as Commands;
  commands.withProgressModal = async <T>(_title: string, _description: string, operation: () => Promise<T>): Promise<T> => operation();
  for (const [name, uuid] of [['Alpha', alpha], ['Beta', beta]] as const) {
    const folder = path.join(root, 'Archive', name);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, `${uuid}.exnf`), '');
  }
  return { commands, plugin, root };
}
