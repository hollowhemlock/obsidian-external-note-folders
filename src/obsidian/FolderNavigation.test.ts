import type { App } from 'obsidian';
import type {
  Mock,
  MockInstance
} from 'vitest';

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

import type { RecoveryActions } from './FolderNavigation.ts';

import { auditFixture } from '../../test/support/auditFixture.ts';
import { buildLeafReport } from '../core/leafReport.ts';
import {
  DEFAULT_SETTINGS,
  navigationSettings
} from '../PluginSettings.ts';
import {
  inspectNavigationFolder,
  navigationFolderExists
} from '../storage/boundExternalFolder.ts';
import { scanExternalRoot } from '../storage/scanExternalRoot.ts';
import { AuditSession } from '../ui/auditSession.ts';
import { ExternalScanCoordinator } from './ExternalScanCoordinator.ts';
import { FolderLocations } from './FolderLocations.ts';
import { FolderNavigation } from './FolderNavigation.ts';
import { MarkerRepairController } from './MarkerRepairController.ts';
import { NavigationUi } from './NavigationUi.ts';

vi.mock('obsidian', async (original) => ({
  ...await original<object>(),
  Modal: class {
    public readonly buttons = new Map<string, { onclick?: () => void }>();
    public readonly close = vi.fn();
    public readonly contentEl = {
      createEl: (tag: string, { text }: { text: string }): object => {
        const element = {};
        if (tag === 'button') {
          this.buttons.set(text, element);
        }
        return element;
      }
    };

    public readonly titleEl = { setText: vi.fn() };

    public readonly open = (): void => {
      dialogs.push(this);
    };
  }
}));
vi.mock('../storage/boundExternalFolder.ts', async (original) => {
  const actual = await original<typeof import('../storage/boundExternalFolder.ts')>();
  return { ...actual, inspectNavigationFolder: vi.fn(actual.inspectNavigationFolder), navigationFolderExists: vi.fn(actual.navigationFolderExists) };
});
vi.mock('../storage/scanExternalRoot.ts', async (original) => {
  const actual = await original<typeof import('../storage/scanExternalRoot.ts')>();
  return { ...actual, scanExternalRoot: vi.fn(actual.scanExternalRoot) };
});

const uuid = '123e4567-e89b-42d3-a456-426614174000';
const other = '223e4567-e89b-42d3-a456-426614174000';
const owner = 'Alpha.md';
const child = 'Alpha/Research.md';
const roots: string[] = [];
const dialogs: { buttons: Map<string, { onclick?: () => void }>; close: Mock }[] = [];

interface Fixture {
  app: App;
  ask: MockInstance<NavigationUi['ask']>;
  busy: ReturnType<typeof vi.fn>;
  compare: MockInstance<NavigationUi['compare']>;
  dismiss: ReturnType<typeof vi.fn>;
  host: {
    active: ReturnType<typeof vi.fn<() => string>>;
    locations: FolderLocations;
    open: ReturnType<typeof vi.fn<(folder: string) => Promise<undefined>>>;
    recover: Mock<(plan: unknown, actions: RecoveryActions) => void>;
    repair: Mock<(ownerPath: string, folder: string, validate: () => Promise<void>) => Promise<void>>;
    scans: ExternalScanCoordinator;
    settings: () => typeof DEFAULT_SETTINGS;
    ui: NavigationUi;
  };
  mark: (name: string, id?: string) => Promise<string>;
  nav: FolderNavigation;
  notes: Map<string, string>;
  notify: MockInstance<NavigationUi['notify']>;
  offer: MockInstance<NavigationUi['offer']>;
  progress: MockInstance<NavigationUi['progress']>;
  root: string;
  scan: ReturnType<typeof vi.mocked<typeof scanExternalRoot>>;
  settings: typeof DEFAULT_SETTINGS;
  store: Map<string, unknown>;
  write: ReturnType<typeof vi.fn>;
}

async function fixture(source = child): Promise<Fixture> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'exnf-nav-')));
  roots.push(root);
  const notes = new Map([[owner, note()], [source, source === owner ? note() : 'Research']]);
  const store = new Map<string, unknown>();
  const write = vi.fn();
  const app = {
    loadLocalStorage: (key: string): unknown => store.get(key),
    metadataCache: { getFileCache: () => undefined },
    saveLocalStorage: (key: string, value: unknown): void => {
      store.set(key, value);
    },
    vault: {
      adapter: {
        list: async () => ({ files: [...notes.keys()], folders: [] }),
        read: async (file: string) => {
          const content = notes.get(file);
          if (content === undefined) {
            throw new Error('Note unavailable');
          }
          return content;
        },
        write
      },
      getAbstractFileByPath: (file: string) => notes.has(file) ? { path: file } : null,
      getMarkdownFiles: () => [...notes.keys()].map((file) => ({ path: file }))
    }
  } as unknown as App;
  const ui = new NavigationUi(app);
  const ask = vi.spyOn(ui, 'ask').mockImplementation(() => undefined);
  const notify = vi.spyOn(ui, 'notify').mockImplementation(() => undefined);
  const compare = vi.spyOn(ui, 'compare').mockImplementation(() => undefined);
  const offer = vi.spyOn(ui, 'offer').mockImplementation(() => undefined);
  const dismiss = vi.fn();
  const progress = vi.spyOn(ui, 'progress').mockReturnValue(dismiss);
  const scan = vi.mocked(scanExternalRoot);
  const settings = { ...DEFAULT_SETTINGS, externalRootPath: root };
  const busy = vi.fn();
  const host = {
    active: vi.fn(() => source),
    locations: new FolderLocations(app),
    open: vi.fn(async (_folder: string) => undefined),
    recover: vi.fn<(plan: unknown, actions: RecoveryActions) => void>(),
    repair: vi.fn<(ownerPath: string, folder: string, validate: () => Promise<void>) => Promise<void>>(),
    scans: new ExternalScanCoordinator(busy),
    settings: (): typeof DEFAULT_SETTINGS => settings,
    ui
  };
  const nav = new FolderNavigation(app, host);
  async function mark(name: string, id = uuid): Promise<string> {
    const folder = path.join(root, name);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, `${id}.exnf`), '');
    return folder;
  }
  return { app, ask, busy, compare, dismiss, host, mark, nav, notes, notify, offer, progress, root, scan, settings, store, write };
}
function note(id = uuid): string {
  return `---\nexnf: ${id}\n---\nBody`;
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  dialogs.length = 0;
  await Promise.all(roots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })));
});

describe('Open external folder', () => {
  it.each([owner, 'Alpha/Alpha.md'])('opens only the enclosing folder for %s even with a matching child and notices off', async (file) => {
    const f = await fixture();
    f.notes.delete(owner);
    f.notes.set(file, note());
    f.settings.showInheritedNotices = false;
    const folder = await f.mark('Alpha');
    const competitor = path.join(folder, 'Research');
    await mkdir(competitor);
    await f.nav.open(child);
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify.mock.calls[0]?.[0]).toContain(competitor);
    expect(f.notify.mock.calls[0]?.[0]).toContain(file);
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(await readdir(folder)).toEqual(expect.arrayContaining(['Research', `${uuid}.exnf`]));
    expect(await readdir(competitor)).toEqual([]);
  });
  it('explains a physically distinct competing child even when the two spellings normalize together', async () => {
    const source = 'Alpha/Café.md';
    const f = await fixture(source);
    f.settings.showInheritedNotices = false;
    const moved = await f.mark('Alpha/Café'.normalize('NFD'));
    const competitor = path.join(f.root, 'Alpha', 'Café');
    await mkdir(competitor, { recursive: true });
    f.host.locations.checked(f.root, uuid, moved, true);
    await f.nav.open(source);
    expect(f.host.open.mock.calls).toEqual([[moved]]);
    if ((await readdir(path.dirname(moved))).length === 2) {
      expect(f.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`${owner} owns the binding. ${competitor} also exists.`));
    } else {
      expect(f.notify).not.toHaveBeenCalled();
    }
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('launches before a slow child check, with optional routine notices', async () => {
    const source = 'Alpha/assets/Diagram.md';
    const f = await fixture(source);
    const folder = await f.mark('Alpha');
    const pending = Promise.withResolvers<boolean>();
    const probe = vi.mocked(navigationFolderExists).mockReturnValueOnce(pending.promise);
    const opening = f.nav.open(source);
    await vi.waitFor(() => {
      expect(probe).toHaveBeenCalled();
    });
    expect(f.host.open).toHaveBeenCalledWith(folder);
    pending.resolve(false);
    await opening;
    expect(f.notify).toHaveBeenCalledOnce();
    f.settings.showInheritedNotices = false;
    await f.nav.open(source);
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('opens an unbound structural parent without scanning or binding', async () => {
    const f = await fixture('Software.md');
    const folder = path.join(f.root, 'Software');
    await f.mark('Software/Alpha');
    await f.nav.open('Software.md');
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(await readdir(folder)).toEqual(['Alpha']);
  });
  it('refuses an automatic launch if the expected marker changes during a slow stale location check', async () => {
    const f = await fixture(owner);
    const folder = await f.mark('Alpha');
    const stale = path.join(f.root, 'Backup', 'Alpha');
    f.host.locations.checked(f.root, uuid, stale, true);
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof inspectNavigationFolder>>>();
    const inspect = vi.mocked(inspectNavigationFolder).mockReturnValueOnce(pending.promise);
    const opening = f.nav.open(owner);
    await vi.waitFor(() => {
      expect(inspect).toHaveBeenCalledWith(f.root, stale, expect.any(Function));
    });
    await rm(path.join(folder, `${uuid}.exnf`));
    await f.mark('Alpha', other);
    pending.resolve({ exists: false, uuids: [] });
    await expect(opening).rejects.toThrow('Marker changed');
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('rechecks the unbound destination after validating the note', async () => {
    const f = await fixture('Software.md');
    await f.mark('Software');
    vi.mocked(inspectNavigationFolder).mockResolvedValueOnce({ exists: true, uuids: [] });
    await expect(f.nav.open('Software.md')).rejects.toThrow('changed');
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('waits for a choice when another note owns a path and rejects duplicate owners', async () => {
    const f = await fixture('Software.md');
    const folder = await f.mark('Software');
    await f.nav.open('Software.md');
    expect(f.host.open).not.toHaveBeenCalled();
    const [, message, rows] = f.compare.mock.calls[0]!;
    expect(message).toContain(owner);
    expect(rows[0]?.actions.map((a) => a.label)).toEqual(['Open folder', 'Open Alpha.md']);
    await rows[0]?.actions[0]?.run();
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    f.notes.set('Other.md', note());
    for (const action of rows[0]!.actions) {
      await expect(action.run()).rejects.toThrow('Owner or marker changed');
    }
    await expect(f.nav.open('Software.md')).rejects.toThrow('unique owning note');
    expect(f.host.open).toHaveBeenCalledOnce();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('shows both known copies and the owning note when opening an unbound path', async () => {
    const source = 'Software.md';
    const f = await fixture(source);
    const folder = await f.mark('Software');
    const backup = await f.mark('Backup');
    f.host.locations.observed(await scanExternalRoot(f.root));
    f.scan.mockClear();

    await f.nav.open(source);
    const [title, message, rows] = f.compare.mock.calls[0]!;
    expect(title).toBe('Duplicate folder identifier');
    expect(message).toContain(owner);
    expect(rows.flatMap((row) => row.actions.map((action) => action.label))).toContain(`Open ${owner}`);
    expect(f.host.open).not.toHaveBeenCalled();
    for (const copy of [folder, backup]) {
      const row = rows.find((item) => item.text === copy)!;
      expect(row.actions[0]?.label).toBe('Inspect');
      await row.actions[0]!.run();
    }
    expect(f.host.open.mock.calls).toEqual([[folder], [backup]]);
    await f.nav.open(source);
    expect(f.compare).toHaveBeenCalledTimes(2);
    expect(f.host.open).toHaveBeenCalledTimes(2);
    await rm(path.join(backup, `${uuid}.exnf`));
    await expect(rows.find((row) => row.text === backup)!.actions[0]!.run()).rejects.toThrow('Marker changed');
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });
  it('offers a delayed unbound folder and rechecks its marker before opening', async () => {
    const source = 'Software.md';
    const f = await fixture(source);
    const folder = path.join(f.root, 'Software');
    await mkdir(folder);
    const opening = f.nav.open(source);
    f.host.active.mockReturnValue('Beta.md');
    await opening;
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.offer.mock.calls[0]?.[1].label).toBe('Open Software');
    await f.offer.mock.calls[0]![1].run();
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    await f.nav.open(source);
    await f.mark('Software');
    await expect(f.offer.mock.calls[1]![1].run()).rejects.toThrow('changed');
    expect(f.host.open).toHaveBeenCalledOnce();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it.each(['search', 'competing owners', 'another owner'])('defers the %s dialog after a note switch', async (kind) => {
    const source = kind === 'another owner' ? 'Software.md' : child;
    const f = await fixture(source);
    if (kind === 'another owner') {
      await f.mark('Software');
    } else if (kind === 'competing owners') {
      f.notes.set('Alpha/Alpha.md', note(other));
    }
    const opening = f.nav.open(source);
    f.host.active.mockReturnValue('Beta.md');
    await opening;
    expect(f.ask).not.toHaveBeenCalled();
    expect(f.compare).not.toHaveBeenCalled();
    expect(f.offer.mock.calls[0]?.[1].label).toBe('Review');
    await f.offer.mock.calls[0]![1].run();
    expect(kind === 'search' ? f.ask : f.compare).toHaveBeenCalledOnce();
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.host.open).not.toHaveBeenCalled();
  });
  it('rechecks the displayed Status owners, root and all markers before inspecting a shared copy', async () => {
    const f = await fixture(owner);
    const second = 'Alpha/Alpha.md';
    f.notes.set(second, note(other));
    const folder = await f.mark('Shared');
    await f.mark('Shared', other);
    const notes = [{ notePath: owner, uuid }, { notePath: second, uuid: other }];
    await f.nav.inspectBinding(f.root, folder, notes);
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    await f.mark('');
    await expect(f.nav.inspectBinding(f.root, f.root, [notes[0]!])).rejects.toThrow('Marker changed');
    await expect(f.nav.inspectBinding(path.join(f.root, 'Other'), folder, notes)).rejects.toThrow('changed');
    f.notes.set(second, 'no identity');
    await expect(f.nav.inspectBinding(f.root, folder, notes)).rejects.toThrow('changed');
    f.notes.set(second, note(other));
    await rm(path.join(folder, `${other}.exnf`));
    await expect(f.nav.inspectBinding(f.root, folder, notes)).rejects.toThrow('Marker changed');
    await writeFile(path.join(folder, '.exnf'), other);
    await expect(f.nav.inspectBinding(f.root, folder, [notes[0]!])).rejects.toThrow('Legacy marker');
    expect(f.host.open).toHaveBeenCalledOnce();
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });
  it('pairs competing notes with their own folders, never remembers a choice', async () => {
    const f = await fixture();
    f.notes.set('Alpha/Alpha.md', note(other));
    await f.mark('Alpha', other);
    const moved = await f.mark('Archive/Alpha');
    f.host.locations.checked(f.root, uuid, moved, true);
    await f.nav.open(child);
    expect(f.host.open).not.toHaveBeenCalled();
    const rows = f.compare.mock.calls[0]![2];
    const pair = rows.find((row) => row.text.includes(moved));
    expect(pair?.text).toContain(owner);
    await pair?.actions[0]?.run();
    await f.nav.open(child);
    expect(f.host.open.mock.calls).toEqual([[moved]]);
    expect(f.compare).toHaveBeenCalledTimes(2);
    expect(f.scan).not.toHaveBeenCalled();
  });
  it.each([uuid, other])('pairs all owners discovered after Status and rejects a shared row that lost %s', async (removed) => {
    const f = await fixture();
    const second = 'Alpha/Alpha.md';
    f.notes.set(second, note(other));
    const shared = await f.mark('Shared', other);
    await f.nav.inspectBinding(f.root, shared, [{ notePath: second, uuid: other }]);
    await f.mark('Shared');
    f.host.locations = new FolderLocations(f.app);
    expect(f.host.locations.known(f.root, uuid)).toEqual([]);
    await f.nav.open(child);
    const rows = f.compare.mock.calls[0]![2];
    expect(rows.map((row) => row.text)).toEqual([
      `${owner} · ${uuid} · See the verified locations below.`,
      `${second} · ${other} · See the verified locations below.`,
      `${owner}, ${second} → ${shared}`
    ]);
    expect(rows.flatMap((row) => row.actions.map((action) => action.label))).toEqual([`Open ${owner}`, `Open ${second}`, 'Inspect folder']);
    expect(f.host.locations.known(f.root, uuid)).toEqual([shared]);
    const inspect = rows[2]!.actions[0]!;
    await inspect.run();
    expect(f.notify).toHaveBeenCalledWith(expect.stringContaining(other));
    await rm(path.join(shared, `${removed}.exnf`));
    await expect(inspect.run()).rejects.toThrow('Marker changed');
    expect(f.host.open.mock.calls).toEqual([[shared], [shared]]);
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });
  it('shows the verified owner even if the folder was remembered only for a different owner', async () => {
    const f = await fixture();
    const second = 'Alpha/Alpha.md';
    f.notes.set(second, note(other));
    const folder = await f.mark('Reassigned');
    f.host.locations.checked(f.root, other, folder, true);
    await f.nav.open(child);
    const rows = f.compare.mock.calls[0]![2];
    expect(rows.filter((row) => row.text.includes(' → ')).map((row) => row.text)).toEqual([`${owner} → ${folder}`]);
    const searches = rows.flatMap((row) => row.actions).filter((action) => action.closeOnSelect === true);
    expect(searches.map((action) => action.label)).toEqual([`Find folder for ${second}`]);
    expect(f.host.locations.known(f.root, other)).toEqual([]);
    expect(f.host.locations.known(f.root, uuid)).toEqual([folder]);
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('keeps unchecked locations visible without offering to inspect them for either owner', async () => {
    const f = await fixture();
    const second = 'Alpha/Alpha.md';
    f.notes.set(second, note(other));
    const occupied = path.join(f.root, 'Alpha');
    await writeFile(occupied, 'ordinary file');
    const shared = await f.mark('Shared');
    await f.mark('Shared', other);
    await writeFile(path.join(shared, 'bad.exnf'), '');
    await f.mark('');
    f.host.locations.checked(f.root, uuid, f.root, true);
    f.host.locations.checked(f.root, other, shared, true);
    await f.nav.open(child);
    const rows = f.compare.mock.calls[0]![2];
    for (const folder of [occupied, shared, f.root]) {
      expect(rows.find((row) => row.text.includes(`Unchecked: ${folder} ·`))?.actions).toEqual([]);
    }
    expect(rows.flatMap((row) => row.actions).filter((action) => action.closeOnSelect === true)).toHaveLength(2);
    expect(f.host.locations.known(f.root, uuid)).toEqual([f.root, shared]);
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('does not silently follow one sanitized alias when two notes claim the same destination', async () => {
    const f = await fixture();
    f.notes.set('Alpha..md', note(other));
    const first = await f.mark('Alpha');
    const second = await f.mark('Archive/Alpha', other);
    f.host.locations.checked(f.root, other, second, true);
    await f.nav.open(child);
    const rows = f.compare.mock.calls[0]![2];
    expect(rows.map((row) => row.text)).toEqual(expect.arrayContaining([`${owner} → ${first}`, `Alpha..md → ${second}`]));
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
    f.notes.delete('Alpha..md');
    await expect(rows.find((row) => row.text.includes(second))!.actions[0]!.run()).rejects.toThrow('changed');
    expect(f.host.open).not.toHaveBeenCalled();
  });
  it('distinguishes physical directories with equivalent Unicode names when comparing owners', async () => {
    const f = await fixture();
    f.notes.set('Alpha/Alpha.md', note(other));
    const first = await f.mark('Café');
    const second = await f.mark('Café'.normalize('NFD'), other);
    f.host.locations.checked(f.root, uuid, first, true);
    f.host.locations.checked(f.root, other, second, true);
    await f.nav.open(child);
    const rows = f.compare.mock.calls[0]![2].filter((row) => row.text.includes(' → '));
    const distinct = (await readdir(f.root)).length === 2;
    expect(rows).toHaveLength(distinct ? 2 : 1);
    for (const row of rows) {
      await row.actions[0]!.run();
    }
    expect(f.host.open.mock.calls).toEqual(distinct ? [[first], [second]] : [[first]]);
    expect(f.scan).not.toHaveBeenCalled();
  });
  it.each([true, false])('closes the owner comparison before a background search, automatic search %s', async (automatic) => {
    const f = await fixture();
    f.settings.automaticFolderSearch = automatic;
    f.notes.set('Alpha/Alpha.md', note(other));
    await f.mark('Alpha', other);
    const moved = await f.mark('Archive/Alpha');
    f.compare.mockRestore();
    await f.nav.open(child);
    const [dialog] = dialogs;
    expect(dialog?.close).not.toHaveBeenCalled();
    dialog?.buttons.get(`Find folder for ${owner}`)?.onclick?.();
    expect(dialog?.close).toHaveBeenCalledOnce();
    if (!automatic) {
      await vi.waitFor(() => {
        expect(f.ask).toHaveBeenCalledOnce();
      });
      await f.ask.mock.calls[0]![1]();
    }
    await vi.waitFor(() => {
      expect(f.host.open.mock.calls).toEqual([[moved]]);
    });
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.progress).toHaveBeenCalledOnce();
    expect(f.dismiss).toHaveBeenCalledOnce();
  });
  it('asks first, then remembers a verified relative path across restarts, segregated by root', async () => {
    const f = await fixture();
    const moved = await f.mark('Archive/Alpha');
    await f.nav.open(child);
    expect(f.ask).toHaveBeenCalledOnce();
    expect(f.scan).not.toHaveBeenCalled();
    await f.ask.mock.calls[0]![1]();
    expect(f.progress).toHaveBeenCalledOnce();
    expect(f.dismiss).toHaveBeenCalledOnce();
    expect(f.host.recover).not.toHaveBeenCalled();
    f.host.locations = new FolderLocations(f.app);
    expect(f.host.locations.known(path.join(f.root, 'Other'), uuid)).toEqual([]);
    await new FolderNavigation(f.app, f.host).open(child);
    expect(f.host.open.mock.calls).toEqual([[moved], [moved]]);
    expect(f.scan).toHaveBeenCalledOnce();
    expect(JSON.stringify([...f.store.values()])).not.toContain(JSON.stringify(f.root).slice(1, -1));
    await rm(path.join(moved, `${uuid}.exnf`));
    await f.nav.open(child);
    expect(f.host.locations.known(f.root, uuid)).toEqual([]);
    expect(f.ask).toHaveBeenCalledTimes(2);
  });
  it('works against a partial root and recognizes a returning folder without rebinding', async () => {
    const f = await fixture();
    const complete = await f.mark('Alpha');
    const partial = path.join(f.root, 'Partial');
    const present = await f.mark('Partial/Beta', other);
    f.notes.set('Beta.md', note(other));
    const originalNotes = [...f.notes];
    await f.nav.open(child);
    f.settings.externalRootPath = partial;
    f.settings.automaticFolderSearch = true;
    await f.nav.open(child);
    const [plan, actions] = f.host.recover.mock.calls[0]!;
    expect(plan).toMatchObject({ activeMatches: [], errors: [], expectedState: { kind: 'missing' }, notePath: owner });
    expect(actions.inherited).toBe(true);
    expect(await readdir(partial)).toEqual(['Beta']);
    f.host.active.mockReturnValue('Beta.md');
    await f.nav.open('Beta.md');
    const returned = await f.mark('Partial/Alpha');
    f.host.active.mockReturnValue(child);
    await f.nav.open(child);
    expect(f.host.open.mock.calls).toEqual([[complete], [present], [returned]]);
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.host.repair).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect([...f.notes]).toEqual(originalNotes);
    expect(await readdir(returned)).toEqual([`${uuid}.exnf`]);
  });
  it('retains additional UUID evidence when the second owner opens its expected path', async () => {
    const f = await fixture(owner);
    const alpha = await f.mark('Alpha');
    await f.mark('Alpha', other);
    const beta = await f.mark('Beta', other);
    await f.nav.open(owner);
    f.notes.set('Beta.md', note(other));
    f.host.active.mockReturnValue('Beta.md');
    await f.nav.open('Beta.md');
    expect(f.host.open.mock.calls).toEqual([[alpha]]);
    expect(f.compare.mock.calls[0]?.[2].map((row) => row.text)).toEqual([beta, alpha]);
    expect(f.scan).not.toHaveBeenCalled();
  });

  it('discards a deferred recovery when the search exclusions change before Review', async () => {
    const f = await fixture(owner);
    await f.nav.open(owner);
    f.host.active.mockReturnValue('Beta.md');
    await f.ask.mock.calls[0]![1]();
    f.settings.externalRootIgnorePatterns = ['Alpha/'];
    await expect(f.offer.mock.calls[0]![1].run()).rejects.toThrow('changed');
    expect(f.host.recover).not.toHaveBeenCalled();
    expect(f.host.open).not.toHaveBeenCalled();
  });

  it('refuses a recovery write after a new known match appears', async () => {
    const f = await fixture(owner);
    f.settings.automaticFolderSearch = true;
    await f.nav.open(owner);
    const actions = f.host.recover.mock.calls[0]![1];
    await expect(actions.validate()).resolves.toBeUndefined();
    const moved = await f.mark('Other/Alpha');
    f.host.locations.checked(f.root, uuid, moved, true);
    await expect(actions.validate()).rejects.toThrow('known marker locations changed');
    expect(f.host.open).not.toHaveBeenCalled();
    expect(await readdir(f.root)).toEqual(['Other']);
  });

  it('rechecks the marker after switching notes and opens only on request', async () => {
    const f = await fixture();
    const moved = await f.mark('Other/Alpha');
    await f.nav.open(child);
    f.host.active.mockReturnValue('Beta.md');
    await f.ask.mock.calls[0]![1]();
    expect(f.host.open).not.toHaveBeenCalled();
    await f.offer.mock.calls[0]![1].run();
    expect(f.host.open.mock.calls).toEqual([[moved]]);
    expect(f.host.recover).not.toHaveBeenCalled();
  });

  it('scopes remembered folders to the vault path on older desktop versions', async () => {
    const f = await fixture(owner);
    const moved = await f.mark('Archive/Alpha');
    function legacy(vault: string): App {
      return { vault: { adapter: { getBasePath: () => path.join(f.root, vault, 'Vault') } } } as unknown as App;
    }
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    try {
      new FolderLocations(legacy('first')).checked(f.root, uuid, moved, true);
      expect(new FolderLocations(legacy('first')).known(f.root, uuid)).toEqual([moved]);
      expect(new FolderLocations(legacy('second')).known(f.root, uuid)).toEqual([]);
      expect([...storage.values()]).toEqual([JSON.stringify({ [uuid]: [path.join('Archive', 'Alpha')] })]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('opens one folder even if the cached spelling differs only in case', async () => {
    const f = await fixture(owner);
    const folder = await f.mark('Alpha');
    f.host.locations.checked(f.root, uuid, path.join(f.root, 'ALPHA'), true);
    await f.nav.open(owner);
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    expect(f.compare).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('remembers Status results for Open after restart only if report preparation completed', async () => {
    const f = await fixture();
    const moved = await f.mark('Moved');
    const snapshot = auditFixture();
    snapshot.externalRoot = f.root;
    snapshot.external.rootPath = f.root;
    snapshot.folders.push(moved);
    snapshot.external.bindings.set(uuid, moved);
    let cancel = true;
    const session = new AuditSession({
      analyze: async (scan): Promise<ReturnType<typeof buildLeafReport>> => buildLeafReport(scan),
      mutationState: (): { active: boolean; activity: number; sequence: number } => ({ active: false, activity: 0, sequence: 0 }),
      observed: (scan): void => {
        f.host.locations.observed(scan.external, f.root);
      },
      scan: async (): Promise<typeof snapshot> => snapshot,
      status: vi.fn(),
      update: async (): Promise<void> => {
        if (cancel) {
          session.cancel();
        }
      }
    });
    await session.refresh('unfiltered');
    expect(session.failure).toBeNull();
    expect(session.snapshot).toBeUndefined();
    f.host.locations = new FolderLocations(f.app);
    await f.nav.open(child);
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.ask).toHaveBeenCalledOnce();
    cancel = false;
    await session.refresh('unfiltered');
    expect(session.snapshot).toBe(snapshot);
    f.host.locations = new FolderLocations(f.app);
    await f.nav.open(child);
    expect(f.host.open.mock.calls).toEqual([[moved]]);
    expect(f.ask).toHaveBeenCalledOnce();
    expect(f.scan).not.toHaveBeenCalled();
  });
  it('retains known duplicate locations without choosing one even at the expected path', async () => {
    const f = await fixture(owner);
    const folder = await f.mark('Alpha');
    const backup = await f.mark('Backup/Alpha');
    f.host.locations.observed(await scanExternalRoot(f.root));
    f.host.locations = new FolderLocations(f.app);
    await f.nav.open(owner);
    const rows = f.compare.mock.calls[0]![2];
    expect(f.host.open).not.toHaveBeenCalled();
    for (const row of rows) {
      await row.actions[0]?.run();
    }
    expect(f.host.open.mock.calls).toEqual([[folder], [backup]]);
    await f.nav.open(owner);
    expect(f.compare).toHaveBeenCalledTimes(2);
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.write).not.toHaveBeenCalled();
  });
  it('retains a root-level duplicate across restarts until its marker is removed', async () => {
    const f = await fixture(owner);
    f.settings.automaticFolderSearch = true;
    const moved = await f.mark('Archive/Alpha');
    await f.mark('');
    await f.nav.open(owner);
    f.host.locations = new FolderLocations(f.app);
    await f.nav.open(owner);
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.compare).toHaveBeenCalledTimes(2);
    for (const [, , rows] of f.compare.mock.calls) {
      expect(rows.find((row) => row.text.includes(`Unchecked: ${f.root} ·`))?.actions).toEqual([]);
      expect(rows.find((row) => row.text === moved)?.actions[0]?.label).toBe('Inspect');
    }
    await rm(path.join(f.root, `${uuid}.exnf`));
    await f.nav.open(owner);
    expect(f.host.open.mock.calls).toEqual([[moved]]);
    expect(new FolderLocations(f.app).known(f.root, uuid)).toEqual([moved]);
  });
  it('indexes observations under the resolved root and includes overlapping identities for write checks', async () => {
    const f = await fixture(owner);
    const canonical = path.join(f.root, 'Resolved');
    await f.mark('Archive/Alpha');
    for (const name of ['', 'Alpha/dist', 'Alpha', 'Alpha-other']) {
      await f.mark(name, other);
    }
    f.host.locations.observed(await scanExternalRoot(f.root), canonical);
    const cache = new FolderLocations(f.app);
    expect(cache.known(f.root, uuid)).toEqual([]);
    const moved = path.join(canonical, 'Archive', 'Alpha');
    const expected = path.join(canonical, 'Alpha');
    expect(cache.known(canonical, uuid)).toEqual([moved]);
    expect(cache.knownForWrite(canonical, uuid, expected).sort()).toEqual([canonical, expected, path.join(expected, 'dist'), moved].sort());
    expect(cache.knownForWrite(canonical, uuid, path.join(expected, 'child')).sort()).toEqual([canonical, expected, moved].sort());
  });
  it('retains in-root observations even when the destination policy rejects a folder name', async () => {
    const f = await fixture(owner);
    const directory = await f.mark('..Backup/Alpha');
    const healthy = await f.mark('Archive/Alpha');
    f.settings.automaticFolderSearch = true;
    await f.nav.open(owner);
    f.host.locations.checked(f.root, uuid, path.resolve(f.root, '..', 'Outside'), true);
    expect(new FolderLocations(f.app).known(f.root, uuid).sort()).toEqual([directory, healthy].sort());
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.compare.mock.calls[0]?.[2].some((row) => row.text.includes(directory))).toBe(true);
  });
  it.each(['Alpha', 'Archive/Alpha'])('warns on extra UUIDs at %s and preserves both markers', async (name) => {
    const f = await fixture(owner);
    f.settings.automaticFolderSearch = true;
    const folder = await f.mark(name);
    await f.mark(name, other);
    await f.nav.open(owner);
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    expect(f.notify).toHaveBeenCalledWith(expect.stringContaining(other));
    expect(await readdir(folder)).toEqual([`${uuid}.exnf`, `${other}.exnf`]);
  });
  it.each(['Alpha', 'Backup/Alpha'])('keeps healthy copies inspectable when %s becomes unchecked', async (name) => {
    const f = await fixture(owner);
    const expected = await f.mark('Alpha');
    const backup = await f.mark('Backup/Alpha');
    f.host.locations.observed(await scanExternalRoot(f.root));
    const unchecked = path.join(f.root, name);
    const healthy = unchecked === expected ? backup : expected;
    await writeFile(path.join(unchecked, 'bad.exnf'), '');
    await f.nav.open(owner);
    expect(f.host.open).not.toHaveBeenCalled();
    const rows = f.compare.mock.calls[0]![2];
    const problem = rows.find((row) => row.text.includes('Unchecked'));
    expect(problem?.text).toContain(unchecked);
    expect(problem?.actions).toEqual([]);
    await rows.find((row) => row.text === healthy)?.actions[0]?.run();
    expect(f.host.open.mock.calls).toEqual([[healthy]]);
    f.host.locations = new FolderLocations(f.app);
    expect(f.host.locations.known(f.root, uuid)).toEqual(expect.arrayContaining([expected, backup]));
    await f.nav.open(owner);
    expect(f.compare).toHaveBeenCalledTimes(2);
    expect(f.host.open).toHaveBeenCalledOnce();
    expect(f.scan).toHaveBeenCalledOnce();
  });
  it.each(['malformed marker', 'legacy conflict', 'unchecked cached location'])(
    'can search from a %s and only offers explicit inspection of a healthy copy',
    async (scenario) => {
      const f = await fixture(owner);
      const cached = scenario === 'unchecked cached location';
      f.settings.automaticFolderSearch = scenario === 'legacy conflict';
      const folder = path.join(f.root, cached ? 'Backup' : 'Alpha');
      await mkdir(folder);
      if (cached) {
        f.host.locations.checked(f.root, uuid, folder, true);
      }
      if (scenario === 'legacy conflict') {
        await f.mark('Alpha', other);
        await writeFile(path.join(folder, '.exnf'), uuid);
      } else {
        await writeFile(path.join(folder, 'bad.exnf'), '');
      }
      const moved = await f.mark('Archive/Alpha');
      await f.nav.open(owner);
      if (!f.settings.automaticFolderSearch) {
        expect(f.scan).not.toHaveBeenCalled();
        const [prompt, search, repair] = f.ask.mock.calls[0]!;
        expect(prompt.unchecked.join(' ')).toContain(folder);
        expect(repair).toBeUndefined();
        await search();
      }
      expect(f.host.open).not.toHaveBeenCalled();
      expect(f.host.recover).not.toHaveBeenCalled();
      expect(f.scan).toHaveBeenCalledOnce();
      const rows = f.compare.mock.calls[0]![2];
      expect(rows.find((row) => row.text.includes(`Unchecked: ${folder}`))?.actions).toEqual([]);
      await rows.find((row) => row.text === moved)?.actions[0]?.run();
      expect(f.host.open.mock.calls).toEqual([[moved]]);
      expect(f.write).not.toHaveBeenCalled();
    }
  );
  it.each(['superseded search', 'legacy conflict'])('retains Open evidence from a %s for repair after a restart and exclusion', async (scenario) => {
    const f = await fixture(owner);
    const directory = scenario === 'superseded search' ? 'Archive' : 'Alpha';
    const existing = await f.mark(directory, other);
    if (scenario === 'superseded search') {
      const result = await scanExternalRoot(f.root);
      const pending = Promise.withResolvers<typeof result>();
      f.scan.mockReturnValueOnce(pending.promise);
      f.settings.automaticFolderSearch = true;
      const opening = f.nav.open(owner);
      await vi.waitFor(() => {
        expect(f.progress).toHaveBeenCalledOnce();
      });
      f.notes.set(owner, 'no identity');
      pending.resolve(result);
      await expect(opening).rejects.toThrow('changed');
    } else {
      await writeFile(path.join(existing, '.exnf'), uuid);
      await f.nav.open(owner);
      expect(f.ask.mock.calls[0]![0].unchecked.join(' ')).toContain(other);
      expect(f.scan).not.toHaveBeenCalled();
    }
    expect(f.host.open).not.toHaveBeenCalled();
    const targetPath = path.join(f.root, 'Beta');
    await mkdir(targetPath);
    Object.assign(f.settings, { externalRootIgnorePatterns: [`${directory}/`] });
    f.notes.set('Beta.md', note(other));
    const locations = new FolderLocations(f.app);
    const repair = new MarkerRepairController(f.app, {
      assertNoPending: vi.fn(),
      changed: vi.fn(),
      journalRoot: (): string => path.join(f.root, 'journals'),
      markerObservations: (id, root, target): Map<string, number> => locations.observationsForWrite(root, id, target),
      mutate: async (operation): Promise<void> => operation(),
      openFolder: f.host.open,
      refresh: vi.fn(),
      sequence: (): number => 0,
      settings: f.host.settings
    });
    const plan = await repair.check({
      externalRootPath: f.root,
      ignorePatterns: f.settings.externalRootIgnorePatterns,
      knownFolders: [],
      notePath: 'Beta.md',
      targetPath,
      templatePatterns: [],
      uuid: other
    });
    expect(plan.knownMatches).toEqual([existing]);
    await expect(repair.execute(plan)).rejects.toThrow(existing);
    expect(await readdir(targetPath)).toEqual([]);
    expect(f.write).not.toHaveBeenCalled();
  });
  it.each(['unbound', 'expected', 'cached'])('retains valid UUIDs beside malformed evidence on %s inspection', async (where) => {
    const f = await fixture(owner);
    const folder = await f.mark(where === 'cached' ? 'Archive' : 'Alpha', other);
    await writeFile(path.join(folder, '.exnf'), 'invalid');
    if (where === 'cached') {
      f.host.locations.checked(f.root, uuid, folder, true);
    }
    if (where === 'unbound') {
      f.notes.set(owner, 'no identity');
      await expect(f.nav.open(owner)).rejects.toThrow('Cannot verify');
    } else {
      await f.nav.open(owner);
      expect(f.ask).toHaveBeenCalledOnce();
    }
    const valid = await f.mark('Beta', other);
    f.notes.set('Beta.md', note(other));
    f.host.active.mockReturnValue('Beta.md');
    await f.nav.open('Beta.md');
    expect(f.host.open).not.toHaveBeenCalled();
    const rows = f.compare.mock.calls[0]![2];
    expect(rows.find((row) => row.text.includes(`Unchecked: ${folder}`))?.actions).toEqual([]);
    await rows.find((row) => row.text === valid)!.actions[0]!.run();
    expect(f.host.open.mock.calls).toEqual([[valid]]);
  });
  it('retains unchecked cached evidence when a filtered search finds no verified copies', async () => {
    const f = await fixture(owner);
    const folder = await f.mark('Backup/Alpha');
    f.host.locations.checked(f.root, uuid, folder, true);
    await writeFile(path.join(folder, 'bad.exnf'), '');
    await mkdir(path.join(f.root, 'Alpha'));
    f.settings.externalRootIgnorePatterns = ['Backup/'];
    await f.nav.open(owner);
    const [, search, repair] = f.ask.mock.calls[0]!;
    expect(repair).toBeUndefined();
    await search();
    const [plan, actions] = f.host.recover.mock.calls[0]!;
    expect(plan).toMatchObject({ canAdoptExpected: false, canCreateExpected: false, errors: [expect.stringContaining(folder)] });
    await expect(actions.validate()).rejects.toThrow('Unchecked');
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(new FolderLocations(f.app).known(f.root, uuid)).toEqual([folder]);
  });
  it.each([false, true])('allows a read-only search with an occupied expected path (automatic = %s)', async (automatic) => {
    const f = await fixture(owner);
    f.settings.automaticFolderSearch = automatic;
    const occupied = path.join(f.root, 'Alpha');
    await writeFile(occupied, 'ordinary file');
    const moved = await f.mark('Archive/Alpha');
    await f.nav.open(owner);
    if (!automatic) {
      expect(f.scan).not.toHaveBeenCalled();
      const [prompt, search, repair] = f.ask.mock.calls[0]!;
      expect(prompt.unchecked.join(' ')).toContain(occupied);
      expect(repair).toBeUndefined();
      await search();
    }
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.host.open).not.toHaveBeenCalled();
    const rows = f.compare.mock.calls[0]![2];
    expect(rows.find((row) => row.text.includes(occupied))?.actions).toEqual([]);
    await rows.find((row) => row.text === moved)!.actions[0]!.run();
    expect(f.host.open.mock.calls).toEqual([[moved]]);
    expect(f.write).not.toHaveBeenCalled();
  });
  it('blocks candidate adoption when the expected path cannot be checked', async () => {
    const f = await fixture(owner);
    f.settings.automaticFolderSearch = true;
    await writeFile(path.join(f.root, 'Alpha'), 'ordinary file');
    await mkdir(path.join(f.root, 'Archive', 'Alpha'), { recursive: true });
    await f.nav.open(owner);
    const [plan, actions] = f.host.recover.mock.calls[0]!;
    expect(plan).toMatchObject({ canAdoptExpected: false, canCreateExpected: false, errors: [expect.stringContaining('occupied')] });
    await expect(actions.validate()).rejects.toThrow('occupied');
    expect(f.host.open).not.toHaveBeenCalled();
  });
  it('keeps an unsafe expected path unavailable while inspecting a verified cached copy', async () => {
    const f = await fixture('..Backup.md');
    f.notes.set('..Backup.md', note());
    const unsafe = await f.mark('..Backup');
    const safe = await f.mark('Archive/Alpha');
    f.host.locations.checked(f.root, uuid, safe, true);
    await f.nav.open('..Backup.md');
    expect(f.host.open).not.toHaveBeenCalled();
    const rows = f.compare.mock.calls[0]![2];
    expect(rows.find((row) => row.text.includes(unsafe))?.actions).toEqual([]);
    await rows.find((row) => row.text === safe)!.actions[0]!.run();
    expect(f.host.open.mock.calls).toEqual([[safe]]);
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.host.repair).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });
  it('offers a verified cached copy when the owner path cannot fit this device root', async () => {
    const deep = `${'123456789012/'.repeat(19)}Alpha.md`;
    const f = await fixture(deep);
    f.notes.set(deep, note());
    const moved = await f.mark('Archive/Alpha');
    f.host.locations.checked(f.root, uuid, moved, true);
    await f.nav.open(deep);
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.scan).not.toHaveBeenCalled();
    const rows = f.compare.mock.calls[0]![2];
    expect(rows.find((row) => row.text.includes('exceeds'))?.actions).toEqual([]);
    await rows.find((row) => row.text === moved)!.actions[0]!.run();
    expect(f.host.open.mock.calls).toEqual([[moved]]);
    expect(f.write).not.toHaveBeenCalled();
  });
  it('keeps extra marker warnings after opening from an overlong supporting path', async () => {
    const deep = `Alpha/${'123456789012/'.repeat(19)}Research.md`;
    const f = await fixture(deep);
    f.settings.showInheritedNotices = false;
    const folder = await f.mark('Alpha');
    await f.mark('Alpha', other);
    await f.nav.open(deep);
    expect(f.host.open.mock.calls).toEqual([[folder]]);
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(other));
    expect(f.scan).not.toHaveBeenCalled();
  });
  it.each(['Alpha/Other.md', 'Beta.md'])('offers a delayed result after switching to %s, and rechecks the owner on click', async (next) => {
    const f = await fixture();
    await f.mark('Archive/Alpha');
    await f.nav.open(child);
    f.host.active.mockReturnValue(next);
    await f.ask.mock.calls[0]![1]();
    expect(f.host.open).not.toHaveBeenCalled();
    expect(f.host.recover).not.toHaveBeenCalled();
    f.notes.set(owner, note(other));
    await expect(f.offer.mock.calls[0]![1].run()).rejects.toThrow('changed');
    expect(f.host.open).not.toHaveBeenCalled();
  });
  it('cancels without caching or opening, keeps direct opens available and never queues', async () => {
    const f = await fixture();
    f.settings.automaticFolderSearch = true;
    await f.mark('Archive/Alpha');
    const result = await scanExternalRoot(f.root);
    const pending = Promise.withResolvers<typeof result>();
    f.scan.mockClear().mockReturnValueOnce(pending.promise);
    const opening = f.nav.open(child);
    await vi.waitFor(() => {
      expect(f.progress).toHaveBeenCalledOnce();
    });
    f.host.scans.active?.cancel?.();
    await f.nav.open(child);
    expect(f.busy).toHaveBeenCalledOnce();
    f.notes.set('Other.md', note(other));
    f.host.active.mockReturnValue('Other.md');
    const direct = await f.mark('Other', other);
    await f.nav.open('Other.md');
    pending.resolve(result);
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.host.locations.known(f.root, uuid)).toEqual([]);
    expect(f.host.open.mock.calls).toEqual([[direct]]);
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.dismiss).toHaveBeenCalledOnce();
  });
  it('offers only an explicit repair of the enclosing binding and validates it again', async () => {
    const f = await fixture();
    await mkdir(path.join(f.root, 'Alpha'));
    await f.nav.open(child);
    expect(f.host.repair).not.toHaveBeenCalled();
    await f.ask.mock.calls[0]![2]?.();
    expect(f.host.repair).toHaveBeenCalledWith(owner, path.join(f.root, 'Alpha'), expect.any(Function));
    const validate = f.host.repair.mock.calls[0]![2];
    f.notes.set(child, note(other));
    await expect(validate()).rejects.toThrow('changed');
    expect(f.write).not.toHaveBeenCalled();
    expect(await readdir(path.join(f.root, 'Alpha'))).toEqual([]);
  });
  it('loads conservative defaults and accepts each explicit preference', () => {
    expect(navigationSettings(null)).toEqual({ automaticFolderSearch: false, noteLayout: 'beside', showInheritedNotices: true });
    const overrides = { automaticFolderSearch: true, noteLayout: 'inside' as const, showInheritedNotices: false };
    expect(navigationSettings(overrides)).toEqual(overrides);
  });
});
