import type {
  App,
  PluginManifest
} from 'obsidian';

import {
  mkdir,
  mkdtemp,
  readdir,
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

interface Commands {
  locations: FolderLocations;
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

  it.each(['excluded', 'unchecked', 'after preview', 'shared after preview', 'new owner after preview', 'disproved', 'ignored source', 'ignored destination'])(
    'checks known copies without moving the wrong folder or blocking a safe sibling (%s)',
    async (scenario) => {
      const vault = await realpath(await mkdtemp(path.join(os.tmpdir(), 'exnf-reconcile-')));
      roots.push(vault);
      const root = path.join(vault, 'external');
      const third = '323e4567-e89b-42d3-a456-426614174000';
      const shared = ['new owner after preview', 'shared after preview'].includes(scenario);
      const notes = new Map([['Alpha.md', alpha], ['Beta.md', beta]]);
      if (scenario === 'shared after preview') {
        notes.set('Gamma.md', third);
      }
      const app = {
        vault: {
          adapter: { getBasePath: () => vault, read: async (file: string) => `---\nexnf: ${notes.get(file)!}\n---\n` },
          configDir: '.test-config',
          getMarkdownFiles: () => [...notes.keys()].map((file) => ({ path: file }))
        },
        workspace: { getLeavesOfType: () => [] }
      } as unknown as App;
      const plugin = new Plugin(app, { id: 'external-note-folders' } as PluginManifest);
      plugin.settings = { ...DEFAULT_SETTINGS, externalRootIgnorePatterns: ['Backup/'], externalRootPath: root };
      const commands = plugin as unknown as Commands;
      commands.withProgressModal = async <T>(_title: string, _description: string, operation: () => Promise<T>): Promise<T> => operation();
      const backup = path.join(root, 'Backup', 'Alpha');
      for (const [name, uuid] of [['Alpha', alpha], ['Beta', beta]] as const) {
        const folder = path.join(root, 'Archive', name);
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, `${uuid}.exnf`), '');
      }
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
