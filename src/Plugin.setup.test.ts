import type {
  App,
  PluginManifest
} from 'obsidian';

import {
  mkdirSync,
  writeFileSync
} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TFile } from 'obsidian';
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { AdoptionPlan } from './core/adoptionPlan.ts';
import type { OpenExternalFolderRecoveryPlan } from './core/openExternalFolderRecovery.ts';
import type { ReconcilePlan } from './core/reconcilePlan.ts';
import type { SetupPlan } from './core/setupPlan.ts';
import type { FolderLocations } from './obsidian/FolderLocations.ts';
import type { MarkerRepairController } from './obsidian/MarkerRepairController.ts';
import type { OpenRecoveryModalInput } from './OpenRecoveryModal.ts';
import type { AdoptionExecutionOperations } from './storage/adoptionExecutor.ts';
import type {
  SetupExecutionOperations,
  SetupJournal
} from './storage/setupExecutor.ts';

import { NavigationUi } from './obsidian/NavigationUi.ts';
import { Plugin } from './Plugin.ts';
import { DEFAULT_SETTINGS } from './PluginSettings.ts';
import { readAdoptionJournal } from './storage/adoptionExecutor.ts';
import { scanAdoptionAudit } from './storage/auditScan.ts';
import { openExternalFolderInFileManager } from './storage/boundExternalFolder.ts';
import { scanExternalRoot } from './storage/scanExternalRoot.ts';
import {
  executeSetupPlan,
  readSetupJournal
} from './storage/setupExecutor.ts';

vi.mock('./storage/boundExternalFolder.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('./storage/boundExternalFolder.ts')>(),
  openExternalFolderInFileManager: vi.fn(async () => undefined)
}));

const adoption = vi.hoisted(() => vi.fn<(plan: AdoptionPlan) => void>());
vi.mock('./AdoptionPlanModal.ts', () => ({
  AdoptionPlanModal: class {
    public constructor(_app: App, private readonly plan: AdoptionPlan) {}
    public open(): void {
      adoption(this.plan);
    }
  }
}));

const reconcile = vi.hoisted(() => vi.fn<(plan: ReconcilePlan) => void>());
vi.mock('./ReconcilePlanModal.ts', () => ({
  ReconcilePlanModal: class {
    public constructor(_app: App, private readonly plan: ReconcilePlan) {}
    public open(): void {
      reconcile(this.plan);
    }
  }
}));

const recovery = vi.hoisted(() => vi.fn<(input: OpenRecoveryModalInput) => void>());
vi.mock('./OpenRecoveryModal.ts', () => ({
  OpenRecoveryModal: class {
    public constructor(_app: App, private readonly input: OpenRecoveryModalInput) {}
    public open(): void {
      recovery(this.input);
    }
  }
}));

vi.mock('./storage/scanExternalRoot.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('./storage/scanExternalRoot.ts')>(),
  scanExternalRoot: vi.fn((...args: Parameters<typeof scanExternalRoot>) =>
    importOriginal<typeof import('./storage/scanExternalRoot.ts')>().then((module) => module.scanExternalRoot(...args))
  )
}));

const UUID = '123e4567-e89b-42d3-a456-426614174000';
const OTHER_UUID = '223e4567-e89b-42d3-a456-426614174000';

interface SetupCommands {
  assertNoPendingMarkerRepair: (folder: string) => Promise<void>;
  buildAdoptionExecutionOperations: (root: string) => AdoptionExecutionOperations;
  buildExactPathAdoptionAnalysis: () => Promise<{ plan: AdoptionPlan }>;
  buildSetupExecutionOperations: () => SetupExecutionOperations;
  buildSetupPlanForFile: (file: TFile) => Promise<SetupPlan>;
  checkScopedSetup: (notePath: string, journal?: SetupJournal) => Promise<SetupPlan>;
  getActiveMarkdownFile: () => null | TFile;
  getAdoptionJournalRootPath: () => string;
  locations: FolderLocations;
  markerRepairs: () => MarkerRepairController;
  mutationSequence: number;
  observeAudit: (scan: Awaited<ReturnType<typeof scanExternalRoot>>) => Promise<void>;
  openRecoveryModal: (plan: OpenExternalFolderRecoveryPlan, opened: null | string) => void;
  runAdoptionExecuteCommand: (plan: AdoptionPlan) => Promise<void>;
  runAdoptionResumeCommand: (journalPath: string) => Promise<void>;
  runAssignUuidCommand: () => Promise<void>;
  runMutatingCommand: (action: string, operation: () => Promise<unknown>) => Promise<void>;
  runOpenExternalFolderCommand: () => Promise<void>;
  runReconcileCommand: () => Promise<void>;
  runReconcileExecuteCommand: (plan: ReconcilePlan) => Promise<void>;
  runSetupExecuteCommand: (plan: SetupPlan) => Promise<void>;
  runSetupExternalFolderCommand: () => Promise<void>;
  runSetupResumeCommand: (journal: { journalPath: string } & SetupJournal, confirmed?: SetupPlan) => Promise<void>;
  withProgressModal: <T>(title: string, description: string, operation: () => Promise<T>) => Promise<T>;
}

interface SetupFixture {
  addOwner: (notePath: string, uuid?: string) => void;
  commands: SetupCommands;
  file: TFile;
  frontmatter: Record<string, unknown>;
  markerPath: string;
  plugin: Plugin;
  root: string;
  targetPath: string;
  writeNote: ReturnType<typeof vi.fn<(note: TFile, update: (value: Record<string, unknown>) => void) => Promise<void>>>;
}

describe('setup command safety', () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
  });

  it.each(['no active file', 'image'])('does not scan or mutate for %s at the command boundary', async (active) => {
    const fixture = await createFixture();
    fixture.file.extension = 'png';
    fixture.plugin.app.workspace.getActiveFile = (): null | TFile => active === 'image' ? fixture.file : null;
    const read = vi.spyOn(fixture.plugin.app.vault.adapter, 'read');
    await fixture.commands.runSetupExternalFolderCommand();
    await fixture.commands.runOpenExternalFolderCommand();
    expect(read).not.toHaveBeenCalled();
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readdir(fixture.targetPath)).toEqual([]);
  });

  it('blocks both unbound layouts before assignment or setup and offers either note', async () => {
    const fixture = await createFixture();
    const other = new TFile();
    other.path = 'Alpha/Alpha.md';
    fixture.plugin.app.vault.getMarkdownFiles = (): TFile[] => [fixture.file, other];
    vi.spyOn(fixture.commands, 'getActiveMarkdownFile').mockReturnValue(fixture.file);
    const compare = vi.spyOn(NavigationUi.prototype, 'compare').mockImplementation(() => undefined);
    try {
      const read = vi.spyOn(fixture.plugin.app.vault.adapter, 'read');
      await fixture.commands.runAssignUuidCommand();
      expect(read).not.toHaveBeenCalled();
      await fixture.commands.runSetupExternalFolderCommand();
      expect(compare).toHaveBeenCalledTimes(2);
      expect(compare.mock.calls[0]?.[2].map((row) => row.text)).toEqual(['Alpha.md', 'Alpha/Alpha.md']);
      expect(fixture.writeNote).not.toHaveBeenCalled();
      expect(await readdir(fixture.targetPath)).toEqual([]);
      expect(scanExternalRoot).not.toHaveBeenCalled();
    } finally {
      compare.mockRestore();
    }
  });

  it.each([['Alpha/Research.md', 'Alpha.md'], ['Alpha.md', 'Alpha/Research.md']])(
    'refuses to assign an identity to %s overlapping %s without an external root',
    async (source, reserved) => {
      const f = await createFixture();
      f.plugin.settings.externalRootPath = '';
      f.file.path = source;
      f.addOwner(reserved);
      f.plugin.app.metadataCache.getFileCache = (): null => null;
      f.plugin.app.vault.adapter.read = async (file): Promise<string> => readFile(path.join(f.root, file), 'utf8');
      vi.spyOn(f.commands, 'getActiveMarkdownFile').mockReturnValue(f.file);
      await f.commands.runAssignUuidCommand();
      expect(f.writeNote).not.toHaveBeenCalled();
      expect(scanExternalRoot).not.toHaveBeenCalled();
    }
  );

  it('stops Assign when a new parent appears while reading an ordinary child', async () => {
    const f = await createFixture();
    f.plugin.settings.externalRootPath = '';
    f.file.path = 'Alpha/Research.md';
    const child = new TFile();
    child.path = 'Alpha/Research/Notes.md';
    const vault = f.plugin.app.vault;
    const files = vault.getMarkdownFiles.bind(vault);
    vault.getMarkdownFiles = (): TFile[] => [...files(), child];
    const read = vi.spyOn(vault.adapter, 'read').mockImplementationOnce(async () => {
      f.addOwner('Alpha.md');
      return 'ordinary child';
    });
    vi.spyOn(f.commands, 'getActiveMarkdownFile').mockReturnValue(f.file);

    await f.commands.runAssignUuidCommand();

    expect(read).toHaveBeenCalledWith(child.path);
    expect(f.writeNote).not.toHaveBeenCalled();
    expect(scanExternalRoot).not.toHaveBeenCalled();
  });

  it('assigns a structural note with ordinary children and ignores unrelated notes', async () => {
    const f = await createFixture();
    f.addOwner('Alpha/Research.md');
    f.addOwner('Alphabets.md');
    const read = vi.spyOn(f.plugin.app.vault.adapter, 'read').mockResolvedValue('Ordinary child');
    vi.spyOn(f.commands, 'getActiveMarkdownFile').mockReturnValue(f.file);
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    await f.commands.runAssignUuidCommand();
    expect(read).toHaveBeenCalledExactlyOnceWith('Alpha/Research.md');
    expect(f.writeNote).toHaveBeenCalledOnce();
    expect(scanExternalRoot).not.toHaveBeenCalled();
  });

  it('refuses a replacement directory at the same Open recovery candidate path', async () => {
    const { candidate, f, modal } = await recoveryFixture();
    await replaceDirectory(f, candidate.folderPath);
    await expect(modal.onAdoptCandidate(candidate)).rejects.toThrow(/directory changed/iu);
    expect(await readdir(candidate.folderPath)).toEqual(['unrelated.txt']);
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it('refuses to set up a replacement directory after confirming unmarked adoption', async () => {
    const f = await createFixture();
    const plan = await f.commands.buildSetupPlanForFile(f.file);
    expect(plan.action).toBe('confirm-unmarked-adoption');
    await replaceDirectory(f, f.targetPath);
    await f.commands.runSetupExecuteCommand(plan);
    expect(await readdir(f.targetPath)).toEqual(['unrelated.txt']);
    expect(f.writeNote).not.toHaveBeenCalled();
  });

  it('refreshes bulk adoption before journaling a replacement at the same path', async () => {
    const f = await createFixture();
    const { plan } = await f.commands.buildExactPathAdoptionAnalysis();
    expect(plan.summary.adoptableLeafMatches).toBe(1);
    await replaceDirectory(f, f.targetPath);

    await f.commands.runAdoptionExecuteCommand(plan);

    expect(adoption).toHaveBeenCalledOnce();
    expect(await readdir(f.root)).not.toContain('.test-config');
    expect(await readdir(f.targetPath)).toEqual(['unrelated.txt']);
    expect(f.writeNote).not.toHaveBeenCalled();
  });

  it.each(['setup', 'bulk'])('stops %s if the marker changes during the final vault read', async (mode) => {
    const f = await createFixture();
    const { adapter } = f.plugin.app.vault;
    const read = adapter.read.bind(adapter);
    function swapMarkerDuringRead(uuid: string): void {
      vi.spyOn(adapter, 'read').mockImplementationOnce(async (file) => {
        await rename(path.join(f.targetPath, `${uuid}.exnf`), path.join(f.targetPath, `${OTHER_UUID}.exnf`));
        return read(file);
      });
    }
    if (mode === 'setup') {
      const journal = await interruptBeforeNote(f, 'confirm-marker-restore');
      const build = f.commands.buildSetupExecutionOperations.bind(f.commands);
      vi.spyOn(f.commands, 'buildSetupExecutionOperations').mockImplementation(() => {
        const operations = build();
        return {
          ...operations,
          writeNoteUuid: async (pending): Promise<void> => {
            swapMarkerDuringRead(pending.uuid);
            await operations.writeNoteUuid(pending);
          }
        };
      });
      await f.commands.runSetupResumeCommand(journal);
      expect((await readSetupJournal(journal.journalPath)).stage).toBe('frontmatter-write');
    } else {
      const { plan } = await f.commands.buildExactPathAdoptionAnalysis();
      const build = f.commands.buildAdoptionExecutionOperations.bind(f.commands);
      vi.spyOn(f.commands, 'buildAdoptionExecutionOperations').mockImplementation((...args) => {
        const operations = build(...args);
        return {
          ...operations,
          writeNoteUuid: async (row, uuid): Promise<void> => {
            swapMarkerDuringRead(uuid);
            await operations.writeNoteUuid(row, uuid);
          }
        };
      });
      await f.commands.runAdoptionExecuteCommand(plan);
      const root = f.commands.getAdoptionJournalRootPath();
      const [name] = await readdir(root);
      expect((await readAdoptionJournal(path.join(root, name!))).entries[0]?.outcome).toBe('failure');
    }
    expect(await readdir(f.targetPath)).toEqual([`${OTHER_UUID}.exnf`]);
    expect(f.writeNote).not.toHaveBeenCalled();
    expect(f.frontmatter).toEqual({});
  });

  it('keeps bulk adoption pending if the marker changes while saving frontmatter', async () => {
    const f = await createFixture();
    const { plan } = await f.commands.buildExactPathAdoptionAnalysis();
    f.writeNote.mockImplementationOnce(async (_note, update) => {
      update(f.frontmatter);
      await rename(path.join(f.targetPath, `${String(f.frontmatter['exnf'])}.exnf`), path.join(f.targetPath, `${OTHER_UUID}.exnf`));
    });
    await f.commands.runAdoptionExecuteCommand(plan);
    const root = f.commands.getAdoptionJournalRootPath();
    const [name] = await readdir(root);
    const journal = await readAdoptionJournal(path.join(root, name!));
    expect(journal.entries[0]).toMatchObject({ outcome: 'failure', stage: 'frontmatter-write', uuid: f.frontmatter['exnf'] });
    expect(journal.completedAt).toBeNull();
    expect(await readdir(f.targetPath)).toEqual([`${OTHER_UUID}.exnf`]);
  });

  it('checks the actual target again after reading the vault', async () => {
    const { candidate, f, modal } = await recoveryFixture();
    const list = f.plugin.app.vault.adapter.list.bind(f.plugin.app.vault.adapter);
    vi.spyOn(f.plugin.app.vault.adapter, 'list').mockImplementation(async (directory) => {
      await writeFile(path.join(f.targetPath, `${OTHER_UUID}.exnf`), '');
      return list(directory);
    });
    await expect(modal.onAdoptCandidate(candidate)).rejects.toThrow(/ancestor/iu);
    expect(await readdir(candidate.folderPath)).toEqual([]);
  });

  it.each(['create', 'adopt'] as const)('rechecks vault ownership before recovery can %s a folder', async (mode) => {
    const { candidate, f, modal } = await recoveryFixture();
    f.addOwner('Beta.md', UUID);
    // A newly synced note can exist on disk before its metadata is cached.
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    const action = mode === 'create' ? modal.onCreateExpected() : modal.onAdoptCandidate(candidate);
    await expect(action).rejects.toThrow('Beta.md');
    expect(await readdir(candidate.folderPath)).toEqual([]);
    expect(await readdir(f.root)).not.toContain('Research');
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it.each(['ancestor', 'descendant'])('checks a candidate for new %s marker evidence before adoption', async (direction) => {
    const { candidate, modal } = await recoveryFixture();
    const folder = direction === 'ancestor' ? path.dirname(candidate.folderPath) : path.join(candidate.folderPath, 'Nested');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, `${OTHER_UUID}.exnf`), '');
    await expect(modal.onAdoptCandidate(candidate)).rejects.toThrow(/ancestor|descendant/iu);
    expect(await readdir(candidate.folderPath)).not.toContain(`${UUID}.exnf`);
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it.each(['create', 'adopt'] as const)('rechecks exclusions before recovery can %s a folder', async (mode) => {
    const { candidate, f, modal } = await recoveryFixture();
    f.plugin.settings.externalRootIgnorePatterns.push(mode === 'create' ? 'Research/' : 'Alpha/');
    const action = mode === 'create' ? modal.onCreateExpected() : modal.onAdoptCandidate(candidate);
    await expect(action).rejects.toThrow(/changed|ignored|excluded/iu);
    expect(await readdir(candidate.folderPath)).toEqual([]);
    expect(await readdir(f.root)).not.toContain('Research');
  });

  it.each(['create', 'adopt'] as const)('allows a verified recovery to %s only the selected folder', async (mode) => {
    const { candidate, modal } = await recoveryFixture();
    const folder = mode === 'create' ? modal.plan.expectedFolderPath : candidate.folderPath;
    await (mode === 'create' ? modal.onCreateExpected() : modal.onAdoptCandidate(candidate));
    expect(await readdir(folder)).toEqual([`${UUID}.exnf`]);
    expect(openExternalFolderInFileManager).toHaveBeenCalledExactlyOnceWith(folder);
    expect(scanExternalRoot).toHaveBeenCalledOnce();
  });

  it.each(['preview', 'confirmation', 'folder creation'] as const)('checks uncached parents at setup %s without scanning the root', async (stage) => {
    const f = await createFixture();
    f.file.path = 'Alpha/Research.md';
    const external = path.join(f.root, 'external');
    f.plugin.settings.externalRootPath = external;
    await mkdir(external);
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    const plan = await f.commands.buildSetupPlanForFile(f.file);
    expect(plan.action).toBe('create-new');
    if (stage === 'folder creation') {
      const operations = f.commands.buildSetupExecutionOperations();
      vi.spyOn(f.commands, 'buildSetupExecutionOperations').mockImplementation(() => {
        f.addOwner('Alpha.md');
        return operations;
      });
    } else {
      f.addOwner('Alpha.md');
    }
    if (stage === 'preview') {
      const blocked = await f.commands.buildSetupPlanForFile(f.file);
      expect(blocked.action).toBe('block');
      expect(blocked.errors.join(' ')).toContain('Alpha.md');
    } else {
      await f.commands.runSetupExecuteCommand(plan);
    }
    expect(await readdir(external)).toEqual([]);
    expect(f.writeNote).not.toHaveBeenCalled();
    expect(scanExternalRoot).not.toHaveBeenCalled();
  });

  it('blocks restoring an imported marker owned by an uncached note', async () => {
    const f = await createFixture();
    await writeFile(f.markerPath, '');
    f.addOwner('Other.md', UUID);
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    const plan = await f.commands.buildSetupPlanForFile(f.file);
    expect(plan.action).toBe('block');
    expect(plan.errors).toContain(`Marker UUID ${UUID} already belongs to a vault note.`);
    expect(f.writeNote).not.toHaveBeenCalled();
  });

  it('blocks resumed setup when an uncached descendant has claimed the target', async () => {
    const f = await createFixture();
    const journal = await interruptBeforeNote(f);
    const before = await readFile(journal.journalPath, 'utf8');
    f.addOwner('Alpha/Research.md');
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    await f.commands.runSetupResumeCommand(journal);
    expect(f.writeNote).not.toHaveBeenCalled();
    expect(await readFile(journal.journalPath, 'utf8')).toBe(before);
  });

  it.each(['marker', 'frontmatter'] as const)('rechecks uncached vault and physical ancestors at the bulk %s write', async (stage) => {
    const f = await createFixture();
    f.file.path = 'Alpha/Research.md';
    const folder = path.join(f.targetPath, 'Research');
    await mkdir(folder);
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    const row = { externalFolder: 'Alpha/Research', folderPath: folder, kind: 'adopt' as const, notePath: f.file.path };
    const operations = f.commands.buildAdoptionExecutionOperations(f.root);
    async function attempt(): Promise<void> {
      return stage === 'marker' ? operations.writeMarker(row, UUID) : operations.writeNoteUuid(row, UUID);
    }
    expect((await f.commands.buildExactPathAdoptionAnalysis()).plan.rows).toContainEqual(expect.objectContaining({ kind: 'adopt', notePath: f.file.path }));
    if (stage === 'frontmatter') {
      await operations.writeMarker(row, UUID);
    }
    await writeFile(path.join(f.targetPath, `${OTHER_UUID}.exnf`), '');
    await expect(attempt()).rejects.toThrow('topology');
    await rm(path.join(f.targetPath, `${OTHER_UUID}.exnf`));
    f.addOwner('Alpha.md');
    await expect(attempt()).rejects.toThrow('ownership');
    if (stage === 'marker') {
      expect((await f.commands.buildExactPathAdoptionAnalysis()).plan.rows).toContainEqual(expect.objectContaining({
        notePath: f.file.path,
        reason: 'ancestor-identified-note'
      }));
    }
    expect(f.writeNote).not.toHaveBeenCalled();
    expect(await readdir(folder)).toEqual(stage === 'marker' ? [] : [`${UUID}.exnf`]);
  });

  it('keeps observations and delayed recovery separate for distinct Unicode-equivalent roots', async () => {
    const f = await createFixture();
    const { first, second } = await equivalentRoots(f);
    Object.assign(f.plugin.settings, { automaticFolderSearch: true, externalRootPath: first });
    Object.assign(f.frontmatter, { exnf: UUID });
    Object.assign(f.file, { path: 'Research.md' });
    f.plugin.app.vault.adapter.list = async (): Promise<{ files: string[]; folders: string[] }> => ({ files: [f.file.path], folders: [] });
    vi.spyOn(f.commands, 'getActiveMarkdownFile').mockReturnValue(f.file);
    const progress = vi.spyOn(NavigationUi.prototype, 'progress').mockReturnValue(() => undefined);
    try {
      await f.commands.runOpenExternalFolderCommand();
    } finally {
      progress.mockRestore();
    }
    const modal = recovery.mock.calls[0]![0];
    expect(modal.plan.canCreateExpected).toBe(true);
    f.commands.locations.checked(first, OTHER_UUID, path.join(first, 'Old'), true);
    f.plugin.settings.externalRootPath = second;
    if (first === second) {
      expect(f.commands.locations.known(second, OTHER_UUID)).toEqual([path.join(first, 'Old')]);
      return;
    }
    await expect(modal.onCreateExpected()).rejects.toThrow(/root.*changed/iu);
    expect(f.commands.locations.known(second, OTHER_UUID)).toEqual([]);
    expect(await readdir(first)).toEqual([]);
    expect(await readdir(second)).toEqual([]);
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it('rejects Reconcile and bulk adoption confirmed against a different Unicode-equivalent root', async () => {
    const f = await createFixture();
    const { first, second } = await equivalentRoots(f);
    f.plugin.settings.externalRootPath = first;
    f.frontmatter['exnf'] = UUID;
    f.addOwner('Beta.md');
    await writeFile(path.join(f.root, 'Beta.md'), 'unassigned');
    for (const root of new Set([first, second])) {
      await mkdir(path.join(root, 'Old'));
      await writeFile(path.join(root, 'Old', `${UUID}.exnf`), '');
      await mkdir(path.join(root, 'Beta'));
    }
    await f.commands.runReconcileCommand();
    const move = reconcile.mock.calls[0]![0];
    expect(move.rows[0]?.kind).toBe('move');
    const { plan } = await f.commands.buildExactPathAdoptionAnalysis();
    expect(plan.summary.adoptableLeafMatches).toBe(1);
    f.plugin.settings.externalRootPath = second;
    await f.commands.runReconcileExecuteCommand(move);
    if (first === second) {
      expect(await readdir(first)).toContain('Alpha');
      return;
    }
    await f.commands.runAdoptionExecuteCommand(plan);
    expect(adoption.mock.calls[0]?.[0].externalRootPath).toBe(second);
    for (const root of [first, second]) {
      expect(await readdir(root)).toContain('Old');
      expect(await readdir(path.join(root, 'Beta'))).toEqual([]);
    }
    expect(f.writeNote).not.toHaveBeenCalled();
  });

  it('requires bulk adoption and resume to verify the physical folder for a Unicode-equivalent note', async () => {
    const f = await createFixture();
    const root = await realpath(f.root);
    const name = 'Caf\u00e9';
    const folderPath = path.join(root, name.normalize('NFD'));
    const derived = path.join(root, name);
    f.file.path = `${name}.md`;
    await mkdir(folderPath);
    const { plan } = await f.commands.buildExactPathAdoptionAnalysis();
    await mkdir(derived, { recursive: true });
    if ((await readdir(root)).filter((entry) => entry.normalize('NFC') === name).length === 1) {
      expect(plan.summary.adoptableLeafMatches).toBe(1);
      return;
    }
    expect(plan.rows).toContainEqual(expect.objectContaining({ notePath: f.file.path, reason: 'unsafe-target' }));
    const row = { externalFolder: name, folderPath, kind: 'adopt' as const, notePath: f.file.path };
    const operations = f.commands.buildAdoptionExecutionOperations(root);
    await expect(operations.writeMarker(row, UUID)).rejects.toThrow('different directories');
    expect(await readdir(derived)).toEqual([]);
    await writeFile(path.join(derived, `${UUID}.exnf`), '');
    await expect(operations.assertMarkerMatches(row, UUID)).rejects.toThrow('different directories');
    await expect(operations.writeNoteUuid(row, UUID)).rejects.toThrow('different directories');
    expect(await readdir(folderPath)).toEqual([]);
    expect(f.writeNote).not.toHaveBeenCalled();
  });

  it.each(['marker directory', 'link', 'changed after preview'])('checks bulk targets before journaling (%s)', async (scenario) => {
    const f = await createFixture();
    const beta = path.join(f.root, 'Beta');
    await mkdir(beta);
    f.addOwner('Beta.md');
    await writeFile(path.join(f.root, 'Beta.md'), 'unassigned');
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    const initial = scenario === 'changed after preview' ? (await f.commands.buildExactPathAdoptionAnalysis()).plan : undefined;
    if (scenario === 'link') {
      await symlink(beta, path.join(f.targetPath, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      await mkdir(path.join(f.targetPath, 'bad.exnf'));
    }
    if (initial) {
      expect(initial.summary.adoptableLeafMatches).toBe(2);
      await f.commands.runAdoptionExecuteCommand(initial);
      expect(adoption.mock.calls[0]?.[0].summary).toMatchObject({ adoptableLeafMatches: 1, blockedCandidates: 1 });
      expect(f.writeNote).not.toHaveBeenCalled();
      expect(await readdir(f.root)).not.toContain('.test-config');
    }
    const { plan } = await f.commands.buildExactPathAdoptionAnalysis();
    expect(plan.summary).toMatchObject({ adoptableLeafMatches: 1, blockedCandidates: 1 });
    expect(plan.markdownReport).toContain(scenario === 'link' ? 'linked' : 'bad.exnf');
    await f.commands.runAdoptionExecuteCommand(plan);
    expect(await readdir(beta)).toEqual([expect.stringMatching(/\.exnf$/u)]);
    expect(f.writeNote).toHaveBeenCalledOnce();
    expect(f.writeNote.mock.calls[0]![0].path).toBe('Beta.md');
    expect(await readdir(f.targetPath)).toEqual([scenario === 'link' ? 'linked' : 'bad.exnf']);
  });

  it.each(['preview', 'confirmation', 'removed'])('rechecks Status markers for bulk adoption at %s without stranding siblings', async (when) => {
    const f = await createFixture();
    const root = await realpath(f.root);
    const backup = path.join(root, 'Alpha', 'build');
    const marker = path.join(backup, `${UUID}.exnf`);
    const beta = path.join(root, 'Beta');
    await mkdir(backup);
    await mkdir(beta);
    f.addOwner('Beta.md');
    await writeFile(path.join(root, 'Beta.md'), 'unassigned');
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    f.plugin.settings.externalRootIgnorePatterns = ['Alpha/build/'];
    const earlier = when === 'confirmation' ? (await f.commands.buildExactPathAdoptionAnalysis()).plan : undefined;
    await writeFile(marker, '');
    await f.commands.observeAudit((await scanAdoptionAudit(f.targetPath, root, { statusScanMode: 'unfiltered' })).external);
    if (when === 'removed') {
      await rm(marker);
    }
    if (earlier) {
      expect(earlier.summary.adoptableLeafMatches).toBe(2);
      await f.commands.runAdoptionExecuteCommand(earlier);
      expect(adoption.mock.calls[0]?.[0].summary).toMatchObject({ adoptableLeafMatches: 1, blockedCandidates: 1 });
      expect(f.writeNote).not.toHaveBeenCalled();
      expect(await readdir(beta)).toEqual([]);
      expect(await readdir(root)).not.toContain('.test-config');
    }
    const { plan } = await f.commands.buildExactPathAdoptionAnalysis();
    if (when === 'removed') {
      expect(plan.summary.adoptableLeafMatches).toBe(2);
      return;
    }
    expect(plan.summary).toMatchObject({ adoptableLeafMatches: 1, blockedCandidates: 1 });
    expect(plan.markdownReport).toContain(backup);
    expect(plan.rows).toContainEqual(expect.objectContaining({ notePath: 'Alpha.md', reason: 'known-marker-conflict' }));
    await f.commands.runAdoptionExecuteCommand(plan);
    expect(await readdir(beta)).toEqual([expect.stringMatching(/\.exnf$/u)]);
    expect(f.writeNote).toHaveBeenCalledOnce();
    expect(f.writeNote.mock.calls[0]![0].path).toBe('Beta.md');
    expect(await readdir(f.targetPath)).toEqual(['build']);
  });

  it('rejects a resumed bulk UUID claimed by a newly synced note outside the target branch', async () => {
    const f = await createFixture();
    const journal = path.join(f.root, 'bulk.json');
    await writeFile(f.markerPath, '');
    await writeFile(
      journal,
      JSON.stringify({
        completedAt: null,
        entries: [{
          completedAt: null,
          externalFolder: 'Alpha',
          folderPath: f.targetPath,
          message: null,
          notePath: 'Alpha.md',
          outcome: 'pending',
          stage: 'frontmatter-write',
          startedAt: null,
          uuid: UUID
        }],
        externalRootPath: f.root,
        kind: 'external-folder-adoption',
        runId: 'bulk',
        schemaVersion: 1,
        startedAt: '2026-01-01T00:00:00.000Z'
      })
    );
    const before = await readAdoptionJournal(journal);
    f.addOwner('Unrelated.md', UUID);
    f.plugin.app.metadataCache.getFileCache = (): null => null;
    await expect(f.commands.runAdoptionResumeCommand(journal)).rejects.toThrow('Another vault note');
    expect(await readAdoptionJournal(journal)).toEqual(before);
    expect(f.writeNote).not.toHaveBeenCalled();
    expect(await readdir(f.targetPath)).toEqual([`${UUID}.exnf`]);
  });

  it.each(['same UUID', 'nested UUID'] as const)('keeps known %s evidence after closing unfiltered Status under a root alias', async (kind) => {
    const f = await createFixture();
    const root = await realpath(f.root);
    const external = path.join(root, 'real', 'external');
    const alias = path.join(root, 'alias');
    const targetPath = path.join(external, 'Alpha');
    await mkdir(targetPath, { recursive: true });
    await symlink(path.dirname(external), alias, process.platform === 'win32' ? 'junction' : 'dir');
    const folder = kind === 'same UUID' ? path.join(external, 'Archive', 'Alpha') : path.join(targetPath, 'dist');
    const marker = path.join(folder, `${kind === 'same UUID' ? UUID : OTHER_UUID}.exnf`);
    await mkdir(folder, { recursive: true });
    await writeFile(marker, '');
    f.plugin.settings.externalRootPath = path.join(alias, 'external');
    f.plugin.settings.externalRootIgnorePatterns = ['Archive/', 'Alpha/dist/'];
    f.frontmatter['exnf'] = UUID;
    f.plugin.app.vault.adapter.list = async (): Promise<{ files: string[]; folders: string[] }> => ({ files: ['Alpha.md'], folders: [] });
    const audit = await scanAdoptionAudit(f.targetPath, f.plugin.settings.externalRootPath, { statusScanMode: 'unfiltered' });
    await f.commands.observeAudit(audit.external);
    const repair = f.commands.markerRepairs();
    const context = { externalRootPath: external, ignorePatterns: [], knownFolders: [], notePath: 'Alpha.md', targetPath, templatePatterns: [], uuid: UUID };
    const plan = await repair.check(context);
    expect(plan.knownMatches).toEqual([folder]);
    await expect(repair.execute(plan)).rejects.toThrow(folder);
    expect(await readdir(targetPath)).not.toContain(`${UUID}.exnf`);
    await rm(marker);
    expect((await repair.check(context)).errors).toEqual([]);
  });

  it.each(['setup', 'bulk', 'repair'] as const)('remembers %s output before a rename can duplicate its marker', async (source) => {
    const f = await createFixture();
    const root = await realpath(f.root);
    const original = path.join(root, 'Alpha');
    f.plugin.app.vault.adapter.list = async (): Promise<{ files: string[]; folders: string[] }> => ({ files: [f.file.path], folders: [] });
    const repair = f.commands.markerRepairs();
    const context = {
      externalRootPath: root,
      ignorePatterns: [],
      knownFolders: [],
      notePath: f.file.path,
      targetPath: original,
      templatePatterns: [],
      uuid: UUID
    };
    if (source === 'setup') {
      await rm(original, { recursive: true });
      await f.commands.runSetupExecuteCommand(await f.commands.buildSetupPlanForFile(f.file));
    } else if (source === 'bulk') {
      const row = { externalFolder: 'Alpha', folderPath: original, kind: 'adopt' as const, notePath: f.file.path };
      const operations = f.commands.buildAdoptionExecutionOperations(root);
      await operations.writeMarker(row, UUID);
      await operations.assertMarkerMatches(row, UUID);
      await operations.writeNoteUuid(row, UUID);
    } else {
      f.frontmatter['exnf'] = UUID;
      await repair.execute(await repair.check(context));
    }
    const uuid = String(f.frontmatter['exnf']);
    expect(await readdir(original)).toEqual([`${uuid}.exnf`]);
    Object.assign(f.file, { path: 'Beta.md' });
    const targetPath = path.join(root, 'Beta');
    await mkdir(targetPath);
    const plan = await repair.check({ ...context, notePath: f.file.path, targetPath, uuid });
    expect(plan.knownMatches).toEqual([original]);
    await expect(repair.execute(plan)).rejects.toThrow(original);
    expect(await readdir(targetPath)).toEqual([]);
    expect(scanExternalRoot).not.toHaveBeenCalled();
  });

  it.each(['target', 'descendant'])('keeps the %s UUID from a rejected Setup for the next repair', async (where) => {
    const f = await createFixture();
    const external = await realpath(f.root);
    const copy = where === 'target' ? path.join(external, 'Alpha') : path.join(external, 'Alpha', 'Archive');
    await mkdir(copy, { recursive: true });
    await writeFile(path.join(copy, `${UUID}.exnf`), '');
    const targetPath = path.join(external, 'Beta');
    await mkdir(targetPath);
    if (where === 'target') {
      const first = path.join(external, 'First');
      await mkdir(first);
      await writeFile(path.join(first, `${UUID}.exnf`), '');
      f.commands.locations.checked(external, UUID, first, true);
    }
    expect((await f.commands.buildSetupPlanForFile(f.file)).action).toBe('block');
    expect(scanExternalRoot).not.toHaveBeenCalled();
    Object.assign(f.file, { path: 'Beta.md' });
    Object.assign(f.frontmatter, { exnf: UUID });
    f.plugin.app.vault.adapter.list = async (): Promise<{ files: string[]; folders: string[] }> => ({ files: [f.file.path], folders: [] });
    const plan = await f.commands.markerRepairs().check({
      externalRootPath: external,
      ignorePatterns: [],
      knownFolders: [],
      notePath: f.file.path,
      targetPath,
      templatePatterns: [],
      uuid: UUID
    });
    expect(plan.knownMatches).toContain(copy);
    expect(plan.errors.join(' ')).toContain(copy);
    expect(await readdir(targetPath)).toEqual([]);
  });

  it('does not restore an imported UUID when a known copy is excluded from the next scan', async () => {
    const f = await createFixture();
    await writeFile(f.markerPath, '');
    const copy = path.join(f.root, 'Archive');
    await mkdir(copy);
    await writeFile(path.join(copy, `${UUID}.exnf`), '');
    f.commands.locations.observed(await scanExternalRoot(f.root));
    f.plugin.settings.externalRootIgnorePatterns = ['Archive/'];
    expect((await f.commands.buildSetupPlanForFile(f.file)).action).toBe('block');
    expect(f.writeNote).not.toHaveBeenCalled();
  });

  it('rejects a stale plan without advancing mutation sequence or writing', async () => {
    const fixture = await createFixture();
    const plan = await fixture.commands.buildSetupPlanForFile(fixture.file);
    fixture.commands.mutationSequence += 1;
    const revision = fixture.commands.mutationSequence;
    await fixture.commands.runSetupExecuteCommand(plan);
    expect(fixture.commands.mutationSequence).toBe(revision);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readdir(fixture.targetPath)).toEqual([]);
  });

  it('blocks a concurrent mutation while the first command owns the lock', async () => {
    const fixture = await createFixture();
    let finish: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = fixture.commands.runMutatingCommand('first', async () => pending);
    const second = vi.fn(async () => undefined);
    await fixture.commands.runMutatingCommand('second', second);
    expect(second).not.toHaveBeenCalled();
    expect(fixture.commands.mutationSequence).toBe(0);
    finish?.();
    await first;
    expect(fixture.commands.mutationSequence).toBe(1);
  });

  it('preserves an interrupted journal when its external root is unavailable', async () => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    journal.externalRootPath = path.join(fixture.root, 'unavailable');
    journal.targetPath = path.join(journal.externalRootPath, 'Alpha');
    await writeFile(journal.journalPath, JSON.stringify(journal));
    await expect(fixture.commands.runSetupResumeCommand(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readSetupJournal(journal.journalPath)).toMatchObject(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it('keeps scoped resume complete when opening the successfully bound folder fails', async () => {
    const fixture = await createFixture();
    fixture.plugin.app.vault.adapter.read = async (): Promise<string> => readFile(path.join(fixture.root, 'Alpha.md'), 'utf8');
    const plan = { ...await fixture.commands.buildSetupPlanForFile(fixture.file), uuid: UUID };
    expect(plan.inspectionPolicy).toBeDefined();
    fixture.writeNote.mockRejectedValueOnce(new Error('simulated interruption'));
    const interrupted = await executeSetupPlan({
      journalRootPath: path.join(fixture.root, 'journals'),
      operations: fixture.commands.buildSetupExecutionOperations(),
      plan
    });
    expect(interrupted.journal.stage).toBe('frontmatter-write');
    expect(interrupted.succeeded).toBe(false);
    const journal = { ...interrupted.journal, journalPath: interrupted.journalPath };
    const confirmed = await fixture.commands.checkScopedSetup(journal.notePath, journal);
    fixture.writeNote.mockImplementation(async (_note, update) => {
      update(fixture.frontmatter);
      await writeFile(path.join(fixture.root, 'Alpha.md'), `---\nexnf: ${UUID}\n---\nnote without identity`);
    });
    vi.mocked(openExternalFolderInFileManager).mockRejectedValueOnce(new Error('file manager unavailable'));
    await expect(fixture.commands.runSetupResumeCommand(journal, confirmed)).resolves.toBeUndefined();
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ outcome: 'success', stage: 'complete', uuid: UUID });
    expect(fixture.frontmatter['exnf']).toBe(UUID);
    expect(await readdir(fixture.targetPath)).toEqual([`${UUID}.exnf`]);
    expect(fixture.writeNote).toHaveBeenCalledTimes(2);
    expect(fixture.commands.locations.known(await realpath(fixture.root), UUID)).toEqual([await realpath(fixture.targetPath)]);
  });

  it('rejects setup and recovery for notes excluded by template patterns', async () => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    fixture.plugin.settings.templateExcludePatterns = ['/Alpha.md'];
    await expect(fixture.commands.buildSetupPlanForFile(fixture.file)).rejects.toThrow('excluded');
    await expect(fixture.commands.runSetupResumeCommand(journal)).rejects.toThrow('excluded');
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ stage: 'frontmatter-write' });
  });

  it('reads selected note bytes before choosing setup when metadata is absent', async () => {
    const fixture = await createFixture();
    fixture.plugin.app.vault.adapter.read = async (): Promise<string> => `---\nexnf: ${UUID}\n---\n`;
    const plan = await fixture.commands.buildSetupPlanForFile(fixture.file);
    expect(plan).toMatchObject({ action: 'open-existing', uuid: UUID });
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readdir(fixture.targetPath)).toEqual([]);
  });
  it('uses fresh selected identity for Open recovery despite an absent metadata identity', async () => {
    const fixture = await createFixture();
    fixture.plugin.app.vault.adapter.read = async (): Promise<string> => `---\nexnf: ${UUID}\n---\n`;
    vi.spyOn(fixture.commands, 'getActiveMarkdownFile').mockReturnValue(fixture.file);
    fixture.plugin.settings.automaticFolderSearch = true;
    const progress = vi.spyOn(NavigationUi.prototype, 'progress').mockReturnValueOnce(() => undefined);
    const modal = vi.spyOn(fixture.commands, 'openRecoveryModal').mockImplementation(() => undefined);
    await fixture.commands.runOpenExternalFolderCommand();
    expect(modal).toHaveBeenCalledWith(expect.objectContaining({ notePath: fixture.file.path, uuid: UUID }), expect.objectContaining({ inherited: false }));
    expect(progress).toHaveBeenCalledOnce();
    progress.mockRestore();
    expect(fixture.writeNote).not.toHaveBeenCalled();
  });
  it('blocks overlapping bulk adoption writes and reconcile moves behind a pending repair', async () => {
    const fixture = await createFixture();
    const guard = vi.spyOn(fixture.commands, 'assertNoPendingMarkerRepair').mockRejectedValue(new Error('Review pending repair'));
    const operations = fixture.commands.buildAdoptionExecutionOperations(fixture.root);
    const row = { externalFolder: 'Alpha', folderPath: fixture.targetPath, kind: 'adopt' as const, notePath: 'Alpha.md' };
    await expect(operations.writeMarker(row, UUID)).rejects.toThrow('pending repair');
    await expect(operations.writeNoteUuid(row, UUID)).rejects.toThrow('pending repair');
    expect(guard).toHaveBeenCalledWith(fixture.targetPath);
    const plan: ReconcilePlan = {
      errors: [],
      externalRootPath: fixture.root,
      hasGlobalErrors: false,
      markdownReport: '',
      mutationSequence: 0,
      rows: [{
        currentExternalFolder: 'Alpha',
        kind: 'move',
        notePath: 'Other.md',
        sourcePath: fixture.targetPath,
        targetExternalFolder: 'Other',
        targetPath: path.join(fixture.root, 'Other'),
        uuid: UUID
      }],
      summaryText: '',
      warnings: []
    };
    await expect(fixture.commands.runReconcileExecuteCommand(plan)).rejects.toThrow('pending repair');
    expect(await readdir(fixture.targetPath)).toEqual([]);
    expect(fixture.writeNote).not.toHaveBeenCalled();
  });
  it.each(['before preview', 'after preview'])('reconciles only the safe move when an unbound layout appears %s', async (timing) => {
    const f = await createFixture();
    f.frontmatter['exnf'] = UUID;
    f.addOwner('Beta.md');
    const external = path.join(f.root, 'external');
    f.plugin.settings.externalRootPath = external;
    for (const [name, id] of [['Alpha', UUID], ['Beta', OTHER_UUID]] as const) {
      const source = path.join(external, 'Archive', name);
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, `${id}.exnf`), '');
    }
    const files = f.plugin.app.vault.getMarkdownFiles();
    const competing = new TFile();
    competing.path = 'Alpha/Alpha.md';
    if (timing === 'before preview') {
      files.push(competing);
    }
    await f.commands.runReconcileCommand();
    const plan = reconcile.mock.calls[0]![0];
    expect(plan.rows.map((row) => row.kind)).toEqual(timing === 'before preview' ? ['conflict', 'move'] : ['move', 'move']);
    if (timing === 'after preview') {
      files.push(competing);
    }
    await f.commands.runReconcileExecuteCommand(plan);
    expect(await readdir(path.join(external, 'Archive', 'Alpha'))).toEqual([`${UUID}.exnf`]);
    expect(await readdir(path.join(external, 'Beta'))).toEqual([`${OTHER_UUID}.exnf`]);
    expect(await readdir(external)).not.toContain('Alpha');
    expect(f.writeNote).not.toHaveBeenCalled();
  });

  it.each(['renamed', 'reassigned'] as const)('skips only the stale move when an owner is %s after preview', async (change) => {
    const f = await createFixture();
    f.frontmatter['exnf'] = UUID;
    f.addOwner('Beta.md');
    const external = path.join(f.root, 'external');
    f.plugin.settings.externalRootPath = external;
    for (const [name, id] of [['Alpha', UUID], ['Beta', OTHER_UUID]] as const) {
      const folder = path.join(external, 'Archive', name);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, `${id}.exnf`), '');
    }
    await f.commands.runReconcileCommand();
    const plan = reconcile.mock.calls[0]![0];
    expect(plan.rows.map((row) => row.kind)).toEqual(['move', 'move']);
    if (change === 'renamed') {
      Object.assign(f.file, { path: 'Renamed.md' });
    } else {
      const read = f.plugin.app.vault.adapter.read.bind(f.plugin.app.vault.adapter);
      f.plugin.app.vault.adapter.read = async (file): Promise<string> =>
        file === f.file.path ? '---\nexnf: 33333333-3333-4333-8333-333333333333\n---\n' : read(file);
    }
    await f.commands.runReconcileExecuteCommand(plan);
    expect(await readdir(path.join(external, 'Archive', 'Alpha'))).toEqual([`${UUID}.exnf`]);
    expect(await readdir(path.join(external, 'Beta'))).toEqual([`${OTHER_UUID}.exnf`]);
    expect(await readdir(external)).not.toContain('Alpha');
  });

  it('omits excluded templates from setup identity and descendant reservations', async () => {
    const fixture = await createFixture();
    fixture.addOwner('Alpha/Child.tpl.md');
    expect((await fixture.commands.buildSetupPlanForFile(fixture.file)).action).toBe('block');
    fixture.plugin.settings.templateExcludePatterns = ['*.tpl.md'];
    expect((await fixture.commands.buildSetupPlanForFile(fixture.file)).action).toBe('confirm-unmarked-adoption');
  });

  it.each(['missing', 'replaced', 'competing'] as const)('does not write note identity when a resumed marker is %s', async (change) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    if (change !== 'competing') {
      await rm(fixture.markerPath);
    }
    if (change !== 'missing') {
      await writeFile(path.join(fixture.targetPath, `${OTHER_UUID}.exnf`), '');
    }
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(fixture.frontmatter).toEqual({});
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ completedAt: null, stage: 'frontmatter-write', uuid: UUID });
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it.each(['missing', 'replaced', 'competing'] as const)('rechecks a %s marker immediately before the note write after resume preflight', async (change) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    const buildOperations = fixture.commands.buildSetupExecutionOperations.bind(fixture.commands);
    vi.spyOn(fixture.commands, 'buildSetupExecutionOperations').mockImplementation(() => {
      const operations = buildOperations();
      return {
        ...operations,
        writeNoteUuid: async (current): Promise<void> => {
          if (change !== 'competing') {
            await rm(fixture.markerPath);
          }
          if (change !== 'missing') {
            await writeFile(path.join(fixture.targetPath, `${OTHER_UUID}.exnf`), '');
          }
          await operations.writeNoteUuid(current);
        }
      };
    });
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ stage: 'frontmatter-write', uuid: UUID });
  });

  it.each(['missing', 'same UUID'])('resumes with the original marker when note identity is %s', async (identity) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    if (identity === 'same UUID') {
      fixture.frontmatter['exnf'] = UUID;
    }
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.frontmatter['exnf']).toBe(UUID);
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ outcome: 'success', stage: 'complete' });
    expect(openExternalFolderInFileManager).toHaveBeenCalledWith(fixture.targetPath);
  });

  it.each(['Alpha/Alpha.md', 'Alpha/Child.md'])('blocks a new reservation from %s during resume', async (ownerPath) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    fixture.addOwner(ownerPath);
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ stage: 'frontmatter-write', uuid: UUID });
  });

  it('rechecks reservations immediately before writing note identity', async () => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    const buildOperations = fixture.commands.buildSetupExecutionOperations.bind(fixture.commands);
    vi.spyOn(fixture.commands, 'buildSetupExecutionOperations').mockImplementation(() => {
      const operations = buildOperations();
      return {
        ...operations,
        writeNoteUuid: async (current): Promise<void> => {
          fixture.addOwner('Alpha/Alpha.md');
          await operations.writeNoteUuid(current);
        }
      };
    });
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ stage: 'frontmatter-write', uuid: UUID });
  });

  it('leaves an incomplete complete-stage journal untouched when its marker is missing', async () => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    fixture.frontmatter['exnf'] = UUID;
    journal.stage = 'complete';
    await writeFile(journal.journalPath, JSON.stringify(journal));
    await rm(fixture.markerPath);
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readSetupJournal(journal.journalPath)).toMatchObject(journal);
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it.each(['folder-create', 'marker-write'] as const)('resumes an empty create-new target from %s', async (stage) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture);
    await rm(fixture.markerPath);
    journal.action = 'create-new';
    journal.stage = stage;
    await writeFile(journal.journalPath, JSON.stringify(journal));
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.frontmatter['exnf']).toBe(UUID);
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ outcome: 'success', stage: 'complete', uuid: UUID });
  });

  it('reruns identified-note reservations during execution preflight', async () => {
    const fixture = await createFixture();
    const plan = await fixture.commands.buildSetupPlanForFile(fixture.file);
    expect(plan.action).toBe('confirm-unmarked-adoption');
    fixture.addOwner('Alpha/Alpha.md');
    await fixture.commands.runSetupExecuteCommand(plan);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    // This fixture shares its physical vault/root, including the newly reserved note.
    expect(await readdir(fixture.targetPath)).toEqual(['Alpha.md']);
  });

  it('refreshes vault UUID ownership after the imported marker scan', async () => {
    const fixture = await createFixture();
    await writeFile(fixture.markerPath, '');
    fixture.commands.withProgressModal = async <T>(_title: string, _description: string, operation: () => Promise<T>): Promise<T> => {
      const result = await operation();
      fixture.addOwner('Other.md', UUID);
      return result;
    };
    const plan = await fixture.commands.buildSetupPlanForFile(fixture.file);
    expect(plan.action).toBe('block');
    expect(plan.errors).toContain(`Marker UUID ${UUID} already belongs to a vault note.`);
  });

  it('blocks restoration when another note acquires its UUID during execution preflight', async () => {
    const fixture = await createFixture();
    await writeFile(fixture.markerPath, '');
    const plan = await fixture.commands.buildSetupPlanForFile(fixture.file);
    expect(plan.action).toBe('confirm-marker-restore');
    fixture.commands.withProgressModal = async <T>(_title: string, _description: string, operation: () => Promise<T>): Promise<T> => {
      const result = await operation();
      fixture.addOwner('Other.md', UUID);
      return result;
    };
    await fixture.commands.runSetupExecuteCommand(plan);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(fixture.frontmatter).toEqual({});
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it.each(['single', 'duplicate'])('blocks a %s UUID owner introduced during the restoration resume scan', async (ownership) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture, 'confirm-marker-restore');
    fixture.commands.withProgressModal = async <T>(_title: string, _description: string, operation: () => Promise<T>): Promise<T> => {
      const result = await operation();
      fixture.addOwner('Other.md', UUID);
      if (ownership === 'duplicate') {
        fixture.addOwner('Another.md', UUID);
      }
      return result;
    };
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(fixture.frontmatter).toEqual({});
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ completedAt: null, stage: 'frontmatter-write', uuid: UUID });
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it.each(['single', 'duplicate'])('rechecks a %s UUID owner immediately before writing note identity', async (ownership) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture, 'confirm-marker-restore');
    const buildOperations = fixture.commands.buildSetupExecutionOperations.bind(fixture.commands);
    vi.spyOn(fixture.commands, 'buildSetupExecutionOperations').mockImplementation(() => {
      const operations = buildOperations();
      return {
        ...operations,
        writeNoteUuid: async (current): Promise<void> => {
          fixture.addOwner('Other.md', UUID);
          if (ownership === 'duplicate') {
            fixture.addOwner('Another.md', UUID);
          }
          await operations.writeNoteUuid(current);
        }
      };
    });
    await fixture.commands.runSetupResumeCommand(journal);
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(fixture.frontmatter).toEqual({});
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ completedAt: null, stage: 'frontmatter-write', uuid: UUID });
    expect(openExternalFolderInFileManager).not.toHaveBeenCalled();
  });

  it.each(['initial', 'resume'])('blocks %s imported restoration when a legacy marker cannot be read', async (mode) => {
    const fixture = await createFixture();
    const journal = await interruptBeforeNote(fixture, 'confirm-marker-restore');
    const hiddenPath = path.join(fixture.root, 'Other');
    await mkdir(hiddenPath);
    await writeFile(path.join(hiddenPath, '.exnf'), UUID);
    const original = await vi.importActual<typeof import('./storage/scanExternalRoot.ts')>('./storage/scanExternalRoot.ts');
    const unreadableScan = await original.scanExternalRoot(fixture.root, {
      fileSystem: {
        readDirectoryEntries: async (directoryPath) => readdir(directoryPath, { encoding: 'utf8', withFileTypes: true }),
        readMarkerFile: async () => {
          throw new Error('read failed without an error code');
        },
        resolveRealPath: realpath
      }
    });
    expect(unreadableScan.duplicatePaths.size).toBe(0);
    vi.mocked(scanExternalRoot).mockResolvedValueOnce(unreadableScan);
    if (mode === 'initial') {
      expect((await fixture.commands.buildSetupPlanForFile(fixture.file)).action).toBe('block');
    } else {
      await fixture.commands.runSetupResumeCommand(journal);
    }
    expect(fixture.writeNote).not.toHaveBeenCalled();
    expect(await readSetupJournal(journal.journalPath)).toMatchObject({ stage: 'frontmatter-write', uuid: UUID });
  });

  async function createFixture(): Promise<SetupFixture> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'exnf-setup-command-'));
    roots.push(root);
    const targetPath = path.join(root, 'Alpha');
    await mkdir(targetPath);
    await writeFile(path.join(root, 'Alpha.md'), 'note without identity');
    const file = new TFile();
    file.path = 'Alpha.md';
    const files = [file];
    const frontmatter: Record<string, unknown> = {};
    const metadata = new Map([[file, frontmatter]]);
    const writeNote = vi.fn(async (note: TFile, update: (value: Record<string, unknown>) => void) => {
      update(metadata.get(note) ?? {});
    });
    const app = {
      fileManager: { processFrontMatter: writeNote },
      metadataCache: { getFileCache: (note: TFile) => ({ frontmatter: metadata.get(note) }) },
      vault: {
        adapter: {
          getBasePath: () => root,
          read: async (notePath: string) => {
            if (notePath !== file.path && files.some((candidate) => candidate.path === notePath && metadata.has(candidate))) {
              return readFile(path.join(root, notePath), 'utf8');
            }
            return notePath === file.path && typeof frontmatter['exnf'] === 'string' ? `---\nexnf: ${frontmatter['exnf']}\n---\n` : 'note without identity';
          }
        },
        configDir: '.test-config',
        getAbstractFileByPath: (notePath: string) => files.find((note) => note.path === notePath),
        getMarkdownFiles: () => files,
        read: async () => `---\nexnf: ${String(frontmatter['exnf'])}\n---\n`
      },
      workspace: { getLeavesOfType: () => [] }
    } as unknown as App;
    const plugin = new Plugin(app, { id: 'external-note-folders' } as PluginManifest);
    plugin.settings = { ...DEFAULT_SETTINGS, externalRootPath: root };
    const commands = plugin as unknown as SetupCommands;
    commands.withProgressModal = async <T>(_title: string, _description: string, operation: () => Promise<T>): Promise<T> => operation();
    return {
      addOwner: (notePath: string, uuid = OTHER_UUID): void => {
        const owner = new TFile();
        owner.path = notePath;
        files.push(owner);
        metadata.set(owner, { exnf: uuid });
        mkdirSync(path.dirname(path.join(root, notePath)), { recursive: true });
        writeFileSync(path.join(root, notePath), `---\nexnf: ${uuid}\n---\n`);
      },
      commands,
      file,
      frontmatter,
      markerPath: path.join(targetPath, `${UUID}.exnf`),
      plugin,
      root,
      targetPath,
      writeNote
    };
  }

  async function equivalentRoots(f: SetupFixture): Promise<{ first: string; second: string }> {
    const first = path.join(f.root, 'Caf\u00e9');
    const second = path.join(f.root, 'Cafe\u0301');
    await mkdir(first);
    await mkdir(second, { recursive: true });
    return { first: await realpath(first), second: await realpath(second) };
  }

  async function replaceDirectory(f: SetupFixture, folder: string): Promise<void> {
    await rename(folder, path.join(f.root, 'Previous'));
    await mkdir(folder);
    await writeFile(path.join(folder, 'unrelated.txt'), 'other');
  }

  async function recoveryFixture(): Promise<{
    candidate: OpenExternalFolderRecoveryPlan['candidateRows'][number];
    f: SetupFixture;
    modal: OpenRecoveryModalInput;
  }> {
    const f = await createFixture();
    f.file.path = 'Research.md';
    f.frontmatter['exnf'] = UUID;
    f.plugin.settings.automaticFolderSearch = true;
    f.plugin.settings.externalRootIgnorePatterns = [];
    const vault = f.plugin.app.vault;
    vault.adapter.list = async (): Promise<{ files: string[]; folders: string[] }> => ({
      files: vault.getMarkdownFiles().map((file) => file.path),
      folders: []
    });
    vault.adapter.read = async (file): Promise<string> => file === f.file.path ? `---\nexnf: ${UUID}\n---\n` : readFile(path.join(f.root, file), 'utf8');
    await mkdir(path.join(f.targetPath, 'Research'));
    vi.spyOn(f.commands, 'getActiveMarkdownFile').mockReturnValue(f.file);
    const progress = vi.spyOn(NavigationUi.prototype, 'progress').mockReturnValue(() => undefined);
    try {
      await f.commands.runOpenExternalFolderCommand();
    } finally {
      progress.mockRestore();
    }
    const modal = recovery.mock.calls[0]![0];
    expect(modal.plan.canCreateExpected).toBe(true);
    const candidate = modal.plan.candidateRows[0]!;
    expect(candidate).toMatchObject({ markerMessage: null, markerStatus: 'unmarked' });
    return { candidate, f, modal };
  }

  async function interruptBeforeNote(
    fixture: SetupFixture,
    action: Exclude<SetupJournal['action'], 'create-missing-marker'> = 'confirm-unmarked-adoption'
  ): Promise<{ journalPath: string } & SetupJournal> {
    if (action === 'confirm-marker-restore') {
      await writeFile(fixture.markerPath, '');
    }
    fixture.writeNote.mockRejectedValueOnce(new Error('simulated frontmatter failure'));
    const plan: SetupPlan = {
      action,
      errors: [],
      externalRootPath: fixture.root,
      ignoredDirectoryCount: 0,
      legacyMarkerPaths: [],
      mutationSequence: 0,
      notePath: 'Alpha.md',
      targetPath: fixture.targetPath,
      uuid: UUID
    };
    const result = await executeSetupPlan({
      journalRootPath: path.join(fixture.root, 'journals'),
      operations: fixture.commands.buildSetupExecutionOperations(),
      plan
    });
    expect(result.succeeded).toBe(false);
    expect(result.journal.stage).toBe('frontmatter-write');
    fixture.writeNote.mockClear();
    return { ...result.journal, journalPath: result.journalPath };
  }
});
