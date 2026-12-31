import type { App } from 'obsidian';

import { execFileSync } from 'node:child_process';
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
import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { MarkerRepairContext } from '../core/markerRepair.ts';
import type { MarkerRepairHost } from './MarkerRepairController.ts';

import { buildLeafReport } from '../core/leafReport.ts';
import { scanAdoptionAudit } from '../storage/auditScan.ts';
import { writeExpectedMarkerIfMissingOrMatching } from '../storage/boundExternalFolder.ts';
import { listIncompleteSetupJournals } from '../storage/setupExecutor.ts';
import { FolderLocations } from './FolderLocations.ts';
import { MarkerRepairController } from './MarkerRepairController.ts';
import { readMarkerRepairNotes } from './markerRepairVault.ts';

const uuid = '123e4567-e89b-42d3-a456-426614174000';
vi.mock('../storage/boundExternalFolder.ts', async (original) => {
  const actual = await original<typeof import('../storage/boundExternalFolder.ts')>();
  return { ...actual, writeExpectedMarkerIfMissingOrMatching: vi.fn(actual.writeExpectedMarkerIfMissingOrMatching) };
});
const buttons: { onclick?: () => void; text: string }[] = [];
const message = vi.fn();
vi.mock('obsidian', async (original) => ({
  ...await original<object>(),
  Modal: class {
    public readonly contentEl = {
      createEl: (tag: string, { text }: { text: string } = { text: '' }): object => {
        const element = { createEl: this.contentEl.createEl, setText: message, text };
        if (tag === 'button') {
          buttons.push(element);
        }
        return element;
      }
    };

    public readonly open = vi.fn();
    public readonly titleEl = { setText: vi.fn() };
  },
  parseYaml: (await import('yaml')).parse
}));
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { force: true, maxRetries: 3, recursive: true, retryDelay: 100 });
  }
});
interface Fixture {
  app: App;
  changed: ReturnType<typeof vi.fn>;
  content: string;
  context: MarkerRepairContext;
  controller: MarkerRepairController;
  external: string;
  host: MarkerRepairHost;
  journalRoot: string;
  list: ReturnType<typeof vi.fn<App['vault']['adapter']['list']>>;
  read: ReturnType<typeof vi.fn<App['vault']['adapter']['read']>>;
  settings: ReturnType<MarkerRepairHost['settings']>;
  target: string;
  vault: string;
}
async function fixture(): Promise<Fixture> {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'exnf-marker-repair-')));
  roots.push(temp);
  const external = path.join(temp, 'external');
  const vault = path.join(temp, 'vault');
  const target = path.join(external, 'Alpha');
  await mkdir(target, { recursive: true });
  await mkdir(vault);
  execFileSync('git', ['init', '-q', target]);
  await writeFile(path.join(target, '.gitignore'), 'references/\nnode_modules/\ndist/\n');
  for (const child of ['references', 'node_modules', 'dist']) {
    await mkdir(path.join(target, child));
    await writeFile(path.join(target, child, `${uuid}.exnf`), 'ignored');
  }
  const content = `---\nexnf: ${uuid}\n---\nKeep this note byte-for-byte.\n`;
  await writeFile(path.join(vault, 'Alpha.md'), content);
  await writeFile(path.join(target, 'payload.txt'), 'keep');
  const app = {
    vault: {
      adapter: {
        list: vi.fn(async (directory: string) => {
          const entries = await readdir(path.join(vault, directory), { withFileTypes: true });
          function name(file: string): string {
            return directory ? `${directory}/${file}` : file;
          }
          return {
            files: entries.filter((entry) => !entry.isDirectory()).map((entry) => name(entry.name)),
            folders: entries.filter((entry) => entry.isDirectory()).map((entry) => name(entry.name))
          };
        }),
        read: vi.fn((file: string) => readFile(path.join(vault, file), 'utf8'))
      },
      configDir: '.test-config'
    }
  } as unknown as App;
  const settings = { externalRootIgnorePatterns: [] as string[], externalRootPath: external, templateExcludePatterns: [] as string[] };
  const changed = vi.fn();
  const journalRoot = path.join(temp, 'journals');
  const host: MarkerRepairHost = {
    assertNoPending: async () => undefined,
    changed,
    journalRoot: () => journalRoot,
    markerObservations: () => new Map(),
    mutate: async (operation) => operation(),
    openFolder: async () => undefined,
    refresh: async () => undefined,
    sequence: () => 0,
    settings: () => settings
  };
  const controller = new MarkerRepairController(app, host);
  const context = {
    externalRootPath: external,
    ignorePatterns: [],
    knownFolders: [] as string[],
    notePath: 'Alpha.md',
    targetPath: target,
    templatePatterns: [],
    uuid
  };
  return {
    app,
    changed,
    content,
    context,
    controller,
    external,
    host,
    journalRoot,
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Adapter methods are standalone vi.fn mocks in this fixture.
    list: app.vault.adapter.list as Fixture['list'],
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Standalone mock, not a method using this.
    read: app.vault.adapter.read as Fixture['read'],
    settings,
    target,
    vault
  };
}
function trackLocations(f: Fixture): FolderLocations {
  const locations = new FolderLocations(f.app);
  f.host.markerObservations = (id, root, target): Map<string, number> => locations.observationsForWrite(root, id, target);
  f.host.observedMarkers = (root, markers): void => {
    locations.observedMarkers(root, markers);
  };
  return locations;
}

describe('shared marker repair service', () => {
  it('checks the supporting note again immediately before creating the marker', async () => {
    const f = await fixture();
    const plan = await f.controller.check(f.context);
    const validate = vi.fn(async () => undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Inherited owner changed'));
    await expect(f.controller.execute(plan, undefined, undefined, validate)).rejects.toThrow('Inherited owner changed');
    expect(validate).toHaveBeenCalledTimes(2);
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
    expect(await readFile(path.join(f.vault, 'Alpha.md'), 'utf8')).toBe(f.content);
  });
  it('repairs the supplied four-exclusion case without changing the note or payload', async () => {
    const f = await fixture();
    const plan = await f.controller.check(f.context);
    expect(plan.errors).toEqual([]);
    expect(plan.omissions).toHaveLength(4);
    await f.controller.execute(plan);
    expect(await readFile(path.join(f.vault, 'Alpha.md'), 'utf8')).toBe(f.content);
    expect(await readFile(path.join(f.target, 'payload.txt'), 'utf8')).toBe('keep');
    expect((await readdir(f.target)).filter((name) => name.endsWith('.exnf'))).toEqual([`${uuid}.exnf`]);
    expect(f.changed).toHaveBeenCalledWith(f.target, 'Alpha.md');
    expect(await listIncompleteSetupJournals(f.journalRoot)).toEqual([]);
  });
  it('rejects changed exclusions and changed or duplicate note identity before writing', async () => {
    const f = await fixture();
    const plan = await f.controller.check(f.context);
    await mkdir(path.join(f.target, 'extra'));
    await writeFile(path.join(f.target, '.gitignore'), 'references/\nnode_modules/\ndist/\nextra/\n');
    await expect(f.controller.execute(plan)).rejects.toThrow('exclusions changed');
    const next = await f.controller.check(f.context);
    await writeFile(path.join(f.vault, 'Other.md'), f.content);
    await expect(f.controller.execute(next)).rejects.toThrow('already owned');
    await rm(path.join(f.vault, 'Other.md'));
    await writeFile(path.join(f.vault, 'Alpha.md'), 'no UUID');
    await expect(f.controller.execute(next)).rejects.toThrow('identity changed');
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
  });
  it('rechecks known matching locations and clears successfully disproven evidence', async () => {
    const f = await fixture();
    const other = path.join(f.external, 'Other');
    await mkdir(other);
    await writeFile(path.join(other, `${uuid}.exnf`), '');
    f.context.knownFolders = [other];
    expect((await f.controller.check(f.context)).knownMatches).toEqual([other]);
    await rm(path.join(other, `${uuid}.exnf`));
    expect((await f.controller.check(f.context)).errors).toEqual([]);
    await writeFile(path.join(other, '.exnf'), uuid);
    expect((await f.controller.check(f.context)).knownMatches).toEqual([other]);
  });
  // R2 → R3: a known off-path marker must prevent a second binding, even across commands.
  it('remembers additional identities found while rechecking a known copy for another note', async () => {
    const f = await fixture();
    const locations = trackLocations(f);
    const archive = path.join(f.external, 'Archive');
    const beta = path.join(f.external, 'Beta');
    const betaUuid = '223e4567-e89b-42d3-a456-426614174000';
    await mkdir(archive);
    await mkdir(beta);
    await writeFile(path.join(archive, `${uuid}.exnf`), '');
    locations.checked(f.external, uuid, archive, true);
    await writeFile(path.join(archive, `${betaUuid}.exnf`), '');
    await writeFile(path.join(f.vault, 'Beta.md'), `---\nexnf: ${betaUuid}\n---\n`);

    expect((await f.controller.check(f.context)).knownMatches).toEqual([archive]);
    const plan = await f.controller.check({ ...f.context, notePath: 'Beta.md', targetPath: beta, uuid: betaUuid });
    expect(plan.knownMatches).toEqual([archive]);
    await expect(f.controller.execute(plan)).rejects.toThrow(archive);
    expect(await readdir(beta)).toEqual([]);
  });
  it('stops marker creation when Status reports a copy during final validation', async () => {
    const f = await fixture();
    const locations = trackLocations(f);
    const archive = path.join(f.external, 'Archive');
    await mkdir(archive);
    await writeFile(path.join(archive, `${uuid}.exnf`), '');
    const plan = await f.controller.check(f.context);
    expect(plan.errors).toEqual([]);
    const scan = await scanAdoptionAudit(f.vault, f.external, { statusScanMode: 'filtered' });
    const validate = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      locations.observed(scan.external);
    });

    await expect(f.controller.execute(plan, undefined, undefined, validate)).rejects.toThrow(archive);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
    expect(await readFile(path.join(f.vault, f.context.notePath), 'utf8')).toBe(f.content);
  });
  it('stops marker creation when Status rediscovers a copy at a previously checked location', async () => {
    const f = await fixture();
    const locations = trackLocations(f);
    const archive = path.join(f.external, 'Archive');
    const marker = path.join(archive, `${uuid}.exnf`);
    const saved = path.join(archive, 'saved');
    await mkdir(archive);
    await writeFile(marker, 'original');
    locations.observed((await scanAdoptionAudit(f.vault, f.external, { statusScanMode: 'filtered' })).external);
    await rename(marker, saved);
    const plan = await f.controller.check(f.context);
    expect(plan.errors).toEqual([]);
    expect(plan.repairContext.knownFolders).toContain(archive);

    const validate = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      await rename(saved, marker);
      locations.observed((await scanAdoptionAudit(f.vault, f.external, { statusScanMode: 'filtered' })).external);
    });
    await expect(f.controller.execute(plan, undefined, undefined, validate)).rejects.toThrow(archive);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
    expect(await readFile(marker, 'utf8')).toBe('original');
    expect(await readFile(path.join(f.vault, f.context.notePath), 'utf8')).toBe(f.content);
  });
  it('offers inspection only for verified copies and checks again on click', async () => {
    const f = await fixture();
    buttons.length = 0;
    message.mockClear();
    const copy = path.join(f.external, 'Archive');
    const child = path.join(f.target, 'Child');
    const other = '223e4567-e89b-42d3-a456-426614174000';
    await mkdir(child);
    await mkdir(copy);
    await writeFile(path.join(child, `${other}.exnf`), '');
    await writeFile(path.join(f.external, `${uuid}.exnf`), '');
    const marker = path.join(copy, `${uuid}.exnf`);
    await writeFile(marker, '');
    const open = vi.spyOn(f.host, 'openFolder');
    await f.controller.preview(f.context.notePath, f.target, [f.external, child, copy]);
    const actions = buttons.filter((button) => button.text.startsWith('Inspect'));
    expect(actions).toHaveLength(1);
    actions[0]!.onclick?.();
    await vi.waitFor(() => {
      expect(open).toHaveBeenCalledExactlyOnceWith(copy);
    });
    await rm(marker);
    actions[0]!.onclick?.();
    await vi.waitFor(() => {
      expect(message).toHaveBeenLastCalledWith(expect.stringContaining('changed'));
    });
    expect(open).toHaveBeenCalledOnce();
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
  });

  it('checks the physical Status selection against the directory derived for marker repair', async () => {
    const f = await fixture();
    const name = 'Caf\u00e9';
    const notePath = `${name}.md`;
    const expected = path.join(f.external, name);
    const selected = path.join(f.external, name.normalize('NFD'));
    await rename(path.join(f.vault, f.context.notePath), path.join(f.vault, notePath));
    await mkdir(selected);
    const scan = await scanAdoptionAudit(f.vault, f.external, { statusScanMode: 'unfiltered' });
    const row = buildLeafReport(scan).tree?.find((item) => item.relativePath.normalize('NFC') === name);
    expect(row?.folderPath).toBeDefined();
    await mkdir(expected, { recursive: true });
    const context = { ...f.context, notePath, targetPath: row!.folderPath };
    const distinct = (await readdir(f.external)).filter((entry) => entry.normalize('NFC') === name).length === 2;
    if (distinct) {
      await expect(f.controller.check(context)).rejects.toThrow('different directories');
      expect(await readdir(expected)).toEqual([]);
      expect(await readdir(selected)).toEqual([]);
      expect(await f.controller.pending()).toEqual([]);
    } else {
      await f.controller.execute(await f.controller.check(context));
      expect(await readdir(selected)).toEqual([`${uuid}.exnf`]);
    }
  });

  it.each(['confirmation', 'write'])('refuses a replacement directory at the same path at %s', async (when) => {
    const f = await fixture();
    await rename(f.target, path.join(f.external, 'Repository'));
    await mkdir(f.target);
    const plan = await f.controller.check(f.context);
    const original = path.join(f.external, 'Previous');
    async function replace(): Promise<void> {
      await rename(f.target, original);
      await mkdir(f.target);
    }
    if (when === 'confirmation') {
      await replace();
    }
    const validate = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockImplementationOnce(replace);
    await expect(f.controller.execute(plan, undefined, undefined, validate)).rejects.toThrow('directory changed');
    expect(await readdir(f.target)).toEqual([]);
    expect(await readdir(original)).not.toContain(`${uuid}.exnf`);
  });

  it('rechecks physically distinct folders even when their Unicode spelling normalizes to the same target', async () => {
    const f = await fixture();
    const name = 'Caf\u00e9';
    const notePath = `${name}.md`;
    const targetPath = path.join(f.external, name);
    const other = targetPath.normalize('NFD');
    await mkdir(targetPath);
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, `${uuid}.exnf`), '');
    await rm(path.join(f.vault, f.context.notePath));
    await writeFile(path.join(f.vault, notePath), f.content);
    const plan = await f.controller.check({ ...f.context, knownFolders: [other], notePath, targetPath });
    if ((await readdir(targetPath)).length) {
      expect(plan.knownMatches).toEqual([]);
      expect(plan.markerPresent).toBe(true);
    } else {
      expect(plan.knownMatches).toEqual([other]);
      await expect(f.controller.execute(plan)).rejects.toThrow(other);
      expect(await readdir(targetPath)).toEqual([]);
    }
  });

  it('blocks a formerly known legacy marker that can no longer be parsed', async () => {
    const f = await fixture();
    const folder = path.join(f.external, 'Old');
    await mkdir(folder);
    await writeFile(path.join(folder, '.exnf'), 'broken');
    await expect(f.controller.check({ ...f.context, knownFolders: [folder] })).rejects.toThrow(folder);
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
  });

  it('accepts a concurrently created matching marker without rewriting its opaque contents', async () => {
    const f = await fixture();
    const plan = await f.controller.check(f.context);
    await writeFile(path.join(f.target, `${uuid}.exnf`), 'preserve');
    await f.controller.execute(plan);
    expect(await readFile(path.join(f.target, `${uuid}.exnf`), 'utf8')).toBe('preserve');
  });
  it.each(['EEXIST', 'EACCES'])('handles an exclusive-create %s result without overwrites or note writes', async (code) => {
    const f = await fixture();
    const plan = await f.controller.check(f.context);
    vi.mocked(writeExpectedMarkerIfMissingOrMatching).mockImplementationOnce(async () => {
      if (code === 'EEXIST') {
        await writeFile(path.join(f.target, `${uuid}.exnf`), 'concurrent output');
      }
      throw Object.assign(new Error('exclusive creation failed'), { code });
    });
    if (code === 'EEXIST') {
      await f.controller.execute(plan);
      expect(await f.controller.pending()).toEqual([]);
      expect(await readFile(path.join(f.target, `${uuid}.exnf`), 'utf8')).toBe('concurrent output');
    } else {
      await expect(f.controller.execute(plan)).rejects.toThrow('exclusive creation failed');
      expect(await f.controller.pending()).toHaveLength(1);
      expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
    }
    expect(await readFile(path.join(f.vault, 'Alpha.md'), 'utf8')).toBe(f.content);
  });
  it('keeps tracked descendant markers visible despite Git ignore patterns', async () => {
    const f = await fixture();
    execFileSync('git', ['-C', f.target, 'add', '-f', `dist/${uuid}.exnf`]);
    expect((await f.controller.check(f.context)).errors.join(' ')).toContain('descendant marker');
  });
  it('blocks unignored linked descendants and repository validation failures', async () => {
    const f = await fixture();
    const linked = path.join(f.target, 'linked');
    await symlink(f.vault, linked, process.platform === 'win32' ? 'junction' : 'dir');
    expect((await f.controller.check(f.context)).errors.join(' ')).toContain('symbolic link');
    f.settings.externalRootIgnorePatterns = ['Alpha/linked/'];
    expect((await f.controller.check(f.context)).errors).toEqual([]);
    await writeFile(path.join(f.target, '.git', 'index'), 'invalid index');
    await expect(f.controller.check(f.context)).rejects.toThrow('Git filtering failed');
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
  });
  it('reads ownership without metadata cache and blocks read, parse, and enumeration errors', async () => {
    const f = await fixture();
    expect(await readMarkerRepairNotes(f.app, [])).toMatchObject([{ identity: { kind: 'valid', uuid }, notePath: 'Alpha.md' }]);
    await writeFile(path.join(f.vault, 'broken.md'), '---\nexnf: [\n---\n');
    await expect(f.controller.check(f.context)).rejects.toThrow('ownership');
    f.settings.templateExcludePatterns = ['broken.md'];
    expect((await f.controller.check(f.context)).errors).toEqual([]);
    f.list.mockRejectedValueOnce(new Error('enumeration failed'));
    await expect(f.controller.check(f.context)).rejects.toThrow('enumeration');
    f.read.mockRejectedValueOnce(new Error('read denied'));
    await expect(f.controller.check(f.context)).rejects.toThrow('ownership');
  });
  it('resumes after interruption following marker creation without rewriting either file', async () => {
    const f = await fixture();
    const plan = await f.controller.check(f.context);
    const check = f.controller.check.bind(f.controller);
    let checks = 0;
    vi.spyOn(f.controller, 'check').mockImplementation(async (...args) => {
      checks++;
      if (checks === 3) {
        throw new Error('interrupted after marker creation');
      }
      return check(...args);
    });
    await expect(f.controller.execute(plan)).rejects.toThrow('interrupted');
    expect(f.changed).toHaveBeenCalledWith(f.target, null);
    f.controller.dispose();
    const restarted = new MarkerRepairController(f.app, f.host);
    const pending = await restarted.pending();
    expect(pending).toHaveLength(1);
    const journal = pending[0];
    if (!journal) {
      throw new Error('Missing repair journal');
    }
    await writeFile(path.join(f.target, `${uuid}.exnf`), 'preserve interrupted output');
    await writeFile(path.join(f.vault, 'Alpha.md'), 'identity removed');
    await expect(restarted.execute(plan, journal.journalPath)).rejects.toThrow('identity');
    await writeFile(path.join(f.vault, 'Alpha.md'), f.content);
    await restarted.execute(await restarted.check(f.context), journal.journalPath);
    expect(await restarted.pending()).toEqual([]);
    expect(await readFile(path.join(f.target, `${uuid}.exnf`), 'utf8')).toBe('preserve interrupted output');
    expect(await readFile(path.join(f.vault, 'Alpha.md'), 'utf8')).toBe(f.content);
  });
  it('rejects excluded targets, local conflicts, identified reservations and unsafe known locations', async () => {
    const f = await fixture();
    f.settings.externalRootIgnorePatterns = ['Alpha/'];
    expect((await f.controller.check(f.context)).errors.join(' ')).toContain('included directory');
    f.settings.externalRootIgnorePatterns = [];
    await mkdir(path.join(f.target, `${uuid}.exnf`));
    expect((await f.controller.check(f.context)).errors.join(' ')).toContain('regular file');
    await rm(path.join(f.target, `${uuid}.exnf`), { recursive: true });
    await mkdir(path.join(f.vault, 'Alpha'));
    await writeFile(path.join(f.vault, 'Alpha', 'Child.md'), '---\nexnf: invalid\n---\n');
    expect((await f.controller.check(f.context)).errors.join(' ')).toContain('reserves');
    await writeFile(path.join(f.vault, 'Alpha', 'Child.md'), 'ordinary note');
    await writeFile(path.join(f.vault, 'Other.md'), '---\nexnf: invalid\n---\n');
    expect((await f.controller.check(f.context)).errors).toEqual([]);
    const other = path.join(f.external, 'other');
    await writeFile(other, 'not a directory');
    f.context.knownFolders = [other];
    await expect(f.controller.check(f.context)).rejects.toThrow('unsafe');
  });
  it('cancels checks without creating a marker', async () => {
    const f = await fixture();
    const abort = new AbortController();
    abort.abort();
    await expect(f.controller.check(f.context, abort.signal)).rejects.toThrow();
    expect(await readdir(f.target)).not.toContain(`${uuid}.exnf`);
  });
});
