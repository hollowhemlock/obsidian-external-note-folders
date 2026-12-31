import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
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

import { EXNF_LEGACY_MARKER_FILE_NAME } from '../core/contracts.ts';
import { buildExnfMarkerFileName } from '../core/marker.ts';
import {
  assertExpectedMarkerMatches,
  ensureExpectedBoundExternalFolder,
  inspectExpectedExternalFolder,
  inspectNavigationFolder,
  navigationFolderExists,
  writeExpectedMarkerIfMissingOrMatching,
  writeExpectedMarkerIfUnmarked,
  writeMarkerToExistingUnmarkedFolder
} from './boundExternalFolder.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, readdir: vi.fn(original.readdir) };
});

const VALID_UUID = '123e4567-e89b-42d3-a456-426614174000';
const OTHER_UUID = '123e4567-e89b-42d3-a456-426614174001';
const THIRD_UUID = '123e4567-e89b-42d3-a456-426614174002';

describe('read-only navigation folder checks', () => {
  const tempDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirectories.splice(0).map(async (folder) => rm(folder, { force: true, recursive: true })));
  });

  it('distinguishes a missing path from an unmarked directory without creating or traversing children', async () => {
    const root = await createTempRoot(tempDirectories);
    const parent = path.join(root, 'Projects');
    const child = path.join(parent, 'Alpha');
    expect(await inspectNavigationFolder(root, child)).toEqual({ exists: false, uuids: [] });
    expect(await readdir(root)).toEqual([]);
    await mkdir(child, { recursive: true });
    await writeFile(markerPath(child), '');
    expect(await inspectNavigationFolder(root, parent)).toEqual({ exists: true, uuids: [] });
    expect(await readdir(parent)).toEqual(['Alpha']);
  });

  it('probes a child directory without reading its contents', async () => {
    const root = await createTempRoot(tempDirectories);
    const child = path.join(root, 'Research');
    await mkdir(child);
    await writeFile(path.join(child, '.exnf'), 'malformed');
    vi.mocked(readdir).mockClear();
    expect(await navigationFolderExists(root, child)).toBe(true);
    expect(await navigationFolderExists(root, path.join(child, 'Missing'))).toBe(false);
    expect(readdir).not.toHaveBeenCalled();
  });

  it('preserves each valid marker identity and counts matching legacy evidence once', async () => {
    const root = await createTempRoot(tempDirectories);
    const folder = path.join(root, 'Archive', 'Alpha');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, '.exnf'), `${VALID_UUID}\n`);
    expect(await inspectNavigationFolder(root, folder)).toEqual({ exists: true, uuids: [VALID_UUID] });
    await writeFile(markerPath(folder), 'opaque');
    await writeFile(markerPath(folder, OTHER_UUID), '');
    expect(await inspectNavigationFolder(root, folder)).toEqual({ exists: true, uuids: [VALID_UUID, OTHER_UUID] });
    expect(await readFile(markerPath(folder), 'utf8')).toBe('opaque');
    await writeFile(path.join(folder, '.exnf'), THIRD_UUID);
    await expect(inspectNavigationFolder(root, folder)).rejects.toThrow('Legacy marker');
  });

  it.each(['invalid.exnf', '.exnf'])('rejects malformed %s alongside a matching marker', async (name) => {
    const root = await createTempRoot(tempDirectories);
    const folder = path.join(root, 'Alpha');
    await mkdir(folder);
    await writeFile(markerPath(folder), '');
    await writeFile(path.join(folder, name), 'invalid');
    await expect(inspectNavigationFolder(root, folder)).rejects.toThrow(name);
  });

  it('rejects non-file markers, including junctions, instead of treating the folder as unmarked', async () => {
    const root = await createTempRoot(tempDirectories);
    const folder = path.join(root, 'Alpha');
    const other = path.join(root, 'Other');
    await mkdir(markerPath(folder), { recursive: true });
    await mkdir(other);
    await symlink(folder, markerPath(other), 'junction');
    await expect(inspectNavigationFolder(root, folder)).rejects.toThrow('regular file');
    await expect(inspectNavigationFolder(root, other)).rejects.toThrow('regular file');
    await writeFile(markerPath(other, OTHER_UUID), '');
    await expect(inspectExpectedExternalFolder({
      externalRootPath: root,
      notePath: 'Other.md',
      rejectNonFileMarkers: true,
      uuid: OTHER_UUID
    })).resolves.toMatchObject({ kind: 'malformed-marker', markerPath: markerPath(other) });
  });

  it('rejects the root, unrelated and relative paths, traversal, files and links even before a missing child', async () => {
    const root = await createTempRoot(tempDirectories);
    const outside = await createTempRoot(tempDirectories);
    const linked = path.join(root, 'Link');
    const file = path.join(root, 'Payload');
    await symlink(outside, linked, 'junction');
    await writeFile(file, '');
    await expect(inspectExpectedExternalFolder({
      externalRootPath: root,
      notePath: 'Link/Missing.md',
      rejectNonFileMarkers: true,
      uuid: VALID_UUID
    })).rejects.toThrow('symbolic link');
    for (const target of [root, outside, 'relative', `${linked}/../Other`, file, linked, path.join(linked, 'Missing')]) {
      await expect(inspectNavigationFolder(root, target)).rejects.toThrow();
      await expect(navigationFolderExists(root, target)).rejects.toThrow();
    }
  });

  it('surfaces an unavailable root or failed listing without classifying the folder as missing', async () => {
    const root = await createTempRoot(tempDirectories);
    const folder = path.join(root, 'Alpha');
    await expect(inspectNavigationFolder(folder, path.join(folder, 'Research'))).rejects.toThrow();
    await mkdir(folder);
    vi.mocked(readdir).mockRejectedValueOnce(new Error('unreadable'));
    await expect(inspectNavigationFolder(root, folder)).rejects.toThrow('unreadable');
  });
});

describe('bound external folder mutations', () => {
  const tempDirectories: string[] = [];

  afterEach(async () => {
    const directoriesToRemove = tempDirectories.splice(0);
    await Promise.all(directoriesToRemove.map(async (directoryPath) => {
      await rm(directoryPath, { force: true, recursive: true });
    }));
  });

  it('creates a derived folder and writes a marker', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);

    const result = await ensureExpectedBoundExternalFolder({
      createIfMissing: true,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      created: true,
      folderPath: path.join(externalRootPath, 'Projects', 'Alpha'),
      kind: 'bound'
    });
    expect(await readFile(markerPath(result.folderPath), 'utf8')).toBe('');
  });

  it('requires a configured absolute external root', async () => {
    await expect(ensureExpectedBoundExternalFolder({
      createIfMissing: true,
      externalRootPath: ' ',
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('External root is not configured');

    await expect(ensureExpectedBoundExternalFolder({
      createIfMissing: true,
      externalRootPath: 'relative/path',
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('External root must be an absolute path');
  });

  it('rejects occupied target paths', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    await mkdir(path.join(externalRootPath, 'Projects', 'Alpha'), { recursive: true });

    await expect(ensureExpectedBoundExternalFolder({
      createIfMissing: true,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('already occupied');
  });

  it('fails closed when a derived path cannot be safely inspected', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    await writeFile(path.join(externalRootPath, 'Projects'), '', 'utf8');

    await expect(ensureExpectedBoundExternalFolder({
      createIfMissing: true,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow();
  });

  it('rejects expected paths occupied by files', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    await mkdir(path.join(externalRootPath, 'Projects'), { recursive: true });
    await writeFile(path.join(externalRootPath, 'Projects', 'Alpha'), 'not a directory', 'utf8');

    await expect(inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('already occupied');
  });

  it('rejects occupied expected folders with conflicting marker files', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath, OTHER_UUID), `${OTHER_UUID}\n`, 'utf8');

    await expect(ensureExpectedBoundExternalFolder({
      createIfMissing: true,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('already bound');
  });

  it('creates folder-note targets at the parent folder path', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);

    const result = await ensureExpectedBoundExternalFolder({
      createIfMissing: true,
      externalRootPath,
      notePath: '0_unsorted/2025-08-04_wood storage cart/2025-08-04_wood storage cart.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      created: true,
      folderPath: path.join(externalRootPath, '0_unsorted', '2025-08-04_wood storage cart'),
      kind: 'bound'
    });
    expect(await readFile(markerPath(result.folderPath), 'utf8')).toBe('');
  });

  it('reports a missing expected folder without creating it when requested', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);

    const result = await ensureExpectedBoundExternalFolder({
      createIfMissing: false,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: path.join(externalRootPath, 'Projects', 'Alpha'),
      kind: 'missing'
    });
  });

  it('returns the expected folder when its marker matches', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath), '', 'utf8');

    const result = await ensureExpectedBoundExternalFolder({
      createIfMissing: false,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      created: false,
      folderPath: targetFolderPath,
      kind: 'bound'
    });
  });

  it('returns the expected folder when only its legacy marker matches', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME), `${VALID_UUID}\n`, 'utf8');

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      kind: 'bound'
    });
  });

  it('returns the expected folder when matching legacy and UUID-named markers coexist', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME), `${VALID_UUID}\n`, 'utf8');
    await writeFile(markerPath(targetFolderPath), `${VALID_UUID}\n`, 'utf8');

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      kind: 'bound'
    });
  });

  it('blocks expected folders with conflicting legacy and UUID-named markers', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME), `${VALID_UUID}\n`, 'utf8');
    await writeFile(markerPath(targetFolderPath, OTHER_UUID), `${OTHER_UUID}\n`, 'utf8');

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      kind: 'marker-conflict',
      markerPath: path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME),
      message: `Legacy marker ${
        path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME)
      } contains UUID ${VALID_UUID}, but UUID-named marker(s) in the same folder contain ${OTHER_UUID}.`
    });
  });

  it('blocks expected folders when the legacy marker conflicts with a matching UUID-named marker', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME), `${OTHER_UUID}\n`, 'utf8');
    await writeFile(markerPath(targetFolderPath), `${VALID_UUID}\n`, 'utf8');

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      kind: 'marker-conflict',
      markerPath: path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME),
      message: `Legacy marker ${
        path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME)
      } contains UUID ${OTHER_UUID}, but UUID-named marker(s) in the same folder contain ${VALID_UUID}.`
    });
  });

  it('reports malformed legacy markers on expected folders', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    const legacyMarkerPath = path.join(targetFolderPath, EXNF_LEGACY_MARKER_FILE_NAME);
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(legacyMarkerPath, 'not-a-uuid\n', 'utf8');

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      kind: 'malformed-marker',
      markerPath: legacyMarkerPath,
      message: 'Marker must contain a canonical lowercase UUID.'
    });
  });

  it('reports expected folders with a matching marker plus stale UUID-named markers', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath), `${VALID_UUID}\n`, 'utf8');
    await writeFile(markerPath(targetFolderPath, OTHER_UUID), `${OTHER_UUID}\n`, 'utf8');

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      additionalMarkerUuids: [OTHER_UUID],
      folderPath: targetFolderPath,
      kind: 'bound-with-additional-markers'
    });
  });

  it('reports expected folders with only nonmatching UUID-named markers as mismatched', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath, OTHER_UUID), `${OTHER_UUID}\n`, 'utf8');
    await writeFile(markerPath(targetFolderPath, THIRD_UUID), `${THIRD_UUID}\n`, 'utf8');

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      kind: 'mismatched-marker',
      markerUuid: `${OTHER_UUID}, ${THIRD_UUID}`
    });
  });

  it('inspects existing unmarked expected folders without mutating them', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });

    const result = await inspectExpectedExternalFolder({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      kind: 'unmarked'
    });
  });

  it('reports missing markers clearly when asserting a completed adoption entry', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });

    await expect(assertExpectedMarkerMatches({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('marker is missing');
  });

  it('writes a marker into an expected folder only after revalidating it is still unmarked', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });

    const result = await writeExpectedMarkerIfUnmarked({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      markerWritten: true
    });
    expect(await readFile(markerPath(targetFolderPath), 'utf8')).toBe('');
  });

  it.each(
    [
      ['unmarked expected folder', writeExpectedMarkerIfUnmarked],
      ['resumed expected folder', writeExpectedMarkerIfMissingOrMatching],
      ['selected folder', writeMarkerToExistingUnmarkedFolder]
    ] as const
  )('rejects occupied marker paths in a %s', async (_description, writeMarker) => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Alpha');
    const occupiedPath = markerPath(folderPath);
    await mkdir(occupiedPath, { recursive: true });
    await writeFile(path.join(occupiedPath, 'payload.txt'), 'preserve me');
    await expect(writeMarker({ externalRootPath, folderPath, notePath: 'Alpha.md', uuid: VALID_UUID }))
      .rejects.toThrow();
    expect((await lstat(occupiedPath)).isDirectory()).toBe(true);
    expect(await readFile(path.join(occupiedPath, 'payload.txt'), 'utf8')).toBe('preserve me');
    await expect(inspectExpectedExternalFolder({ externalRootPath, notePath: 'Alpha.md', uuid: VALID_UUID }))
      .resolves.toMatchObject({ kind: 'unmarked' });
  });

  it('rejects a linked marker path without changing its target', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Alpha');
    const linkTarget = await createTempRoot(tempDirectories);
    await mkdir(folderPath);
    await writeFile(path.join(linkTarget, 'payload.txt'), 'preserve me');
    await symlink(linkTarget, markerPath(folderPath), 'junction');
    await expect(writeExpectedMarkerIfMissingOrMatching({ externalRootPath, notePath: 'Alpha.md', uuid: VALID_UUID }))
      .rejects.toThrow();
    expect((await lstat(markerPath(folderPath))).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(linkTarget, 'payload.txt'), 'utf8')).toBe('preserve me');
  });

  it('preserves an opaque regular marker that appears after inspection', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Alpha');
    const payload = Buffer.from([0, 255, 10, 13]);
    await mkdir(folderPath);
    await writeFile(markerPath(folderPath), payload);
    // The listing predates the marker; the exclusive write sees the real file.
    vi.mocked(readdir).mockResolvedValueOnce([]);
    await expect(writeExpectedMarkerIfMissingOrMatching({ externalRootPath, notePath: 'Alpha.md', uuid: VALID_UUID }))
      .resolves.toMatchObject({ folderPath });
    expect(await readFile(markerPath(folderPath))).toEqual(payload);
  });

  it('does not overwrite a marker that appears before confirm-time adoption', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath, OTHER_UUID), `${OTHER_UUID}\n`, 'utf8');

    await expect(writeExpectedMarkerIfUnmarked({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow(OTHER_UUID);
    expect(await readFile(markerPath(targetFolderPath, OTHER_UUID), 'utf8')).toBe(
      `${OTHER_UUID}\n`
    );
  });

  it('blocks when any marker appears before confirm-time adoption', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath), `${VALID_UUID}\n`, 'utf8');

    await expect(writeExpectedMarkerIfUnmarked({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('already marked');
  });

  it('treats matching markers as successful idempotent adoption writes', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath), '', 'utf8');

    const result = await writeExpectedMarkerIfMissingOrMatching({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      markerWritten: false
    });
    expect(await readFile(markerPath(targetFolderPath), 'utf8')).toBe('');
  });

  it('preserves matching earlier-beta marker payloads during idempotent writes', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath), `${VALID_UUID}\n`, 'utf8');

    const result = await writeExpectedMarkerIfMissingOrMatching({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: targetFolderPath,
      markerWritten: false
    });
    expect(await readFile(markerPath(targetFolderPath), 'utf8')).toBe(`${VALID_UUID}\n`);
  });

  it('rejects an additional marker that appears before an idempotent marker write', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath), '', 'utf8');
    await writeFile(markerPath(targetFolderPath, OTHER_UUID), '', 'utf8');

    await expect(writeExpectedMarkerIfMissingOrMatching({
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('additional marker UUID');
  });

  it('writes a marker into a selected unmarked folder without deriving from note path', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const selectedFolderPath = path.join(externalRootPath, 'Archive', 'Alpha');
    await mkdir(selectedFolderPath, { recursive: true });

    const result = await writeMarkerToExistingUnmarkedFolder({
      externalRootPath,
      folderPath: selectedFolderPath,
      uuid: VALID_UUID
    });

    expect(result).toEqual({
      folderPath: selectedFolderPath,
      markerWritten: true
    });
    expect(await readFile(markerPath(selectedFolderPath), 'utf8')).toBe('');
  });

  it('rejects a non-file marker at a candidate before writing', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Archive', 'Alpha');
    await mkdir(markerPath(folderPath, OTHER_UUID), { recursive: true });
    await expect(writeMarkerToExistingUnmarkedFolder({ externalRootPath, folderPath, uuid: VALID_UUID })).rejects.toThrow('already marked');
    await expect(readFile(markerPath(folderPath))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not overwrite a selected folder marker that appears before confirmation', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const selectedFolderPath = path.join(externalRootPath, 'Archive', 'Alpha');
    await mkdir(selectedFolderPath, { recursive: true });
    await writeFile(markerPath(selectedFolderPath, OTHER_UUID), `${OTHER_UUID}\n`, 'utf8');

    await expect(writeMarkerToExistingUnmarkedFolder({
      externalRootPath,
      folderPath: selectedFolderPath,
      uuid: VALID_UUID
    })).rejects.toThrow('already marked');
  });

  it('reports selected folders outside the root without calling them derived paths', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const selectedFolderPath = await createTempRoot(tempDirectories);

    await expect(writeMarkerToExistingUnmarkedFolder({
      externalRootPath,
      folderPath: selectedFolderPath,
      uuid: VALID_UUID
    })).rejects.toThrow('Selected external folder path escapes the configured root');
  });

  it('rejects existing expected folders below symlinked parent directories', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const symlinkTargetPath = await createTempRoot(tempDirectories);
    const linkedParentPath = path.join(externalRootPath, 'Projects');
    const targetFolderPath = path.join(symlinkTargetPath, 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath), `${VALID_UUID}\n`, 'utf8');
    await symlink(symlinkTargetPath, linkedParentPath, 'junction');

    await expect(ensureExpectedBoundExternalFolder({
      createIfMissing: false,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('symbolic link');
  });

  it('rejects an expected folder bound to another uuid', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const targetFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(targetFolderPath, { recursive: true });
    await writeFile(markerPath(targetFolderPath, OTHER_UUID), `${OTHER_UUID}\n`, 'utf8');

    await expect(ensureExpectedBoundExternalFolder({
      createIfMissing: false,
      externalRootPath,
      notePath: 'Projects/Alpha.md',
      uuid: VALID_UUID
    })).rejects.toThrow('already bound');
  });
});

async function createTempRoot(tempDirectories: string[]): Promise<string> {
  const directoryPath = await mkdtemp(path.join(os.tmpdir(), 'external-note-folders-'));
  tempDirectories.push(directoryPath);
  return directoryPath;
}

function markerPath(folderPath: string, uuid = VALID_UUID): string {
  return path.join(folderPath, buildExnfMarkerFileName(uuid));
}
