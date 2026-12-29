import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile
} from 'node:fs/promises';
import path from 'node:path';
import {
  afterEach,
  describe,
  expect,
  it
} from 'vitest';

import {
  closeSandboxModals,
  createCliNote,
  formatCliResult,
  getSandboxVaultPath,
  readSandboxPluginId,
  resolveRepoPath,
  runSandboxCli,
  runSandboxEval,
  waitForSandboxModalText,
  writeMarker
} from './obsidianCliHarness.ts';

const UUID = '123e4567-e89b-42d3-a456-426614179987';
const NOTE_PATH = 'recovery-ui/A long note name for checking the recovery popup path wrapping.md';

describe('open recovery presentation integration', () => {
  afterEach(async () => {
    const result = runSandboxCli([
      'eval',
      'code=globalThis.exnfRecoveryUiCleanup?.(); delete globalThis.exnfRecoveryUiCleanup; delete globalThis.exnfRecoveryUiRelease; delete globalThis.exnfLaunchCapture;'
    ]);
    expect(result.status, formatCliResult(result)).toBe(0);
    await closeSandboxModals();
  });

  it.each(['beside', 'inside'])('opens the %s owner folder even with a matching child and routine notices off', async (layout) => {
    const pluginId = await readSandboxPluginId();
    const uuid = randomUUID();
    const name = `nav-${layout}-${uuid.slice(0, 8)}`;
    const owner = layout === 'beside' ? `${name}.md` : `${name}/${name}.md`;
    const source = `${name}/Research.md`;
    const folder = path.resolve(resolveRepoPath(`test/fixtures/sandbox/external-root/${name}`));
    const child = path.join(folder, 'Research');
    await writeMarker(name, uuid, '');
    await mkdir(child);
    await createCliNote(owner, uuid);
    const create = runSandboxCli(['create', `path=${source}`, 'content=Research notes', 'open']);
    expect(create.status, formatCliResult(create)).toBe(0);
    await expect.poll(() => runSandboxEval('app.workspace.getActiveFile()?.path').stdout).toContain(source);
    const noteBytes = async (): Promise<Buffer[]> => Promise.all([owner, source].map(async (file) => readFile(path.join(getSandboxVaultPath(), file))));
    const before = await noteBytes();

    const installed = runSandboxEval(`(() => {
      const plugin = app.plugins.plugins[${JSON.stringify(pluginId)}];
      const open = plugin.openExternalFolder;
      const run = plugin.scans.run;
      const notices = plugin.settings.showInheritedNotices;
      const capture = globalThis.exnfLaunchCapture = {paths: [], scans: 0};
      plugin.settings.showInheritedNotices = false;
      plugin.openExternalFolder = async folderPath => { capture.paths.push(folderPath); };
      plugin.scans.run = function(...args) { capture.scans++; return run.apply(this, args); };
      globalThis.exnfRecoveryUiCleanup = () => {
        plugin.openExternalFolder = open;
        plugin.scans.run = run;
        plugin.settings.showInheritedNotices = notices;
      };
      return 'Capture installed';
    })()`);
    expect(installed.status, formatCliResult(installed)).toBe(0);
    expect(installed.stdout).toContain('Capture installed');
    expect(runSandboxCli(['command', `id=${pluginId}:open-external-folder`]).status).toBe(0);
    const notice = await waitForSandboxModalText(owner, '.notice-container');
    expect(notice.status, formatCliResult(notice)).toBe(0);
    expect(notice.stdout).toContain(`Opened ${folder} because ${owner} owns the binding. ${child} also exists.`);
    const launches = runSandboxEval('JSON.stringify(globalThis.exnfLaunchCapture)');
    expect(launches.status, formatCliResult(launches)).toBe(0);
    expect(launches.stdout).toContain(JSON.stringify({ paths: [folder], scans: 0 }));
    expect(await noteBytes()).toEqual(before);
    expect((await readdir(folder)).sort()).toEqual([`${uuid}.exnf`, 'Research'].sort());
    expect(await readdir(child)).toEqual([]);
    expect(await readFile(path.join(folder, `${uuid}.exnf`), 'utf8')).toBe('');
  }, 30_000);

  it('asks before searching, shows cancellable nonblocking progress and wraps selectable paths', async () => {
    const pluginId = await readSandboxPluginId();
    await createCliNote(NOTE_PATH, UUID);
    expect(runSandboxCli(['open', `path=${NOTE_PATH}`]).status).toBe(0);
    await expect.poll(() => runSandboxCli(['eval', 'code=app.workspace.getActiveFile()?.path']).stdout).toContain(NOTE_PATH);
    await expect.poll(() => runSandboxCli(['eval', 'code=app.metadataCache.getFileCache(app.workspace.getActiveFile())?.frontmatter?.exnf']).stdout).toContain(
      UUID
    );

    // Pause this scan's first filesystem call while the actual progress notice is visible.
    const holdResult = runSandboxEval(`(() => {
      const scans = app.plugins.plugins[${JSON.stringify(pluginId)}].scans;
      const original = scans.run;
      const fs = require('node:fs/promises');
      const fileSystem = {
        resolveRealPath: async root => {
          await new Promise(resolve => { globalThis.exnfRecoveryUiRelease = resolve; });
          return fs.realpath(root);
        },
        readDirectoryEntries: folder => fs.readdir(folder, {withFileTypes: true}),
        readMarkerFile: marker => fs.readFile(marker, 'utf8')
      };
      scans.run = function(label, operation, options) {
        return original.call(this, label, control => operation({...control, fileSystem}), options);
      };
      globalThis.exnfRecoveryUiCleanup = () => {
        scans.run = original;
        globalThis.exnfRecoveryUiRelease?.();
      };
      return 'Scan hold installed';
    })()`);
    expect(holdResult.status, formatCliResult(holdResult)).toBe(0);
    expect(holdResult.stdout).toContain('Scan hold installed');
    expect(runSandboxCli(['command', `id=${pluginId}:open-external-folder`]).status).toBe(0);

    const prompt = await waitForSandboxModalText('Search for the external folder?', '.modal');
    expect(prompt.status, formatCliResult(prompt)).toBe(0);
    expect(prompt.stdout).toContain('Search for the external folder?');
    expect(prompt.stdout).toContain('not found at its expected location on this device');
    expect(prompt.stdout).toContain('Search the external root for a matching .exnf marker file?');
    expect(prompt.stdout).toContain('older .exnf markers');
    expect(prompt.stdout).toContain('configured ignores');
    expect(prompt.stdout).toContain('duplicate matches');
    const externalRootPath = path.resolve(resolveRepoPath('test/fixtures/sandbox/external-root'));
    for (const detail of [NOTE_PATH, externalRootPath, path.join(externalRootPath, NOTE_PATH.slice(0, -3)), `${UUID}.exnf`]) {
      expect(prompt.stdout).toContain(detail);
    }
    assertDetailsLayout('.external-note-folders-search-prompt');
    expect(runSandboxEval('typeof globalThis.exnfRecoveryUiRelease').stdout).toContain('undefined');
    const search = runSandboxEval(
      `Array.from(document.querySelectorAll('.external-note-folders-search-prompt button')).find(b=>b.textContent==='Search').click()`
    );
    expect(search.status, formatCliResult(search)).toBe(0);
    const progress = await waitForSandboxModalText(`Searching for ${NOTE_PATH}`, '.external-note-folders-search-progress');
    expect(progress.status, formatCliResult(progress)).toBe(0);
    expect(progress.stdout).toContain(`Searching for ${NOTE_PATH}`);
    expect(progress.stdout).toContain('folders checked');
    const pending = runSandboxEval(`(() => {
      const label = document.querySelector('.external-note-folders-search-progress');
      const cancel = label.closest('.notice').querySelector('button');
      return !document.querySelector('.modal') && cancel.textContent === 'Cancel' && !cancel.disabled;
    })()`);
    expect(pending.status, formatCliResult(pending)).toBe(0);
    expect(pending.stdout.trim()).toMatch(/^(?:=> )?true$/u);

    expect(runSandboxCli(['eval', 'code=globalThis.exnfRecoveryUiRelease()']).status).toBe(0);
    const results = await waitForSandboxModalText('External folder search results', '.external-note-folders-recovery-modal');
    expect(results.status, formatCliResult(results)).toBe(0);
    expect(results.stdout).toContain('not found at its expected location');
    expect(results.stdout).toContain('No matching .exnf marker');
    expect(results.stdout).not.toContain('found and opened');
    expect(results.stdout).toContain('Ignored or skipped folders are unchecked');
    expect(results.stdout).toContain('Searched root');
    expect(results.stdout).toContain(`${UUID}.exnf`);
    assertDetailsLayout('.external-note-folders-recovery-modal');
  }, 30_000);
});

function assertDetailsLayout(selector: string): void {
  const result = runSandboxCli([
    'eval',
    `code=(() => {
    const modal = document.querySelector(${JSON.stringify(selector)});
    const details = Array.from(modal.querySelectorAll('dd'));
    return details.length === 4 && details.every(el => {
      const style = getComputedStyle(el);
      return style.overflowWrap === 'anywhere' && style.userSelect === 'text' && el.scrollWidth <= el.clientWidth;
    });
  })()`
  ]);
  expect(result.status, formatCliResult(result)).toBe(0);
  expect(result.stdout.trim()).toMatch(/^(?:=> )?true$/u);
}
