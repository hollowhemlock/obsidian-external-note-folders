import type { Dirent } from 'node:fs';

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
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
import { scanExternalRoot } from './scanExternalRoot.ts';

const OTHER_UUID = '123e4567-e89b-42d3-a456-426614174001';
const VALID_UUID = '123e4567-e89b-42d3-a456-426614174000';

describe('external root scanning', () => {
  const tempDirectories: string[] = [];

  afterEach(async () => {
    const directoriesToRemove = tempDirectories.splice(0);
    await Promise.all(directoriesToRemove.map(async (directoryPath) => {
      await rm(directoryPath, { force: true, recursive: true });
    }));
  });

  it('reports an unconfigured external root as an access error', async () => {
    const result = await scanExternalRoot(' ');

    expect(result.accessErrors).toEqual([
      {
        location: '(settings)',
        message: 'External root is not configured.'
      }
    ]);
  });

  it('requires an absolute external root path', async () => {
    const result = await scanExternalRoot('relative/path');

    expect(result.accessErrors).toEqual([
      {
        location: 'relative/path',
        message: 'External root must be an absolute path.'
      }
    ]);
  });

  it('reports a missing external root as an access error', async () => {
    const externalRootPath = path.join(await createTempRoot(tempDirectories), 'Missing');

    const result = await scanExternalRoot(externalRootPath);

    expect(result.accessErrors).toEqual([
      {
        location: externalRootPath,
        message: expect.any(String) as string
      }
    ]);
    expect(result.directories).toEqual([]);
    expect(result.bindings).toEqual(new Map());
  });

  it('reports a file external root as an access error', async () => {
    const tempRootPath = await createTempRoot(tempDirectories);
    const externalRootPath = path.join(tempRootPath, 'external-root-file');
    await writeFile(externalRootPath, 'not a directory', 'utf8');

    const result = await scanExternalRoot(externalRootPath);

    expect(result.accessErrors).toEqual([
      {
        code: expect.any(String) as string,
        location: await realpath(externalRootPath),
        message: expect.any(String) as string
      }
    ]);
    expect(result.directories).toEqual([]);
    expect(result.bindings).toEqual(new Map());
  });

  it('reports an empty external root without bindings or warnings', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);

    const result = await scanExternalRoot(externalRootPath);

    expect(result.accessErrors).toEqual([]);
    expect(result.skippedDirectories).toEqual([]);
    expect(result.directories).toEqual([]);
    expect(result.bindings).toEqual(new Map());
  });

  it('discovers valid marker bindings recursively', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await writeMarker(folderPath, VALID_UUID);

    const result = await scanExternalRoot(externalRootPath);

    expect(result.accessErrors).toEqual([]);
    expect(result.skippedDirectories).toEqual([]);
    expect(result.bindings).toEqual(new Map([[VALID_UUID, folderPath]]));
  });

  it('reports progress across folders and counts markers only after reading them', async () => {
    const root = path.resolve('external');
    const progress = vi.fn();
    const result = await scanExternalRoot(root, {
      fileSystem: {
        readDirectoryEntries: async (folder) =>
          folder === root
            ? [mockDirent('Alpha', 'directory'), mockDirent('Beta', 'directory')]
            : [mockDirent(buildExnfMarkerFileName(VALID_UUID), 'file')],
        readMarkerFile: async () => '',
        resolveRealPath: async () => root
      },
      onProgress: progress
    });
    expect(progress).toHaveBeenCalledWith({ directories: 1, markers: 0 });
    expect(progress).toHaveBeenLastCalledWith({ directories: 2, markers: 2 });
    expect(result.duplicatePaths.get(VALID_UUID)).toEqual([path.join(root, 'Alpha'), path.join(root, 'Beta')]);
  });

  it.each(['resolve', 'directory', 'legacy'] as const)('propagates cancellation during a pending %s read without returning partial evidence', async (stage) => {
    const controller = new AbortController();
    const started = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<undefined>();
    async function read(step: string): Promise<void> {
      if (step === stage) {
        started.resolve(undefined);
        await pending.promise;
      }
    }
    const root = path.resolve('external');
    const scan = scanExternalRoot(root, {
      fileSystem: {
        readDirectoryEntries: async () => {
          await read('directory');
          return [mockDirent(EXNF_LEGACY_MARKER_FILE_NAME, 'file')];
        },
        readMarkerFile: async () => {
          await read('legacy');
          return VALID_UUID;
        },
        resolveRealPath: async () => {
          await read('resolve');
          return root;
        }
      },
      signal: controller.signal
    });
    await started.promise;
    controller.abort();
    if (stage === 'directory') {
      pending.reject(new Error('read failed while cancelling'));
    } else {
      pending.resolve(undefined);
    }
    await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('yields to cancellation while processing a single wide directory', async () => {
    const entries = Array.from({ length: 4096 }, (_, index) => mockDirent(String(index), 'file'));
    const controller = new AbortController();
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++now);
    try {
      const root = path.resolve('external');
      const scan = scanExternalRoot(root, {
        fileSystem: {
          readDirectoryEntries: async () => {
            setTimeout(() => {
              controller.abort();
            }, 0);
            return entries;
          },
          readMarkerFile: async () => '',
          resolveRealPath: async () => root
        },
        signal: controller.signal
      });
      await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps root directory read failures as access errors', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);

    const result = await scanExternalRoot(externalRootPath, {
      fileSystem: {
        readDirectoryEntries: async () => {
          throw new Error('root denied');
        },
        readMarkerFile: async (markerPath) => readFile(markerPath, 'utf8'),
        resolveRealPath: realpath
      }
    });

    expect(result.accessErrors).toEqual([
      {
        location: externalRootPath,
        message: 'root denied'
      }
    ]);
    expect(result.skippedDirectories).toEqual([]);
  });

  it('skips unreadable descendant directories without blocking readable siblings', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const readableFolderPath = path.join(externalRootPath, 'Projects', 'Readable');
    const skippedFolderPath = path.join(externalRootPath, 'Projects', 'Skipped');
    await mkdir(skippedFolderPath, { recursive: true });
    await writeMarker(readableFolderPath, VALID_UUID);

    const result = await scanExternalRoot(externalRootPath, {
      fileSystem: {
        readDirectoryEntries: async (directoryPath) => {
          if (directoryPath === skippedFolderPath) {
            throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
          }

          return readdir(directoryPath, {
            encoding: 'utf8',
            withFileTypes: true
          });
        },
        readMarkerFile: async (markerPath) => readFile(markerPath, 'utf8'),
        resolveRealPath: realpath
      }
    });

    expect(result.accessErrors).toEqual([]);
    expect(result.skippedDirectories).toEqual([
      {
        code: 'EPERM',
        location: skippedFolderPath,
        message: 'permission denied'
      }
    ]);
    expect(result.bindings).toEqual(new Map([[VALID_UUID, readableFolderPath]]));
  });

  it('records invalid negation ignore patterns as scan errors', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);

    const result = await scanExternalRoot(externalRootPath, {
      ignorePatterns: ['!Projects/Ignored/']
    });

    expect(result.accessErrors).toEqual([]);
    expect(result.ignoreErrors).toEqual([
      {
        message: 'Negation patterns are not supported.',
        pattern: '!Projects/Ignored/'
      }
    ]);
  });

  it('records filesystem-absolute ignore patterns as scan errors', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);

    const result = await scanExternalRoot(externalRootPath, {
      ignorePatterns: ['C:/Users/alice/foo/', '//server/share/foo/']
    });

    expect(result.accessErrors).toEqual([]);
    expect(result.ignoreErrors).toEqual([
      {
        message: 'Ignore patterns must be relative to the configured external root.',
        pattern: 'C:/Users/alice/foo/'
      },
      {
        message: 'Ignore patterns must be relative to the configured external root.',
        pattern: '//server/share/foo/'
      }
    ]);
  });

  it('reports duplicate marker UUIDs', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const firstFolderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    const secondFolderPath = path.join(externalRootPath, 'Archive', 'Alpha');
    await writeMarker(firstFolderPath, VALID_UUID);
    await writeMarker(secondFolderPath, VALID_UUID);

    const result = await scanExternalRoot(externalRootPath);

    expect(result.duplicatePaths).toEqual(
      new Map([[
        VALID_UUID,
        [secondFolderPath, firstFolderPath].sort()
      ]])
    );
  });

  it('binds empty UUID-named markers by their filename', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await mkdir(folderPath, { recursive: true });
    await writeFile(path.join(folderPath, buildExnfMarkerFileName(VALID_UUID)), '', 'utf8');

    const result = await scanExternalRoot(externalRootPath);

    expect(result.bindings).toEqual(new Map([[VALID_UUID, folderPath]]));
    expect(result.malformedMarkers).toEqual([]);
  });

  it('does not read UUID-named marker contents', async () => {
    const externalRootPath = path.join(os.tmpdir(), 'external-note-folders-filename-only');
    const folderPath = path.join(externalRootPath, 'Alpha');
    const result = await scanExternalRoot(externalRootPath, {
      fileSystem: {
        readDirectoryEntries: async (directoryPath) =>
          directoryPath === externalRootPath
            ? [mockDirent('Alpha', 'directory')]
            : [mockDirent(buildExnfMarkerFileName(VALID_UUID), 'file')],
        readMarkerFile: async () => {
          throw new Error('canonical marker content must not be read');
        },
        resolveRealPath: async () => externalRootPath
      }
    });

    expect(result.bindings).toEqual(new Map([[VALID_UUID, folderPath]]));
    expect(result.malformedMarkers).toEqual([]);
  });

  it('scans directory entries in stable name order', async () => {
    const externalRootPath = path.join(os.tmpdir(), 'external-note-folders-stable-order');
    const alphaFolderPath = path.join(externalRootPath, 'Alpha');
    const zetaFolderPath = path.join(externalRootPath, 'Zeta');
    const markerFileName = buildExnfMarkerFileName(VALID_UUID);

    const result = await scanExternalRoot(externalRootPath, {
      fileSystem: {
        readDirectoryEntries: async (directoryPath) => {
          if (directoryPath === externalRootPath) {
            return [
              mockDirent('Zeta', 'directory'),
              mockDirent('Alpha', 'directory')
            ];
          }

          if (directoryPath === alphaFolderPath || directoryPath === zetaFolderPath) {
            return [mockDirent(markerFileName, 'file')];
          }

          return [];
        },
        readMarkerFile: async () => `${VALID_UUID}\n`,
        resolveRealPath: async () => externalRootPath
      }
    });

    expect(result.bindings).toEqual(new Map([[VALID_UUID, alphaFolderPath]]));
    expect(result.duplicatePaths).toEqual(new Map([[VALID_UUID, [alphaFolderPath, zetaFolderPath]]]));
  });

  it('ignores UUID-named marker contents', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await writeMarker(folderPath, VALID_UUID, OTHER_UUID.toUpperCase());

    const result = await scanExternalRoot(externalRootPath);

    expect(result.bindings).toEqual(new Map([[VALID_UUID, folderPath]]));
    expect(result.malformedMarkers).toEqual([]);
  });

  it('reads valid legacy markers as deprecated binding evidence', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await writeLegacyMarker(folderPath, VALID_UUID);

    const result = await scanExternalRoot(externalRootPath);

    expect(result.bindings).toEqual(new Map([[VALID_UUID, folderPath]]));
    expect(result.legacyMarkers).toEqual([{
      folderPath,
      format: 'legacy',
      markerPath: path.join(folderPath, EXNF_LEGACY_MARKER_FILE_NAME),
      uuid: VALID_UUID
    }]);
  });

  it('distinguishes unreadable legacy markers from malformed legacy contents', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const markerPath = path.join(externalRootPath, '.exnf');
    await writeFile(markerPath, 'not a UUID', 'utf8');
    const readable = await scanExternalRoot(externalRootPath);
    expect(readable.malformedMarkers).toHaveLength(1);
    expect(readable.markerReadErrors).toEqual([]);

    const unreadable = await scanExternalRoot(externalRootPath, {
      fileSystem: {
        readDirectoryEntries: async (directoryPath) => readdir(directoryPath, { encoding: 'utf8', withFileTypes: true }),
        readMarkerFile: async () => {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        },
        resolveRealPath: realpath
      }
    });
    expect(unreadable.markerReadErrors).toEqual([{ code: 'EACCES', location: markerPath, message: 'permission denied' }]);
    expect(unreadable.malformedMarkers).toEqual([{ location: markerPath, message: 'permission denied' }]);
  });

  it('reports legacy and UUID-named marker conflicts in the same folder', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const folderPath = path.join(externalRootPath, 'Projects', 'Alpha');
    await writeLegacyMarker(folderPath, VALID_UUID);
    await writeMarker(folderPath, OTHER_UUID);

    const result = await scanExternalRoot(externalRootPath);

    expect(result.markerConflicts).toEqual([{
      location: folderPath,
      message: `Legacy marker ${
        path.join(folderPath, EXNF_LEGACY_MARKER_FILE_NAME)
      } contains UUID ${VALID_UUID}, but UUID-named marker(s) in the same folder contain ${OTHER_UUID}.`
    }]);
  });

  it('does not traverse symlinked directories', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const linkedRootPath = await createTempRoot(tempDirectories);
    const linkedFolderPath = path.join(linkedRootPath, 'Linked');
    const linkPath = path.join(externalRootPath, 'Link');
    await writeMarker(linkedFolderPath, VALID_UUID);

    try {
      await symlink(linkedRootPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error: unknown) {
      if (isUnsupportedSymlinkError(error)) {
        return;
      }

      throw error;
    }

    const result = await scanExternalRoot(externalRootPath);

    expect(result.bindings).toEqual(new Map());
  });

  it('does not traverse symbolic link entries returned by the scanner filesystem', async () => {
    const externalRootPath = path.join(os.tmpdir(), 'external-note-folders-symlink-scan');

    const result = await scanExternalRoot(externalRootPath, {
      fileSystem: {
        readDirectoryEntries: async (directoryPath) => {
          if (directoryPath === externalRootPath) {
            return [mockDirent('Link', 'symlink')];
          }

          throw new Error('symbolic link should not be traversed');
        },
        readMarkerFile: async () => `${VALID_UUID}\n`,
        resolveRealPath: async () => externalRootPath
      }
    });

    expect(result.accessErrors).toEqual([]);
    expect(result.skippedDirectories).toEqual([]);
    expect(result.directories).toEqual([]);
    expect(result.bindings).toEqual(new Map());
  });

  it('skips ignored descendant directories before reading them', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const readableFolderPath = path.join(externalRootPath, 'Projects', 'Readable');
    const ignoredFolderPath = path.join(externalRootPath, 'Projects', 'Ignored');
    await mkdir(ignoredFolderPath, { recursive: true });
    await writeMarker(readableFolderPath, VALID_UUID);

    const result = await scanExternalRoot(externalRootPath, {
      fileSystem: {
        readDirectoryEntries: async (directoryPath) => {
          if (directoryPath === ignoredFolderPath) {
            throw new Error('ignored directory should not be read');
          }

          return readdir(directoryPath, {
            encoding: 'utf8',
            withFileTypes: true
          });
        },
        readMarkerFile: async (markerPath) => readFile(markerPath, 'utf8'),
        resolveRealPath: realpath
      },
      ignorePatterns: ['Projects/Ignored/']
    });

    expect(result.accessErrors).toEqual([]);
    expect(result.skippedDirectories).toEqual([]);
    expect(result.ignoredDirectories).toEqual([
      {
        folderPath: ignoredFolderPath,
        relativePath: 'Projects/Ignored'
      }
    ]);
    expect(result.bindings).toEqual(new Map([[VALID_UUID, readableFolderPath]]));
  });

  it('does not collect markers from ignored subtrees', async () => {
    const externalRootPath = await createTempRoot(tempDirectories);
    const ignoredFolderPath = path.join(externalRootPath, 'Projects', 'Ignored');
    await writeMarker(ignoredFolderPath, VALID_UUID);

    const result = await scanExternalRoot(externalRootPath, {
      ignorePatterns: ['Projects/Ignored/']
    });

    expect(result.bindings).toEqual(new Map());
    expect(result.ignoredDirectories).toEqual([
      {
        folderPath: ignoredFolderPath,
        relativePath: 'Projects/Ignored'
      }
    ]);
  });
});

async function createTempRoot(tempDirectories: string[]): Promise<string> {
  const directoryPath = await mkdtemp(path.join(os.tmpdir(), 'external-note-folders-'));
  tempDirectories.push(directoryPath);
  return directoryPath;
}

function isUnsupportedSymlinkError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error.code === 'EPERM' || error.code === 'EACCES')
  );
}

function mockDirent(name: string, kind: 'directory' | 'file' | 'symlink'): Dirent {
  return {
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isDirectory: () => kind === 'directory',
    isFIFO: () => false,
    isFile: () => kind === 'file',
    isSocket: () => false,
    isSymbolicLink: () => kind === 'symlink',
    name
  } as Dirent;
}

async function writeLegacyMarker(folderPath: string, uuid: string): Promise<void> {
  await mkdir(folderPath, { recursive: true });
  await writeFile(path.join(folderPath, EXNF_LEGACY_MARKER_FILE_NAME), `${uuid}\n`, 'utf8');
}

async function writeMarker(folderPath: string, uuid: string, content = uuid): Promise<void> {
  await mkdir(folderPath, { recursive: true });
  await writeFile(path.join(folderPath, buildExnfMarkerFileName(uuid)), `${content}\n`, 'utf8');
}
