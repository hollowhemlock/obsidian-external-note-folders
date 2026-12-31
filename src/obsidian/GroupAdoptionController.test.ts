import type {
  App,
  PluginManifest
} from 'obsidian';

import { execFile } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  statSync
} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { TFile } from 'obsidian';
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';
import {
  parse,
  stringify
} from 'yaml';

import type { AuditSnapshot } from '../core/auditTypes.ts';
import type { GroupAdoptionPlan } from '../core/groupAdoption.ts';
import type { GroupAdoptionHost } from './GroupAdoptionController.ts';

import { buildNoteRepair } from '../core/folderRepair.ts';
import { buildLeafReport } from '../core/leafReport.ts';
import { mergeVerifiedEvidence } from '../core/verifiedBindingChange.ts';
import { Plugin } from '../Plugin.ts';
import { inspectAdoption } from '../storage/adoptionInspection.ts';
// eslint-disable-next-line import-x/no-namespace -- Observe the shared inspection boundary without replacing its implementation.
import * as adoptionInspection from '../storage/adoptionInspection.ts';
import { scanAdoptionAudit } from '../storage/auditScan.ts';
import {
  createGroupJournal,
  readGroupJournal,
  saveGroupJournal
} from '../storage/groupAdoptionJournal.ts';
import { findKnownMarkerConflicts } from '../storage/markerRepairInspection.ts';
import { ExternalScanCoordinator } from './ExternalScanCoordinator.ts';
import { FolderLocations } from './FolderLocations.ts';
import { GroupAdoptionController } from './GroupAdoptionController.ts';
import { checkSetupAdoption } from './setupAdoption.ts';

const moveMessage = vi.hoisted(() => vi.fn());
const moveNotice = vi.hoisted(() => vi.fn());
const confirmMove = vi.hoisted(() => ({ disabled: false, onclick: undefined as (() => void) | undefined }));
vi.mock('obsidian', async (importOriginal) => ({
  ...await importOriginal<typeof import('obsidian')>(),
  Modal: class {
    public close = vi.fn();
    public contentEl = {
      createDiv: (): unknown => ({ empty: vi.fn() }),
      createEl: (tag: string, options?: { text: string }): unknown => {
        if (tag === 'p' && options?.text) {
          moveMessage(options.text);
        }
        return options?.text === 'Confirm move' ? confirmMove : { createEl: vi.fn(), empty: vi.fn(), setText: moveMessage };
      },
      querySelectorAll: (): never[] => []
    };

    public open = vi.fn();
    public titleEl = { setText: vi.fn() };
  },
  Notice: moveNotice,
  parseYaml: (text: string): unknown => parse(text)
}));

describe('folder adoption controller recovery', () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })));
  });

  async function fixture(): Promise<ReturnType<typeof createFixture>> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'exnf-controller-'));
    roots.push(root);
    await mkdir(path.join(root, 'vault'));
    await mkdir(path.join(root, 'external', 'Group'), { recursive: true });
    return createFixture(root);
  }

  it('measures adoption preview and confirmation across representative scopes', async () => {
    const original = inspectAdoption;
    const measured = vi.spyOn(adoptionInspection, 'inspectAdoption');
    const samples: { directories: number; milliseconds: number; notes: number }[] = [];
    measured.mockImplementation(async (input) => {
      const start = performance.now();
      const result = await original(input);
      samples.push({
        directories: result.snapshot.folders.length,
        ...result.snapshot.work,
        milliseconds: performance.now() - start,
        notes: result.snapshot.notes.length
      });
      return result;
    });
    try {
      for (const scenario of ['ordinary', 'repository', 'large-vault', 'relocation']) {
        const f = await fixture();
        if (scenario === 'repository') {
          await promisify(execFile)('git', ['init', f.folder]);
          await writeFile(path.join(f.folder, '.gitignore'), 'node_modules/\n');
          await mkdir(path.join(f.folder, 'node_modules'));
        }
        if (scenario === 'large-vault') {
          for (let index = 0; index < 600; index++) {
            await f.addNote(`Notes/note-${String(index)}.md`, `---\ntitle: Note ${String(index)}\n---\n${'Content. '.repeat(100)}`);
          }
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          const folder = attempt ? path.join(path.dirname(f.folder), 'Second') : f.folder;
          await mkdir(folder, { recursive: true });
          const source = scenario === 'relocation' ? `Source${String(attempt)}.md` : null;
          if (source) {
            await f.addNote(source, 'Original content');
          }
          samples.length = 0;
          const start = performance.now();
          const preview = await f.controller.preview(folder, source, !!source, new AbortController().signal);
          const previewMs = performance.now() - start;
          const confirmStart = performance.now();
          await f.controller.execute(preview.plan, preview.content);
          expect(samples.length).toBeLessThanOrEqual(scenario === 'relocation' ? 6 : 5);
          console.debug(
            '[external-note-folders] ADOPTION_BENCHMARK',
            JSON.stringify({ attempt, confirmationMs: performance.now() - confirmStart, previewMs, scans: samples, scenario })
          );
        }
      }
    } finally {
      measured.mockRestore();
    }
  }, 60_000);

  it('checks suggestion candidates locally without running previews or writing', async () => {
    const f = await fixture();
    await f.addNote('Group.md', 'Plain note');
    await f.addNote('Other/Group.md', '---\nexnf: invalid\n---\n');
    vi.spyOn(f.controller, 'choices').mockReturnValue([{ aliases: [], path: 'Group.md' }, { aliases: [], path: 'Other/Group.md' }, {
      aliases: [],
      path: 'Unreadable/Group.md'
    }]);
    const preview = vi.spyOn(f.controller, 'preview');
    const suggestions = await f.controller.suggestions(f.folder, new AbortController().signal);
    expect(suggestions).toMatchObject([
      { path: 'Group.md', reason: 'Exact path', restriction: '', unresolved: false },
      { path: 'Other/Group.md', restriction: 'Invalid external folder identifier', unresolved: false },
      { path: 'Unreadable/Group.md', unresolved: true }
    ]);
    expect(preview).not.toHaveBeenCalled();
    expect(await readdir(f.folder)).toEqual([]);
    expect(f.processFrontMatter).not.toHaveBeenCalled();
  });

  it('keeps a completed journal complete when report publication fails', async () => {
    const f = await fixture();
    f.completed.mockImplementationOnce(() => {
      throw new Error('Presentation failed');
    });
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    await expect(f.controller.executeForDialog(preview.plan, null)).resolves.toEqual({ kind: 'complete' });
    expect(await f.controller.pending()).toEqual([]);
    expect(await readdir(f.folder)).toEqual([`${preview.plan.uuid}.exnf`]);
  });

  it('publishes verified identities without requiring another report scan', async () => {
    const f = await fixture();
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    await f.controller.execute(preview.plan, null);
    expect(f.completed).toHaveBeenCalledOnce();
    const change = f.completed.mock.calls[0]?.[0];
    expect(change?.evidence.notes).toContainEqual(expect.objectContaining({ relativePath: 'Group.md', uuid: preview.plan.uuid }));
    expect(change?.evidence.markers).toContainEqual(expect.objectContaining({ uuid: preview.plan.uuid }));
    expect(await f.controller.pending()).toEqual([]);
  });

  it('adopts a project around Git exclusions without inspecting unrelated repositories', async () => {
    const f = await fixture();
    const run = promisify(execFile);
    await run('git', ['init', f.folder]);
    await writeFile(path.join(f.folder, '.gitignore'), 'build/\n.dart_tool/\nwindows/flutter/ephemeral/\n');
    for (const name of ['build', '.dart_tool', 'windows/flutter/ephemeral']) {
      await mkdir(path.join(f.folder, name), { recursive: true });
      await writeFile(path.join(f.folder, name, 'fixture.exnf'), 'ignored fixture');
    }
    const unrelated = path.join(path.dirname(f.folder), 'broken');
    await mkdir(unrelated);
    await writeFile(path.join(unrelated, '.git'), 'gitdir: missing-metadata');
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    expect(preview.plan.inspectionPolicy?.omissions).toHaveLength(4);
    await f.controller.execute(preview.plan, preview.content);
    expect(await readdir(f.folder)).toContain(`${preview.plan.uuid}.exnf`);
    expect(await readFile(f.absolute('Group.md'), 'utf8')).toContain(preview.plan.uuid);
  });

  it.each([null, 'Old.md'])('rejects a replacement directory after preview and on resume for %s', async (source) => {
    const f = await fixture();
    const content = '---\nexnf: 11111111-1111-4111-8111-111111111111\n---\nBody';
    if (source) {
      await f.addNote(source, content);
    }
    const { file, plan } = await f.prepare(source);
    const original = path.join(path.dirname(f.folder), 'Original');
    await rename(f.folder, original);
    await mkdir(f.folder);
    await writeFile(path.join(f.folder, 'data.txt'), 'Unrelated');

    await expect(f.controller.execute(plan, source ? content : null)).rejects.toThrow('directory changed');
    expect(await f.controller.pending()).toEqual([]);
    await expect(f.controller.resume(file)).rejects.toThrow('directory changed');
    expect((await readGroupJournal(file)).stage).toBe('marker');
    expect(await readdir(original)).toEqual([]);
    expect(await readdir(f.folder)).toEqual(['data.txt']);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.processFrontMatter).not.toHaveBeenCalled();
  });

  it('blocks overlapping pending adoption before creating a second operation', async () => {
    const f = await fixture();
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    f.create.mockRejectedValueOnce(new Error('Interrupted'));
    await expect(f.controller.execute(preview.plan, null)).rejects.toThrow('Interrupted');
    const pending = await f.controller.pending();
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal)).rejects.toThrow('pending adoption');
    await expect(f.controller.execute(preview.plan, null)).rejects.toThrow('pending adoption');
    expect(await f.controller.pending()).toEqual(pending);
  });

  it('confirms changed omissions and resumes the same operation after marker creation', async () => {
    const f = await fixture();
    await promisify(execFile)('git', ['init', f.folder]);
    await mkdir(path.join(f.folder, 'build'));
    await writeFile(path.join(f.folder, '.gitignore'), 'build/\n');
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    f.create.mockRejectedValueOnce(new Error('Interrupted after marker'));
    await expect(f.controller.execute(preview.plan, null)).rejects.toThrow('Interrupted');
    const [file] = await f.controller.pending();
    const before = await readGroupJournal(file!);
    const marker = path.join(f.folder, `${preview.plan.uuid}.exnf`);
    const bytes = await readFile(marker, 'utf8');
    await mkdir(path.join(f.folder, 'dist'));
    await writeFile(path.join(f.folder, '.gitignore'), 'build/\ndist/\n');
    await expect(f.controller.resume(file!)).rejects.toThrow('Excluded locations changed');
    expect(await readGroupJournal(file!)).toEqual(before);
    const checked = await inspectAdoption({
      externalRoot: path.dirname(f.folder),
      ignorePatterns: [],
      knownMarkerPaths: [],
      targets: [f.folder],
      templatePatterns: [],
      vaultRoot: f.absolute('')
    });
    await f.controller.resume(file!, [], checked.inspectionPolicy);
    expect(await readGroupJournal(file!)).toMatchObject({ plan: { inspectionPolicy: checked.inspectionPolicy, uuid: preview.plan.uuid }, stage: 'complete' });
    expect(await readFile(marker, 'utf8')).toBe(bytes);
    expect((await readdir(f.folder)).filter((name) => name.endsWith('.exnf'))).toEqual([`${preview.plan.uuid}.exnf`]);
  });

  it.each([
    ['Group/Child.md', 'Group'],
    ['Group.md', 'Group/Child']
  ])('binds %s in place to %s and resumes only its own marker after a Status scan', async (note, selected) => {
    const f = await fixture();
    const root = path.dirname(f.folder);
    const folder = path.join(root, selected);
    await mkdir(folder, { recursive: true });
    await f.addNote(note, 'Keep this note');
    const plugin = new Plugin(f.app, { id: 'review' } as PluginManifest);
    plugin.settings = { ...plugin.settings, externalRootPath: root };
    const commands = plugin as unknown as {
      assertNoKnownConflict: NonNullable<GroupAdoptionHost['assertNoKnownConflict']>;
      observeAudit: (scan: AuditSnapshot['external']) => Promise<void>;
    };
    f.assertNoKnownConflict.mockImplementation((...args) => commands.assertNoKnownConflict(...args));
    f.observed.mockImplementation(async (snapshot) => commands.observeAudit(snapshot.external));
    const { content, plan } = await f.controller.preview(folder, note, false, new AbortController().signal);
    f.processFrontMatter.mockRejectedValueOnce(new Error('Interrupted note write'));
    await expect(f.controller.execute(plan, content)).rejects.toThrow('Interrupted note write');
    const [file] = await f.controller.pending();
    const marker = path.join(folder, `${plan.uuid}.exnf`);
    await writeFile(marker, 'original marker');
    const other = path.join(root, 'Other');
    await mkdir(other);
    const copy = path.join(other, `${plan.uuid}.exnf`);
    await writeFile(copy, '');
    await commands.observeAudit((await scanAdoptionAudit(f.absolute(''), root, { statusScanMode: 'unfiltered' })).external);
    await expect(f.controller.resume(file!)).rejects.toThrow(other);
    expect(await readFile(f.absolute(note), 'utf8')).toBe('Keep this note');
    await rm(copy);
    await f.controller.resume(file!);
    expect(await readFile(f.absolute(note), 'utf8')).toContain(`exnf: ${plan.uuid}`);
    expect(await readFile(marker, 'utf8')).toBe('original marker');
    expect(f.renameFile).not.toHaveBeenCalled();
    expect(await f.controller.pending()).toEqual([]);
  });

  it('rechecks remembered markers after Status closes at preview, confirmation and resume without a root scan', async () => {
    const f = await fixture();
    await promisify(execFile)('git', ['init', f.folder]);
    const ignored = path.join(f.folder, 'build');
    await mkdir(ignored);
    await writeFile(path.join(f.folder, '.gitignore'), 'build/\n');
    const marker = path.join(ignored, '11111111-1111-4111-8111-111111111111.exnf');
    await writeFile(marker, '');
    f.assertNoKnownConflict.mockImplementation(async (root, target, uuid) => {
      if ((await findKnownMarkerConflicts(root, target, uuid ?? '', [ignored])).length) {
        throw new Error('Known marker conflict');
      }
    });
    const signal = new AbortController().signal;
    await expect(f.controller.preview(f.folder, null, false, signal)).rejects.toThrow('Known marker conflict');
    await rm(marker);
    const { plan } = await f.controller.preview(f.folder, null, false, signal);
    await writeFile(marker, '');
    await expect(f.controller.execute(plan, null)).rejects.toThrow('Known marker conflict');
    expect(f.assertNoKnownConflict).toHaveBeenLastCalledWith(plan.externalRoot, f.folder, plan.uuid);
    const file = await createGroupJournal(path.join(f.absolute(''), 'journals'), plan, null);
    await expect(f.controller.resume(file)).rejects.toThrow('Known marker conflict');
    expect(f.observed).not.toHaveBeenCalled();
    expect(await readdir(f.folder)).not.toContain(`${plan.uuid}.exnf`);
    expect(f.create).not.toHaveBeenCalled();
  });

  it('rechecks known conflicting markers beneath newly excluded directories on resume', async () => {
    const f = await fixture();
    await promisify(execFile)('git', ['init', f.folder]);
    const build = path.join(f.folder, 'build');
    await mkdir(build);
    await writeFile(path.join(f.folder, '.gitignore'), 'build/\n');
    const known = path.join(build, 'malformed.exnf');
    await writeFile(known, 'fixture');
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal, [known])).rejects.toThrow('Conflicting marker');
    await rm(known);
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal, [known]);
    f.create.mockRejectedValueOnce(new Error('Interrupted'));
    await expect(f.controller.execute(preview.plan, null)).rejects.toThrow('Interrupted');
    const [file] = await f.controller.pending();
    await writeFile(known, 'returned');
    await expect(f.controller.resume(file!)).rejects.toThrow('Conflicting marker');
    expect((await readGroupJournal(file!)).plan.inspectionPolicy?.knownMarkerPaths).toEqual([known]);
    await rm(known);
    // A non-directory replacement cannot safely disprove the known evidence.
    await rm(build, { recursive: true });
    await writeFile(build, 'replacement');
    await expect(f.controller.resume(file!)).rejects.toThrow('Unchecked evidence');
  });

  it('keeps ignored targets, included markers, and identified reservations unavailable', async () => {
    const f = await fixture();
    await promisify(execFile)('git', ['init', f.folder]);
    const ignored = path.join(f.folder, 'build');
    await mkdir(ignored);
    await writeFile(path.join(f.folder, '.gitignore'), 'build/\n*.exnf\n');
    await expect(f.controller.preview(ignored, null, false, new AbortController().signal)).rejects.toThrow('Unchecked evidence');
    const marker = path.join(f.folder, 'malformed.exnf');
    await writeFile(marker, '');
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal)).rejects.toThrow('Conflicting marker');
    await rm(marker);
    await f.addNote('Group/build.md', '---\nexnf: 11111111-1111-4111-8111-111111111111\n---\n');
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal)).rejects.toThrow('reserves this branch');
  });

  it('blocks included links, tracked markers and required repository failures, while honoring intentional link exclusions', async () => {
    const f = await fixture();
    const run = promisify(execFile);
    await run('git', ['init', f.folder]);
    const sibling = path.join(path.dirname(f.folder), 'unrelated');
    await mkdir(sibling);
    await symlink(sibling, path.join(f.folder, 'linked'), 'junction');
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal)).rejects.toThrow('Unchecked evidence');
    await writeFile(path.join(f.folder, '.gitignore'), 'linked\nbuild/\n');
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal)).resolves.toBeDefined();
    await mkdir(path.join(f.folder, 'build'));
    const marker = path.join(f.folder, 'build', '11111111-1111-4111-8111-111111111111.exnf');
    await writeFile(marker, '');
    await run('git', ['-C', f.folder, 'add', '-f', marker]);
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal)).rejects.toThrow('Conflicting marker');
    const requiredRepo = path.join(sibling, 'broken');
    await mkdir(requiredRepo);
    await writeFile(path.join(requiredRepo, '.git'), 'gitdir: missing');
    await expect(f.controller.preview(requiredRepo, null, false, new AbortController().signal)).rejects.toThrow('Unchecked evidence');
    const abort = new AbortController();
    abort.abort();
    await expect(f.controller.preview(f.folder, null, false, abort.signal)).rejects.toThrow();
    expect(await f.controller.pending()).toEqual([]);
  });

  it('shares setup checks with selected-folder adoption and verifies existing effects after interruption', async () => {
    const f = await fixture();
    await promisify(execFile)('git', ['init', f.folder]);
    await mkdir(path.join(f.folder, 'build'));
    await writeFile(path.join(f.folder, '.gitignore'), 'build/\n');
    await writeFile(path.join(f.folder, 'build', 'ignored.exnf'), '');
    const source = '---\ntitle: Keep\n---\nBody';
    await f.addNote('Group.md', source);
    const input = {
      externalRoot: path.dirname(f.folder),
      ignorePatterns: [],
      knownMarkerPaths: [],
      mutationSequence: 0,
      notePath: 'Group.md',
      templatePatterns: [],
      vaultRoot: f.absolute('')
    };
    const setup = await checkSetupAdoption(f.app, input);
    if (!setup.uuid) {
      throw new Error('Missing planned UUID');
    }
    const selected = await f.controller.preview(f.folder, 'Group.md', false, new AbortController().signal);
    expect(setup.inspectionPolicy).toEqual(selected.plan.inspectionPolicy);
    expect(setup.action).toBe('confirm-unmarked-adoption');
    await writeFile(path.join(f.folder, `${setup.uuid}.exnf`), 'existing bytes');
    await f.writeFrontmatter(noteFile('Group.md'), (metadata) => {
      metadata['exnf'] = setup.uuid;
    });
    const resume = { ...input, resume: true, sourceContent: source, uuid: setup.uuid };
    expect((await checkSetupAdoption(f.app, resume)).uuid).toBe(setup.uuid);
    await f.addNote('Other.md', `---\nexnf: ${setup.uuid}\n---\n`);
    await expect(checkSetupAdoption(f.app, resume)).rejects.toThrow('UUID is already used');
    await f.addNote('Other.md', 'Unassigned');
    await f.addNote('Group.md', source.replace('Body', 'Edited'));
    await expect(checkSetupAdoption(f.app, resume)).rejects.toThrow('Note changed');
    expect(await readFile(path.join(f.folder, `${setup.uuid}.exnf`), 'utf8')).toBe('existing bytes');
  });

  it.each(['beside', 'inside'] as const)('keeps the confirmed %s layout on resume after the default changes', async (layout) => {
    const f = await fixture();
    const other = layout === 'inside' ? 'beside' : 'inside';
    const destination = layout === 'inside' ? 'Group/Group.md' : 'Group.md';
    const alternative = layout === 'inside' ? 'Group.md' : 'Group/Group.md';
    const preference = vi.spyOn(f.controller, 'noteLayout').mockReturnValue(layout);
    const signal = new AbortController().signal;
    const [preview, override] = await Promise.all([
      f.controller.preview(f.folder, null, false, signal),
      f.controller.preview(f.folder, null, false, signal, [], other)
    ]);
    expect(preview.plan.notePath).toBe(destination);
    expect(override.plan.notePath).toBe(alternative);
    expect(f.controller.noteLayout()).toBe(layout);
    f.create.mockRejectedValueOnce(new Error('Interrupted creation'));
    const result = await f.controller.executeForDialog(preview.plan, preview.content);
    if (result.kind !== 'pending') {
      throw new Error('Expected an interrupted operation.');
    }
    preference.mockReturnValue(other);
    await f.controller.resume(result.journal);
    expect(await readFile(f.absolute(destination), 'utf8')).toContain(preview.plan.uuid);
    expect(existsSync(f.absolute(alternative))).toBe(false);
    expect(await f.controller.pending()).toEqual([]);
  });

  it('blocks a new competing owner on confirmation and resume without writing a marker', async () => {
    const f = await fixture();
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    await f.addNote('Group/Group.md', 'Other');
    await expect(f.controller.execute(preview.plan, preview.content)).rejects.toThrow('same target');
    const file = await createGroupJournal(path.join(path.dirname(f.folder), 'journals'), preview.plan, preview.content);
    await expect(f.controller.resume(file)).rejects.toThrow('same target');
    expect((await readGroupJournal(file)).stage).toBe('marker');
    expect(await readdir(f.folder)).toEqual([]);
    expect(f.create).not.toHaveBeenCalled();
    expect(await readFile(f.absolute('Group/Group.md'), 'utf8')).toBe('Other');
  });

  it('leaves the confirmed marker and journal intact if an owner appears after an interrupted creation', async () => {
    const f = await fixture();
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal, [], 'inside');
    f.create.mockRejectedValueOnce(new Error('Interrupted creation'));
    const result = await f.controller.executeForDialog(preview.plan, preview.content);
    if (result.kind !== 'pending') {
      throw new Error('Expected an interrupted operation.');
    }
    await f.addNote('Group.md', 'Other');
    await expect(f.controller.resume(result.journal)).rejects.toThrow('same target');
    expect(await readdir(f.folder)).toEqual([`${preview.plan.uuid}.exnf`]);
    expect(await f.controller.pending()).toContain(result.journal);
    expect(existsSync(f.absolute('Group/Group.md'))).toBe(false);
    expect(await readFile(f.absolute('Group.md'), 'utf8')).toBe('Other');
  });

  it('retains markers from a rejected scoped preview without a full scan', async () => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const child = path.join(f.folder, 'Archive');
    await mkdir(child);
    await writeFile(path.join(child, `${uuid}.exnf`), '');
    await expect(f.controller.preview(f.folder, null, false, new AbortController().signal)).rejects.toThrow('Conflicting marker');
    expect(f.observed).toHaveBeenCalledOnce();
    expect(f.observed.mock.calls[0]?.[0].external.bindings.get(uuid)).toBe(child);
  });

  it('publishes duplicate marker sightings even when a repair or adoption preview is rejected', async () => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    await f.addNote('Old.md', `---\nexnf: ${uuid}\n---\n`);
    const copy = path.join(path.dirname(f.folder), 'Copy');
    await mkdir(copy);
    for (const folder of [f.folder, copy]) {
      await writeFile(path.join(folder, `${uuid}.exnf`), '');
    }
    await expect(f.controller.repair(f.folder, 'external')).rejects.toThrow('unique');
    await expect(f.controller.preview(f.folder, 'Old.md', true, new AbortController().signal)).rejects.toThrow('Conflicting marker');
    expect(f.observed).toHaveBeenCalledTimes(2);
    for (const [snapshot] of f.observed.mock.calls) {
      expect(snapshot.external.duplicatePaths.get(uuid)?.sort()).toEqual([f.folder, copy].sort());
    }
    const abort = new AbortController();
    abort.abort();
    await expect(f.controller.preview(f.folder, 'Old.md', true, abort.signal)).rejects.toThrow();
    expect(f.observed).toHaveBeenCalledTimes(2);
  });

  it.each(['adopt', 'move note'])('retains Status evidence through %s preview, confirmation and resume for an existing UUID', async (action) => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const content = `---\nexnf: ${uuid}\n---\nBody`;
    await f.addNote('Old.md', content);
    const signal = new AbortController().signal;
    async function preview(): Promise<GroupAdoptionPlan> {
      return (await f.controller.preview(f.folder, 'Old.md', false, signal)).plan;
    }
    if (action === 'move note') {
      await writeFile(path.join(f.folder, `${uuid}.exnf`), 'Original');
    }
    const plan = action === 'move note'
      ? buildNoteRepair(await scanAdoptionAudit(f.absolute(''), path.dirname(f.folder)), f.folder, { aliases: [], path: 'Old.md' }, 0, [])
      : await preview();
    const file = await createGroupJournal(path.join(f.absolute(''), 'journals'), plan, content);
    const malformed = await rememberChangedCopy(f, uuid);
    if (action === 'move note') {
      await f.controller.repair(f.folder, 'note');
      expect(confirmMove.disabled).toBe(true);
      expect(moveMessage).toHaveBeenLastCalledWith(expect.stringContaining(malformed));
    } else {
      await expect(preview()).rejects.toThrow(malformed);
    }
    await expect(f.controller.execute(plan, content)).rejects.toThrow(malformed);
    await expect(f.controller.resume(file)).rejects.toThrow(malformed);
    expect((await readGroupJournal(file)).stage).toBe('marker');
    expect(await readdir(f.folder)).toEqual(action === 'move note' ? [`${uuid}.exnf`] : []);
    expect(await readFile(f.absolute('Old.md'), 'utf8')).toBe(content);
    expect(f.processFrontMatter).not.toHaveBeenCalled();
    expect(f.renameFile).not.toHaveBeenCalled();
    expect(await f.controller.pending()).toEqual([]);
  });

  async function driftedBinding(): Promise<{ content: string; f: ReturnType<typeof createFixture>; marker: string }> {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const content = `---\nexnf: ${uuid}\n---\nBody`;
    const marker = `${uuid}.exnf`;
    await f.addNote('Old.md', content);
    await writeFile(path.join(f.folder, marker), 'Original');
    confirmMove.disabled = false;
    confirmMove.onclick = undefined;
    moveMessage.mockClear();
    moveNotice.mockClear();
    return { content, f, marker };
  }

  function unreadableDirectory(location: string): (snapshot: AuditSnapshot) => void {
    return (snapshot) => {
      const reason = 'Directory could not be read.';
      snapshot.issues.push({ kind: 'directory', location, reason, scope: 'external', unchecked: true });
      snapshot.external.skippedDirectories.push({ location, message: reason });
    };
  }

  describe.each(['external', 'note'] as const)('selected %s move', (direction) => {
    it.each(['read', 'repository'])('warns about an unrelated %s failure and completes the confirmed move', async (failure) => {
      const { content, f, marker } = await driftedBinding();
      const root = path.dirname(f.folder);
      const unrelated = path.join(root, 'Group-backup');
      await mkdir(unrelated);
      if (failure === 'repository') {
        await writeFile(path.join(unrelated, '.git'), 'gitdir: missing-metadata');
        const status = await scanAdoptionAudit(f.absolute(''), root, { statusScanMode: 'filtered' });
        expect(status.issues).toContainEqual(expect.objectContaining({ code: 'git-repository-unavailable', location: unrelated }));
        await f.controller.repair(f.folder, direction, status.issues);
      } else {
        f.observed.mockImplementation(unreadableDirectory(unrelated));
        await f.controller.repair(f.folder, direction);
      }
      expect(moveMessage).toHaveBeenCalledWith(expect.stringMatching(/scan gap/iu));
      expect(confirmMove.disabled).toBe(false);
      expect(f.renameFile).not.toHaveBeenCalled();
      expect(await readFile(path.join(f.folder, marker), 'utf8')).toBe('Original');
      confirmMove.onclick?.();
      if (direction === 'external') {
        await vi.waitFor(() => {
          expect(f.refresh).toHaveBeenCalledExactlyOnceWith(false, false);
        });
        expect(await readFile(path.join(root, 'Old', marker), 'utf8')).toBe('Original');
        expect(await readFile(f.absolute('Old.md'), 'utf8')).toBe(content);
      } else {
        await vi.waitFor(() => {
          expect(f.completed).toHaveBeenCalledOnce();
        });
        expect(await readFile(f.absolute('Group.md'), 'utf8')).toContain(path.basename(marker, '.exnf'));
        expect(await readFile(path.join(f.folder, marker), 'utf8')).toBe('Original');
        if (failure === 'read') {
          expect(f.completed.mock.calls[0]?.[0].evidence.issues).toContainEqual(expect.objectContaining({ location: unrelated, unchecked: true }));
        }
      }
      expect(await f.controller.pending()).toEqual([]);
    });

    it('blocks a second move through a failed repository after an unrelated note moves', async () => {
      const { f } = await driftedBinding();
      const root = path.dirname(f.folder);
      const second = path.join(root, 'Second');
      const broken = path.join(second, 'broken-worktree');
      const uuid = '22222222-2222-4222-8222-222222222222';
      await f.addNote('SecondOld.md', `---\nexnf: ${uuid}\n---\n`);
      await mkdir(broken, { recursive: true });
      await writeFile(path.join(second, `${uuid}.exnf`), '');
      await writeFile(path.join(broken, '.git'), 'gitdir: missing-metadata');
      const status = await scanAdoptionAudit(f.absolute(''), root, { statusScanMode: 'filtered' });
      await expect(f.controller.repair(second, direction, status.issues)).rejects.toThrow(broken);

      await f.controller.repair(f.folder, 'note', status.issues);
      expect(confirmMove.disabled).toBe(false);
      confirmMove.onclick?.();
      await vi.waitFor(() => {
        expect(f.completed).toHaveBeenCalledOnce();
      });
      const working = mergeVerifiedEvidence(status, f.completed.mock.calls[0]![0]);
      expect(working.issues).toContainEqual(expect.objectContaining({ code: 'git-repository-unavailable', location: broken }));
      expect(buildLeafReport(working).tree?.find((node) => node.folderPath === second)?.evidence?.confidence).toBe('provisional');
      await expect(f.controller.repair(second, direction, working.issues)).rejects.toThrow(broken);
      expect(f.renameFile).toHaveBeenCalledOnce();
      expect(f.checkMove).not.toHaveBeenCalled();

      await rename(path.join(broken, '.git'), path.join(broken, 'invalid-gitfile'));
      await promisify(execFile)('git', ['init', broken]);
      const verified = await scanAdoptionAudit(f.absolute(''), root, { statusScanMode: 'filtered' });
      const resolved = mergeVerifiedEvidence(working, { ...f.completed.mock.calls[0]![0], evidence: verified });
      expect(resolved.issues.some((issue) => issue.code === 'git-repository-unavailable')).toBe(false);
    });

    it('warns and continues when an unrelated gap first appears at confirmation', async () => {
      const { f } = await driftedBinding();
      await f.controller.repair(f.folder, direction);
      const gap = path.join(path.dirname(f.folder), 'Unrelated');
      f.observed.mockImplementation(unreadableDirectory(gap));
      confirmMove.onclick?.();
      await vi.waitFor(() => {
        expect(direction === 'external' ? f.refresh : f.completed).toHaveBeenCalledOnce();
      });
      expect(moveNotice).toHaveBeenCalledWith(expect.stringContaining(gap));
    });

    it('blocks a failed Status repository check covering a remembered UUID copy', async () => {
      const { f, marker } = await driftedBinding();
      const root = path.dirname(f.folder);
      const location = path.join(root, 'Archive');
      f.knownFolders.mockReturnValue([path.join(location, 'Copy')]);
      await expect(f.controller.repair(f.folder, direction, [
        { code: 'git-repository-unavailable', kind: 'directory', location, reason: 'Invalid gitfile', scope: 'external', unchecked: true }
      ])).rejects.toThrow(location);
      expect(f.knownFolders).toHaveBeenCalledWith(root, path.basename(marker, '.exnf'));
      expect(confirmMove.onclick).toBeUndefined();
    });

    it('refuses a new scan gap beneath the selected folder at confirmation', async () => {
      const { content, f, marker } = await driftedBinding();
      await f.controller.repair(f.folder, direction);
      expect(confirmMove.disabled).toBe(false);
      const blocked = path.join(f.folder, 'Unreadable');
      f.observed.mockImplementation(unreadableDirectory(blocked));
      confirmMove.onclick?.();
      await vi.waitFor(() => {
        expect(moveMessage).toHaveBeenCalledWith(expect.stringContaining(blocked));
      });
      expect(f.processFrontMatter).not.toHaveBeenCalled();
      expect(f.renameFile).not.toHaveBeenCalled();
      expect(f.checkMove).not.toHaveBeenCalled();
      expect(await readFile(path.join(f.folder, marker), 'utf8')).toBe('Original');
      expect(await readFile(f.absolute('Old.md'), 'utf8')).toBe(content);
      expect(await f.controller.pending()).toEqual([]);
    });
  });

  it('protects the original note path during recovery and resumes through unrelated gaps', async () => {
    const { content, f, marker } = await driftedBinding();
    const root = path.dirname(f.folder);
    const scan = await scanAdoptionAudit(f.absolute(''), root);
    const plan = buildNoteRepair(scan, f.folder, { aliases: [], path: 'Old.md' }, 0, []);
    const file = await createGroupJournal(path.join(f.absolute(''), 'journals'), plan, content);
    const blocked = path.join(root, 'Old', 'Unreadable');
    f.observed.mockImplementationOnce(unreadableDirectory(blocked));
    await expect(f.controller.resume(file)).rejects.toThrow(blocked);
    expect((await readGroupJournal(file)).stage).toBe('marker');
    expect(f.processFrontMatter).not.toHaveBeenCalled();
    expect(f.renameFile).not.toHaveBeenCalled();

    f.observed.mockImplementation(unreadableDirectory(path.join(root, 'Other')));
    await f.controller.resume(file);
    expect((await readGroupJournal(file)).stage).toBe('complete');
    expect(f.renameFile).toHaveBeenCalledOnce();
    expect(await readFile(path.join(f.folder, marker), 'utf8')).toBe('Original');
  });

  it('never recreates a missing marker when resuming a note-only repair', async () => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const content = `---\nexnf: ${uuid}\n---\nBody`;
    const marker = path.join(f.folder, `${uuid}.exnf`);
    await f.addNote('Old.md', content);
    await writeFile(marker, 'Original');
    const scan = await scanAdoptionAudit(f.absolute(''), path.dirname(f.folder));
    const plan = buildNoteRepair(scan, f.folder, { aliases: [], path: 'Old.md' }, 0, []);
    const file = await createGroupJournal(path.join(f.absolute(''), 'journals'), plan, content);
    const saved = path.join(f.folder, 'saved-marker.txt');
    await rename(marker, saved);

    await expect(f.controller.resume(file)).rejects.toThrow('Marker');
    expect((await readGroupJournal(file)).stage).toBe('marker');
    expect(existsSync(marker)).toBe(false);
    expect(await readFile(f.absolute('Old.md'), 'utf8')).toBe(content);
    expect(f.processFrontMatter).not.toHaveBeenCalled();
    expect(f.renameFile).not.toHaveBeenCalled();

    await rename(saved, marker);
    await f.controller.resume(file);
    expect((await readGroupJournal(file)).stage).toBe('complete');
    expect(await readFile(marker, 'utf8')).toBe('Original');
  });

  it('stops a note repair when a remembered copy becomes unreadable after the alias write', async () => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const content = `---\nexnf: ${uuid}\n---\nBody`;
    await f.addNote('Old.md', content);
    await writeFile(path.join(f.folder, `${uuid}.exnf`), 'Original');
    const snapshot = await scanAdoptionAudit(f.absolute(''), path.dirname(f.folder));
    const plan = buildNoteRepair(snapshot, f.folder, { aliases: [], path: 'Old.md' }, 0, []);
    f.processFrontMatter.mockImplementationOnce(async (file, update) => {
      await f.writeFrontmatter(file, update);
      await rememberChangedCopy(f, uuid);
    });
    await expect(f.controller.execute(plan, content)).rejects.toThrow('Known marker cannot be checked');
    expect(f.renameFile).not.toHaveBeenCalled();
    const [file] = await f.controller.pending();
    expect(await readGroupJournal(file!)).toMatchObject({ attempted: false, stage: 'move' });
    await rm(path.join(path.dirname(f.folder), 'Backup', 'bad.exnf'));
    await f.controller.resume(file!);
    expect(f.renameFile).toHaveBeenCalledOnce();
    expect(f.processFrontMatter).toHaveBeenCalledOnce();
  });

  it('checks a remembered copy at preview and confirmation of a selected external move', async () => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    await f.addNote('Old.md', `---\nexnf: ${uuid}\n---\n`);
    const source = path.join(f.folder, `${uuid}.exnf`);
    await writeFile(source, 'Original');
    const backup = path.join(path.dirname(f.folder), 'Backup');
    const invalid = path.join(backup, `${uuid}.exnf`);
    await mkdir(invalid, { recursive: true });
    f.assertNoKnownConflict.mockImplementation(async (root, target, id) => {
      if (id === uuid) {
        await findKnownMarkerConflicts(root, target, id, [backup]);
      }
    });
    await expect(f.controller.repair(f.folder, 'external')).rejects.toThrow('Known marker cannot be checked');
    await rm(invalid, { recursive: true });
    await f.controller.repair(f.folder, 'external');
    await mkdir(invalid);
    confirmMove.disabled = false;
    confirmMove.onclick?.();
    await vi.waitFor(() => {
      expect(moveMessage).toHaveBeenLastCalledWith(expect.stringContaining('Known marker cannot be checked'));
    });
    expect(await readFile(source, 'utf8')).toBe('Original');
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it('refreshes status once, after the confirmed external move releases the scan and mutation slots', async () => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    await f.addNote('Old.md', `---\nexnf: ${uuid}\n---\n`);
    await writeFile(path.join(f.folder, `${uuid}.exnf`), 'Original');
    confirmMove.disabled = false;
    await f.controller.repair(f.folder, 'external');
    expect(f.refresh).not.toHaveBeenCalled();
    confirmMove.onclick?.();
    await vi.waitFor(() => {
      expect(f.refresh).toHaveBeenCalledExactlyOnceWith(false, false);
    });
    expect(f.checkMove).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ notePath: 'Old.md', sourcePath: f.folder, uuid }), [uuid]);
    expect(await readFile(path.join(path.dirname(f.folder), 'Old', `${uuid}.exnf`), 'utf8')).toBe('Original');
    expect(existsSync(f.folder)).toBe(false);
  });

  it.each(['Alpha.md', 'Alpha/Research/Child.md'])('never assigns a moving source across a reservation by %s', async (owner) => {
    const f = await fixture();
    const source = 'Alpha/Research.md';
    await f.addNote(source, 'Body');
    const signal = new AbortController().signal;
    const preview = await f.controller.preview(f.folder, source, true, signal);
    const file = await createGroupJournal(path.join(f.absolute(''), 'journals'), preview.plan, preview.content);
    await f.addNote(owner, '---\nexnf: 11111111-1111-4111-8111-111111111111\n---\n');
    await expect(f.controller.preview(f.folder, source, true, signal)).rejects.toThrow(owner);
    await expect(f.controller.execute(preview.plan, preview.content)).rejects.toThrow(owner);
    await expect(f.controller.resume(file)).rejects.toThrow(owner);
    expect(await readdir(f.folder)).toEqual([]);
    expect(f.processFrontMatter).not.toHaveBeenCalled();
    expect(f.renameFile).not.toHaveBeenCalled();
    expect(await readFile(f.absolute(source), 'utf8')).toBe('Body');
  });

  it('reserves broad checks through verification and permits targeted previews while busy', async () => {
    const f = await fixture();
    const content = '---\nexnf: 11111111-1111-4111-8111-111111111111\n---\nBody';
    await f.addNote('Old.md', content);
    const signal = new AbortController().signal;
    const preview = await f.controller.preview(f.folder, 'Old.md', true, signal);
    await f.scans.run('Status', async () => {
      await expect(f.controller.preview(f.folder, 'Old.md', true, signal)).rejects.toThrow('Status');
      await expect(f.controller.execute(preview.plan, content)).rejects.toThrow('Status');
      expect((await f.controller.preview(f.folder, null, false, signal)).plan.inspectionPolicy).toBeDefined();
      expect(await readdir(f.folder)).toEqual([]);
    });
    const run = vi.spyOn(f.scans, 'run');
    f.renameFile.mockImplementationOnce(async (file, destination) => {
      expect(f.scans.active?.label).toContain('folder adoption');
      expect(f.scans.active?.cancel).toBeUndefined();
      await rename(f.absolute(file.path), f.absolute(destination));
    });
    await f.controller.execute(preview.plan, content);
    expect(run).toHaveBeenCalledTimes(1);
    expect(f.scans.active).toBeUndefined();
    expect(await readFile(f.absolute('Group.md'), 'utf8')).toContain(preview.plan.uuid);
  });

  it.each(['beside', 'inside'] as const)('stops before moving %s if a child gains an identity during the alias write', async (layout) => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const content = `---\nexnf: ${uuid}\n---\nBody`;
    const child = 'Group/Child.md';
    await f.addNote('Old.md', content);
    await writeFile(path.join(f.folder, `${uuid}.exnf`), 'Original');
    const scan = await scanAdoptionAudit(f.absolute(''), path.dirname(f.folder));
    const plan = buildNoteRepair(scan, f.folder, { aliases: [], path: 'Old.md' }, 0, [], layout);
    f.processFrontMatter.mockImplementationOnce(async (file, update) => {
      await f.writeFrontmatter(file, update);
      await f.addNote(child, '---\nexnf: 22222222-2222-4222-8222-222222222222\n---\n');
    });

    await expect(f.controller.execute(plan, content)).rejects.toThrow(child);
    expect(f.renameFile).not.toHaveBeenCalled();
    expect(existsSync(f.absolute(plan.notePath))).toBe(false);
    expect(await readFile(f.absolute('Old.md'), 'utf8')).toContain(uuid);
    const [file] = await f.controller.pending();
    expect(await readGroupJournal(file!)).toMatchObject({ attempted: false, stage: 'move' });

    await rename(f.absolute(child), f.absolute('Other.md'));
    await f.controller.resume(file!);
    expect(f.renameFile).toHaveBeenCalledOnce();
    expect(f.processFrontMatter).toHaveBeenCalledOnce();
    expect(await readFile(f.absolute(plan.notePath), 'utf8')).toContain(uuid);
  });

  it('rechecks competing paths immediately before moving a bound note', async () => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const content = `---\nexnf: ${uuid}\n---\nBody`;
    await f.addNote('Old.md', content);
    await writeFile(path.join(f.folder, `${uuid}.exnf`), 'Original bytes');
    const scan = await scanAdoptionAudit(f.absolute(''), path.dirname(f.folder));
    const plan = buildNoteRepair(scan, f.folder, { aliases: [], path: 'Old.md' }, 0, []);
    f.processFrontMatter.mockImplementationOnce(async (file, update) => {
      await f.writeFrontmatter(file, update);
      await f.addNote('Group/Group.md', 'Created while repairing');
    });
    await expect(f.controller.execute(plan, content)).rejects.toThrow('Group/Group.md');
    expect(f.renameFile).not.toHaveBeenCalled();
    expect(await readFile(path.join(f.folder, `${uuid}.exnf`), 'utf8')).toBe('Original bytes');
    expect(await readFile(f.absolute('Group/Group.md'), 'utf8')).toBe('Created while repairing');
    expect(await f.controller.pending()).toHaveLength(1);
    const [file] = await f.controller.pending();
    expect(await readGroupJournal(file!)).toMatchObject({ attempted: false, stage: 'move' });

    await rename(f.absolute('Group/Group.md'), f.absolute('Other.md'));
    await f.controller.resume(file!);
    expect(f.renameFile).toHaveBeenCalledOnce();
    expect(f.processFrontMatter).toHaveBeenCalledOnce();
    expect(await readFile(f.absolute('Group.md'), 'utf8')).toContain(uuid);
    expect(await readFile(f.absolute('Other.md'), 'utf8')).toBe('Created while repairing');
    expect(await f.controller.pending()).toEqual([]);
  });

  it('does not retry a rename that may already have changed links', async () => {
    const f = await fixture();
    await f.addNote('Old.md', 'Body');
    const preview = await f.controller.preview(f.folder, 'Old.md', true, new AbortController().signal);
    f.renameFile.mockRejectedValueOnce(new Error('Link update failed'));
    await expect(f.controller.execute(preview.plan, preview.content)).rejects.toThrow('Link update failed');
    const [file] = await f.controller.pending();
    expect(await readGroupJournal(file!)).toMatchObject({ attempted: true, stage: 'move' });
    await expect(f.controller.resume(file!)).rejects.toThrow('interrupted rename');
    expect(f.renameFile).toHaveBeenCalledOnce();
    expect(await readGroupJournal(file!)).toMatchObject({ attempted: true, stage: 'move' });
  });

  it.each(['beside', 'inside'] as const)('moves an already-bound note %s without changing its marker or UUID', async (layout) => {
    const f = await fixture();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const content = `---\nexnf: ${uuid}\naliases: Keep\n---\nBody`;
    await f.addNote('Old.md', content);
    await f.addNote('Old/Research.md', 'Unchanged');
    await writeFile(path.join(f.folder, `${uuid}.exnf`), 'Preserve marker bytes');
    const scan = await scanAdoptionAudit(f.absolute(''), path.dirname(f.folder));
    const plan = buildNoteRepair(scan, f.folder, { aliases: 'Keep', path: 'Old.md' }, 0, [], layout);
    const destination = layout === 'inside' ? 'Group/Group.md' : 'Group.md';
    expect(plan.warnings.join(' ')).toContain('Old/Research.md');
    expect(await readFile(f.absolute('Old.md'), 'utf8')).toBe(content);
    await f.controller.execute(plan, content);
    expect(await readFile(f.absolute(destination), 'utf8')).toContain(uuid);
    expect(await readFile(f.absolute(destination), 'utf8')).toContain('Keep');
    expect(await readFile(f.absolute('Old/Research.md'), 'utf8')).toBe('Unchanged');
    expect(await readFile(path.join(f.folder, `${uuid}.exnf`), 'utf8')).toBe('Preserve marker bytes');
    expect(await f.controller.pending()).toEqual([]);
  });

  it('adopts with malformed templates excluded but keeps ordinary malformed notes blocking', async () => {
    const f = await fixture();
    const malformed = '---\nvalue: [\n---\n';
    await f.addNote('Draft.tpl.md', malformed);
    f.templatePatterns.push('*.tpl.md');
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    await expect(f.controller.preview(f.folder, 'Draft.tpl.md', false, new AbortController().signal)).rejects.toThrow('excluded');
    await f.addNote('Ordinary.md', malformed);
    await expect(f.controller.execute(preview.plan, preview.content)).rejects.toThrow('Unchecked evidence');
    expect(await readdir(f.folder)).toEqual([]);
    await f.addNote('Ordinary.md', 'Ordinary note');
    await f.controller.execute(preview.plan, preview.content);
    expect(await readFile(f.absolute('Draft.tpl.md'), 'utf8')).toBe(malformed);
    expect(await readdir(f.folder)).toContain(`${preview.plan.uuid}.exnf`);
  });

  it('rejects template-scope changes between preview, execution, and recovery', async () => {
    const f = await fixture();
    const { file, plan } = await f.prepare(null);
    f.templatePatterns.push('*.tpl.md');
    await expect(f.controller.execute(plan, null)).rejects.toThrow('changed');
    await expect(f.controller.resume(file)).rejects.toThrow('Excluded locations changed');
    expect(await readdir(f.folder)).toEqual([]);
    f.templatePatterns.splice(0);
    await f.controller.resume(file);
    expect((await readGroupJournal(file)).stage).toBe('complete');
  });

  it('distinguishes a rejected preflight from an interrupted journaled operation', async () => {
    const f = await fixture();
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    const rejected = await f.controller.executeForDialog({ ...preview.plan, mutationSequence: 1 }, preview.content);
    expect(rejected.kind).toBe('retry');
    expect(await f.controller.pending()).toEqual([]);
    expect(await readdir(f.folder)).toEqual([]);
    f.create.mockRejectedValueOnce(new Error('Interrupted creation'));
    const pending = await f.controller.executeForDialog(preview.plan, preview.content);
    expect(pending.kind).toBe('pending');
    if (pending.kind === 'pending') {
      expect(await f.controller.pending()).toContain(pending.journal);
      await f.controller.resume(pending.journal);
      expect((await readGroupJournal(pending.journal)).stage).toBe('complete');
    }
  });

  it.each(['\uFEFF---\naliases: KeepAlias\n---\nBody', '---\naliases: KeepAlias\n--- \t\nBody'])(
    'preserves aliases in scanner-supported frontmatter: %j',
    async (content) => {
      const f = await fixture();
      await f.addNote('Old.md', content);
      const preview = await f.controller.preview(f.folder, 'Old.md', true, new AbortController().signal);
      expect(preview.plan.aliases).toEqual(['KeepAlias', 'Old']);
    }
  );

  it.each([false, true])('rejects a directory at the destination before resumed writes (move: %j)', async (move) => {
    const f = await fixture();
    await f.addNote('Old.md', 'Original');
    const preview = await f.controller.preview(f.folder, move ? 'Old.md' : null, move, new AbortController().signal);
    const file = await createGroupJournal(path.join(path.dirname(f.folder), 'journals'), preview.plan, preview.content);
    await mkdir(f.absolute(preview.plan.notePath));

    await expect(f.controller.resume(file)).rejects.toThrow('Destination exists');

    expect(await readdir(f.folder)).toEqual([]);
    expect(await readFile(f.absolute('Old.md'), 'utf8')).toBe('Original');
    expect(f.processFrontMatter).not.toHaveBeenCalled();
    expect((await readGroupJournal(file)).stage).toBe('marker');
  });

  it('allows verification to resume with an already-relocated note', async () => {
    const f = await fixture();
    await f.addNote('Old.md', 'Original');
    const preview = await f.controller.preview(f.folder, 'Old.md', true, new AbortController().signal);
    const file = await createGroupJournal(path.join(path.dirname(f.folder), 'journals'), preview.plan, preview.content);
    await writeFile(path.join(f.folder, `${preview.plan.uuid}.exnf`), '');
    await f.writeFrontmatter(noteFile('Old.md'), (metadata) => {
      metadata['exnf'] = preview.plan.uuid;
      metadata['aliases'] = preview.plan.aliases;
    });
    await rename(f.absolute('Old.md'), f.absolute(preview.plan.notePath));
    const journal = await readGroupJournal(file);
    journal.stage = 'verify';
    await saveGroupJournal(file, journal);

    await f.controller.resume(file);

    expect((await readGroupJournal(file)).stage).toBe('complete');
    expect(f.renameFile).not.toHaveBeenCalled();
    expect(f.processFrontMatter).not.toHaveBeenCalled();
  });

  it('rejects edited source content before writing a marker', async () => {
    const f = await fixture();
    await f.addNote('Note.md', 'Original');
    const pending = await f.prepare('Note.md');
    await f.addNote('Note.md', 'User edit');

    await expect(f.controller.resume(pending.file)).rejects.toThrow('Note changed since confirmation');

    expect(await readdir(f.folder)).toEqual([]);
    expect(await readFile(f.absolute('Note.md'), 'utf8')).toBe('User edit');
    expect(await readGroupJournal(pending.file)).toMatchObject({ attempted: false, stage: 'marker' });
    expect(f.processFrontMatter).not.toHaveBeenCalled();
  });

  it('rejects a missing source before writing a marker', async () => {
    const f = await fixture();
    await f.addNote('Note.md', 'Original');
    const pending = await f.prepare('Note.md');
    await rename(f.absolute('Note.md'), f.absolute('Elsewhere.md'));

    await expect(f.controller.resume(pending.file)).rejects.toThrow('Note changed since confirmation');
    expect(await readdir(f.folder)).toEqual([]);
  });

  it('rejects a newly occupied note destination before writing a marker', async () => {
    const f = await fixture();
    const pending = await f.prepare(null);
    await f.addNote(pending.plan.notePath, 'Unrelated note');

    await expect(f.controller.resume(pending.file)).rejects.toThrow('Note changed since confirmation');
    expect(await readdir(f.folder)).toEqual([]);
    expect(await readFile(f.absolute(pending.plan.notePath), 'utf8')).toBe('Unrelated note');
  });

  it('requires fresh acknowledgment for added descendants and journals it before writes', async () => {
    const f = await fixture();
    const pending = await f.prepare(null);
    await f.addNote('Group/Child.md', 'Child content');

    await expect(f.controller.resume(pending.file)).rejects.toThrow('Additional descendant notes require acknowledgment');
    expect(await readdir(f.folder)).toEqual([]);
    expect((await readGroupJournal(pending.file)).plan.descendants).toEqual([]);

    // The displayed list becomes stale while the user is reviewing it.
    await f.addNote('Group/Another.md', 'Another child');
    await expect(f.controller.resume(pending.file, ['Group/Child.md'])).rejects.toThrow('Group/Another.md');
    expect(await readdir(f.folder)).toEqual([]);

    f.create.mockImplementationOnce(async (relative, content) => {
      const saved = await readGroupJournal(pending.file);
      expect(saved.plan.descendants).toEqual(['Group/Another.md', 'Group/Child.md']);
      expect(saved.stage).toBe('note');
      await writeFile(f.absolute(relative), content, { flag: 'wx' });
      return noteFile(relative);
    });
    await f.controller.resume(pending.file, ['Group/Child.md', 'Group/Another.md']);

    expect((await readGroupJournal(pending.file)).stage).toBe('complete');
    expect(await readFile(f.absolute('Group/Child.md'), 'utf8')).toBe('Child content');
    expect(await readFile(f.absolute('Group/Another.md'), 'utf8')).toBe('Another child');
  });

  it('retains previous descendant acknowledgment when resuming an interrupted note creation', async () => {
    const f = await fixture();
    await f.addNote('Group/Child.md', 'Child content');
    const preview = await f.controller.preview(f.folder, null, false, new AbortController().signal);
    f.create.mockRejectedValueOnce(new Error('Interrupted before creating the note'));
    await expect(f.controller.execute(preview.plan, preview.content)).rejects.toThrow('Interrupted');
    const [file] = await f.controller.pending();

    await f.controller.resume(file!);

    expect((await readGroupJournal(file!)).stage).toBe('complete');
    expect(await readFile(f.absolute('Group/Child.md'), 'utf8')).toBe('Child content');
  });

  it.each([
    '---\n---\nBody\n',
    '---\r\n---\r\nBody\r\n',
    '---\n---',
    'Body\n',
    '\uFEFF---\naliases: KeepAlias\n---\nBody\n',
    '---\naliases: KeepAlias\n--- \t\nBody\n',
    '---\naliases: Existing alias\ntitle: Keep title\n---\nBody\n'
  ])('resumes an interrupted frontmatter effect without rewriting the note: %j', async (sourceContent) => {
    const f = await fixture();
    await f.addNote('Note.md', sourceContent);
    const preview = await f.controller.preview(f.folder, 'Note.md', false, new AbortController().signal);
    f.processFrontMatter.mockImplementationOnce(async (file, update) => {
      await f.writeFrontmatter(file, update);
      throw new Error('Interrupted after writing frontmatter');
    });
    await expect(f.controller.execute(preview.plan, preview.content)).rejects.toThrow('Interrupted');
    const [file] = await f.controller.pending();
    const prepared = await readFile(f.absolute('Note.md'), 'utf8');
    expect(await readGroupJournal(file!)).toMatchObject({ attempted: true, preparedContent: null, stage: 'note' });

    await f.controller.resume(file!);

    expect((await readGroupJournal(file!)).stage).toBe('complete');
    expect(await readFile(f.absolute('Note.md'), 'utf8')).toBe(prepared);
    expect(f.processFrontMatter).toHaveBeenCalledTimes(1);
  });

  it('does not mistake an edited body for the interrupted frontmatter effect', async () => {
    const f = await fixture();
    await f.addNote('Note.md', '---\n---\nOriginal body');
    const preview = await f.controller.preview(f.folder, 'Note.md', false, new AbortController().signal);
    f.processFrontMatter.mockImplementationOnce(async (file, update) => {
      await f.writeFrontmatter(file, update);
      throw new Error('Interrupted after writing frontmatter');
    });
    await expect(f.controller.execute(preview.plan, preview.content)).rejects.toThrow('Interrupted');
    const [file] = await f.controller.pending();
    const edited = (await readFile(f.absolute('Note.md'), 'utf8')).replace('Original body', 'User edit');
    await f.addNote('Note.md', edited);

    await expect(f.controller.resume(file!)).rejects.toThrow('Note changed since confirmation');
    expect(await readFile(f.absolute('Note.md'), 'utf8')).toBe(edited);
    expect((await readGroupJournal(file!)).stage).toBe('note');
  });

  it('allows link updates made by a completed Obsidian rename', async () => {
    const f = await fixture();
    await f.addNote('Old.md', '---\naliases: Existing alias\n---\n[[Old]]');
    const preview = await f.controller.preview(f.folder, 'Old.md', true, new AbortController().signal);
    f.renameFile.mockImplementationOnce(async (file, destination) => {
      const content = await readFile(f.absolute(file.path), 'utf8');
      await writeFile(f.absolute(file.path), content.replace('[[Old]]', '[[Group]]'));
      await rename(f.absolute(file.path), f.absolute(destination));
    });

    await f.controller.execute(preview.plan, preview.content);

    expect(await f.controller.pending()).toEqual([]);
    expect(await readFile(f.absolute('Group.md'), 'utf8')).toContain('[[Group]]');
    expect(await readFile(f.absolute('Group.md'), 'utf8')).toContain('Existing alias');
  });
});

function createFixture(root: string): {
  absolute: (relative: string) => string;
  addNote: (relative: string, content: string) => Promise<void>;
  app: App;
  assertNoKnownConflict: ReturnType<typeof vi.fn<NonNullable<GroupAdoptionHost['assertNoKnownConflict']>>>;
  checkMove: ReturnType<typeof vi.fn<NonNullable<GroupAdoptionHost['checkMove']>>>;
  completed: ReturnType<typeof vi.fn<(change: import('../core/verifiedBindingChange.ts').VerifiedBindingChange) => void>>;
  controller: GroupAdoptionController;
  create: ReturnType<typeof vi.fn<(relative: string, content: string) => Promise<TFile>>>;
  folder: string;
  knownFolders: ReturnType<typeof vi.fn<NonNullable<GroupAdoptionHost['knownFolders']>>>;
  observed: ReturnType<typeof vi.fn<NonNullable<GroupAdoptionHost['observed']>>>;
  prepare: (source: null | string) => Promise<{ file: string; plan: GroupAdoptionPlan }>;
  processFrontMatter: ReturnType<typeof vi.fn<(file: TFile, update: (metadata: Record<string, unknown>) => void) => Promise<void>>>;
  refresh: ReturnType<typeof vi.fn<(mutating: boolean, scanning: boolean) => void>>;
  renameFile: ReturnType<typeof vi.fn<(file: TFile, destination: string) => Promise<void>>>;
  scans: ExternalScanCoordinator;
  templatePatterns: string[];
  writeFrontmatter: (file: TFile, update: (metadata: Record<string, unknown>) => void) => Promise<void>;
} {
  const vaultRoot = path.join(root, 'vault');
  const externalRoot = path.join(root, 'external');
  const folder = path.join(externalRoot, 'Group');
  function absolute(relative: string): string {
    return path.join(vaultRoot, relative);
  }
  async function addNote(relative: string, content: string): Promise<void> {
    await mkdir(path.dirname(absolute(relative)), { recursive: true });
    await writeFile(absolute(relative), content);
  }
  const create = vi.fn(async (relative: string, content: string): Promise<TFile> => {
    await writeFile(absolute(relative), content, { flag: 'wx' });
    return noteFile(relative);
  });
  async function writeFrontmatter(file: TFile, update: (metadata: Record<string, unknown>) => void): Promise<void> {
    const content = await readFile(absolute(file.path), 'utf8');
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content.replace(/^\uFEFF/u, '').split(/\r?\n/u);
    const end = lines[0] === '---' ? lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/u.test(line)) : -1;
    const metadata = (end >= 0 ? parse(lines.slice(1, end).join('\n')) ?? {} : {}) as Record<string, unknown>;
    update(metadata);
    const body = end >= 0 ? lines.slice(end + 1).join(newline) : content;
    await writeFile(absolute(file.path), `---${newline}${stringify(metadata).replaceAll('\n', newline)}---${newline}${body}`);
  }
  const processFrontMatter = vi.fn(writeFrontmatter);
  const renameFile = vi.fn(async (file: TFile, destination: string): Promise<void> => rename(absolute(file.path), absolute(destination)));
  const app = {
    fileManager: { processFrontMatter, renameFile },
    vault: {
      adapter: {
        exists: async (relative: string): Promise<boolean> => existsSync(absolute(relative)),
        getBasePath: (): string => vaultRoot,
        read: async (relative: string): Promise<string> => readFile(absolute(relative), 'utf8')
      },
      configDir: 'config',
      create,
      createFolder: async (relative: string): Promise<void> => mkdir(absolute(relative)),
      getAbstractFileByPath: (relative: string): null | TFile =>
        existsSync(absolute(relative)) && statSync(absolute(relative)).isFile() ? noteFile(relative) : null,
      getMarkdownFiles: (): TFile[] =>
        readdirSync(vaultRoot, { recursive: true })
          .filter((file): file is string => typeof file === 'string' && file.endsWith('.md')).map((file) => noteFile(file.split(path.sep).join('/'))),
      read: async (file: TFile): Promise<string> => readFile(absolute(file.path), 'utf8')
    }
  } as unknown as App;
  const templatePatterns: string[] = [];
  const scans = new ExternalScanCoordinator();
  const assertNoKnownConflict = vi.fn<NonNullable<GroupAdoptionHost['assertNoKnownConflict']>>().mockResolvedValue(undefined);
  const checkMove = vi.fn<NonNullable<GroupAdoptionHost['checkMove']>>().mockResolvedValue(undefined);
  const knownFolders = vi.fn<NonNullable<GroupAdoptionHost['knownFolders']>>().mockReturnValue([]);
  const observed = vi.fn<NonNullable<GroupAdoptionHost['observed']>>();
  const refresh = vi.fn<(mutating: boolean, scanning: boolean) => void>();
  let mutating = false;
  const completed = vi.fn<(change: import('../core/verifiedBindingChange.ts').VerifiedBindingChange) => void>();
  const controller = new GroupAdoptionController(app, 'review', {
    assertNoKnownConflict,
    changed: vi.fn<() => void>(),
    checkMove,
    completed,
    knownFolders,
    mutate: async (operation): Promise<void> => {
      mutating = true;
      try {
        await operation();
      } finally {
        mutating = false;
      }
    },
    observed,
    refresh: (): void => {
      refresh(mutating, !!scans.active);
    },
    scans,
    sequence: (): number => 0,
    settings: (): { externalRootIgnorePatterns: string[]; externalRootPath: string; templateExcludePatterns: string[] } => ({
      externalRootIgnorePatterns: [],
      externalRootPath: externalRoot,
      templateExcludePatterns: templatePatterns
    })
  });
  async function prepare(source: null | string): Promise<{ file: string; plan: GroupAdoptionPlan }> {
    const preview = await controller.preview(folder, source, false, new AbortController().signal);
    const file = await createGroupJournal(path.join(root, 'journals'), preview.plan, preview.content);
    return { file, plan: preview.plan };
  }
  return {
    absolute,
    addNote,
    app,
    assertNoKnownConflict,
    checkMove,
    completed,
    controller,
    create,
    folder,
    knownFolders,
    observed,
    prepare,
    processFrontMatter,
    refresh,
    renameFile,
    scans,
    templatePatterns,
    writeFrontmatter
  };
}

function noteFile(relative: string): TFile {
  const file = new TFile();
  file.path = relative;
  return file;
}

async function rememberChangedCopy(f: ReturnType<typeof createFixture>, uuid: string): Promise<string> {
  const root = path.dirname(f.folder);
  const backup = path.join(root, 'Backup');
  const marker = path.join(backup, `${uuid}.exnf`);
  const malformed = path.join(backup, 'bad.exnf');
  await mkdir(backup);
  await writeFile(marker, '');
  const locations = new FolderLocations(f.app);
  f.observed.mockImplementation((snapshot) => {
    locations.observed(snapshot.external);
  });
  await f.observed(await scanAdoptionAudit(f.absolute(''), root, { statusScanMode: 'unfiltered' }));
  expect(locations.known(root, uuid)).toContain(backup);
  await rename(marker, malformed);
  f.assertNoKnownConflict.mockImplementation(async (external, target, id = '') => {
    const known = locations.knownForWrite(external, id, target);
    if ((await findKnownMarkerConflicts(external, target, id, known)).length) {
      throw new Error('Conflicting marker');
    }
  });
  return malformed;
}
