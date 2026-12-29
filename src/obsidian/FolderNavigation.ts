import type { App } from 'obsidian';

// eslint-disable-next-line import-x/no-nodejs-modules -- Display the basename of a desktop folder.
import path from 'node:path';

import type { OpenExternalFolderRecoveryPlan as Recovery } from '../core/openExternalFolderRecovery.ts';
import type { PluginSettings } from '../PluginSettings.ts';
import type { ExternalScanCoordinator } from './ExternalScanCoordinator.ts';
import type { FolderLocations } from './FolderLocations.ts';
import type { NavigationOwner } from './navigationOwner.ts';
import type {
  NavigationRow,
  NavigationUi
} from './NavigationUi.ts';

import { chooseInitialOpenExternalFolderAction } from '../core/openExternalFolderFlow.ts';
import { buildOpenExternalFolderRecoveryPlan } from '../core/openExternalFolderRecovery.ts';
import {
  deriveExternalFolderPath,
  normalizePathForIdentity as identity
} from '../core/pathPolicy.ts';
import {
  inspectExpectedExternalFolder,
  inspectNavigationFolder,
  navigationDirectoryId,
  navigationFolderExists,
  resolveExternalRootPath
} from '../storage/boundExternalFolder.ts';
import { scanExternalRoot } from '../storage/scanExternalRoot.ts';
import {
  findMarkerOwners,
  resolveNavigation
} from './navigationOwner.ts';
import { scanVault } from './scanVault.ts';

export interface RecoveryActions {
  ambiguous: boolean;
  inherited: boolean;
  inspect: (folder: string) => Promise<void>;
  validate: () => Promise<void>;
}

interface Destination {
  aliases?: string[];
  extras: string[];
  folder: string;
  warning?: string;
}

interface NavigationHost {
  active: () => string | undefined;
  locations: FolderLocations;
  open: (folder: string) => Promise<void>;
  recover: (plan: Recovery, context: RecoveryActions) => void;
  repair: (owner: string, folder: string, validate: () => Promise<void>) => Promise<void>;
  scans: ExternalScanCoordinator;
  settings: () => PluginSettings;
  ui: NavigationUi;
}

interface Request {
  owners: NavigationOwner[];
  root: string;
  source: string;
}

interface Selection extends Request {
  owner: NavigationOwner;
}

const SLOW_CHECK_MS = 1200;

export class FolderNavigation {
  private disposed = false;

  public constructor(private readonly app: App, private readonly host: NavigationHost) {}

  public dispose(): void {
    this.disposed = true;
  }

  public async open(source: string): Promise<void> {
    const slow = globalThis.setTimeout(() => {
      this.host.ui.notify(`Checking external folder for ${source}…`);
    }, SLOW_CHECK_MS);
    try {
      const request = await this.request(source);
      const [owner] = request.owners;
      if (!owner) {
        await this.unbound(request);
      } else if (request.owners.length > 1) {
        await this.compare(request);
      } else {
        await this.follow({ ...request, owner }, () => {
          globalThis.clearTimeout(slow);
        });
      }
    } finally {
      globalThis.clearTimeout(slow);
    }
  }

  private async compare(request: Request): Promise<void> {
    const rows: NavigationRow[] = [];
    const destinations = new Map<string, { folder: string; notes: string[]; select: Selection }>();
    for (const owner of request.owners) {
      const select = { ...request, owner };
      const actions = [this.host.ui.noteAction(owner.notePath)];
      const expected = deriveExternalFolderPath(owner.notePath, request.root);
      let detail = 'No verified location on this device.';
      try {
        const matches = await this.matches(select, expected);
        for (const { folder } of matches) {
          const item = destinations.get(identity(folder)) ?? { folder, notes: [], select };
          item.notes.push(owner.notePath);
          destinations.set(identity(folder), item);
        }
        if (matches.length) {
          detail = 'See the verified locations below.';
        } else {
          actions.push({ label: `Find folder for ${owner.notePath}`, run: async (): Promise<void> => this.follow(select) });
        }
      } catch (error: unknown) {
        detail = `Unchecked. ${String(error)}`;
      }
      rows.push({ actions, text: `${owner.notePath} · ${owner.uuid} · ${detail}` });
    }
    for (const { folder, notes, select } of destinations.values()) {
      rows.push({
        actions: [{ label: 'Inspect folder', run: async (): Promise<void> => this.inspect(select, folder) }],
        text: `${notes.join(', ')} → ${folder}`
      });
    }
    await this.validate(request);
    this.host.ui.compare(
      'Competing folder notes',
      'Choose a binding for this visit. Move or rename one note to give each binding a distinct path. Repairs are blocked until ownership is clear.',
      rows
    );
  }

  private async follow(select: Selection, ready?: () => void): Promise<void> {
    const { owner, root } = select;
    if (!ready) {
      await this.validate(select);
    }
    const expected = await inspectExpectedExternalFolder({ externalRootPath: root, ...owner, rejectNonFileMarkers: true });
    this.live();
    if (expected.kind === 'mismatched-marker') {
      this.remember(root, expected.folderPath, expected.markerUuid.split(', '));
    }
    const action = chooseInitialOpenExternalFolderAction({ expectedState: expected, identity: { kind: 'valid', uuid: owner.uuid } });
    if (expected.kind === 'marker-conflict' || expected.kind === 'malformed-marker') {
      throw new Error(`${expected.markerPath} · ${expected.message}`);
    }
    const matches = await this.matches(select, expected.folderPath, action.kind === 'open-expected' ? action.additionalMarkerUuids : null);
    ready?.();
    if (matches.length || action.kind !== 'run-recovery') {
      await this.present(select, matches);
      return;
    }
    const search = async (): Promise<void> => this.search(select, action.expectedState);
    if (this.host.scans.reportBusy()) {
      return;
    }
    if (this.host.settings().automaticFolderSearch) {
      await search();
      return;
    }
    const repair = expected.kind === 'unmarked' && select.owners.length === 1
      ? async (): Promise<void> => {
        await this.validate(select);
        await this.host.repair(owner.notePath, expected.folderPath, async () => this.validate(select));
      }
      : undefined;
    this.host.ui.ask({ ...owner, expectedState: action.expectedState, externalRootPath: root }, search, repair);
  }

  private async inspect(select: Selection, folder: string): Promise<void> {
    await this.validate(select);
    const { uuids } = await inspectNavigationFolder(select.root, folder);
    if (!uuids.includes(select.owner.uuid)) {
      throw new Error('Marker changed. Run Open again.');
    }
    await this.launch(select, { extras: uuids.filter((id) => id !== select.owner.uuid), folder });
  }

  private async launch(select: Selection, match: Destination): Promise<void> {
    const { owner, root, source } = select;
    this.live();
    await this.host.open(match.folder);
    const warning = (match.extras.length ? ` Additional marker UUIDs: ${match.extras.join(', ')}. Run Report external folder drift.` : '')
      + (match.warning ?? '');
    if (owner.notePath === source) {
      this.host.ui.notify(`Opened external folder for ${source}.${warning}`);
      return;
    }
    // The exact child check is informational. Never hold up the file manager for it.
    const child = deriveExternalFolderPath(source, root);
    const competing = identity(child) !== identity(match.folder) && await navigationFolderExists(root, child).catch(() => false);
    if (competing || warning || this.host.settings().showInheritedNotices !== false) {
      const why = competing ? ` because ${owner.notePath} owns the binding. ${child} also exists.` : ` via ${owner.notePath}.`;
      this.host.ui.notify(`Opened ${match.folder}${why}${warning}`);
    }
  }

  private live(): void {
    if (this.disposed) {
      throw new Error('Plugin unloaded.');
    }
  }

  private async matches(select: Selection, expected: string, knownExpected?: null | string[]): Promise<Destination[]> {
    const { owner: { uuid }, root } = select;
    const folders = new Set([expected, ...this.host.locations.known(root, uuid)]);
    const matches: Destination[] = [];
    for (const folder of folders.values()) {
      let extras = knownExpected;
      if (folder !== expected || extras === undefined) {
        const { uuids } = await inspectNavigationFolder(root, folder);
        this.remember(root, folder, uuids);
        extras = uuids.includes(uuid) ? uuids.filter((id) => id !== uuid) : null;
      }
      this.live();
      this.host.locations.checked(root, uuid, folder, extras !== null);
      if (extras) {
        this.remember(root, folder, extras);
        matches.push({ extras, folder });
      }
    }
    if (matches.length <= 1) {
      return matches;
    }
    const distinct = new Map<string, Destination>();
    for (const match of matches) {
      const id = await navigationDirectoryId(match.folder);
      const existing = distinct.get(id);
      if (existing) {
        (existing.aliases ??= []).push(match.folder);
      } else {
        distinct.set(id, match);
      }
    }
    return [...distinct.values()];
  }

  private async present(select: Selection, matches: Destination[]): Promise<void> {
    const [match] = matches;
    if (!match) {
      throw new Error('Folder unavailable on this device. Run Open again.');
    }
    await this.validate(select);
    const verified = new Set(matches.flatMap((item) => [item.folder, ...item.aliases ?? []]));
    if (this.host.locations.known(select.root, select.owner.uuid).some((folder) => !verified.has(folder))) {
      throw new Error('The known folder locations changed. Run Open again.');
    }
    const switched = this.host.active() !== select.source;
    if (matches.length > 1) {
      const show = (): void => {
        this.host.ui.compare(
          'Duplicate folder identifier',
          `Several folders contain the identifier for ${select.owner.notePath}. Inspect any copy. No choice will be saved.`,
          matches.map(({ folder }) => ({ actions: [{ label: 'Inspect', run: async (): Promise<void> => this.inspect(select, folder) }], text: folder }))
        );
      };
      if (switched) {
        this.host.ui.offer(`Several folders found for ${select.source}`, {
          label: 'Review',
          run: async (): Promise<void> => {
            await this.validate(select);
            show();
          }
        });
      } else {
        show();
      }
    } else if (switched) {
      const warning = match.extras.length ? ` Additional marker UUIDs: ${match.extras.join(', ')}` : '';
      this.host.ui.offer(`Found ${match.folder}${warning}${match.warning ?? ''}`, {
        label: `Open ${path.basename(match.folder)}`,
        run: async (): Promise<void> => {
          await this.validate(select);
          const current = await this.matches(select, deriveExternalFolderPath(select.owner.notePath, select.root));
          if (current.length !== 1 || current[0]?.folder !== match.folder) {
            throw new Error('The matching locations changed. Run Open again.');
          }
          await this.inspect(select, match.folder);
        }
      });
    } else {
      await this.launch(select, match);
    }
  }

  private remember(root: string, folder: string, uuids: string[]): void {
    this.live();
    for (const uuid of uuids) {
      this.host.locations.checked(root, uuid, folder, true);
    }
  }

  private async request(source: string): Promise<Request> {
    const settings = this.host.settings();
    const owners = await resolveNavigation(this.app, source, settings.templateExcludePatterns);
    const root = await resolveExternalRootPath(settings.externalRootPath);
    this.live();
    return { owners, root, source };
  }

  private async search(select: Selection, expectedState: Recovery['expectedState']): Promise<void> {
    await this.validate(select);
    const { owner, root, source } = select;
    const settings = this.host.settings();
    const scans = this.host.scans;
    const scan = await scans.run(`Searching for ${owner.notePath}`, async (control) => {
      const dismiss = this.host.ui.progress(() => scans.active);
      try {
        return await scanExternalRoot(root, { ...control, ignorePatterns: settings.externalRootIgnorePatterns });
      } finally {
        dismiss();
      }
    }, { cancellable: true });
    await this.validate(select);
    if (identity(scan.rootPath) !== identity(root)) {
      throw new Error('Search root changed. Run Open again.');
    }
    this.host.locations.observed(scan);
    const plan = buildOpenExternalFolderRecoveryPlan({
      ...owner,
      expectedState,
      externalScan: scan,
      vaultScan: scanVault(this.app, settings.templateExcludePatterns)
    });
    if (!plan.errors.length && plan.activeMatches.length) {
      const matches = await this.matches(select, expectedState.folderPath);
      if (plan.warnings.length) {
        for (const match of matches) {
          match.warning = ` Search warnings: ${String(plan.warnings.length)}. ${plan.warnings[0] ?? ''}`;
        }
      }
      await this.present(select, matches);
      return;
    }
    const review = (): void => {
      this.host.recover(plan, {
        ambiguous: select.owners.length > 1,
        inherited: source !== owner.notePath,
        inspect: async (folder) => this.inspect(select, folder),
        validate: async () => {
          await this.validate(select);
          const current = await inspectExpectedExternalFolder({ ...owner, externalRootPath: root, rejectNonFileMarkers: true });
          if (JSON.stringify(current) !== JSON.stringify(expectedState) || (await this.matches(select, expectedState.folderPath)).length) {
            throw new Error('The destination or known marker locations changed. Run Open again.');
          }
          await this.validate(select);
        }
      });
    };
    if (this.host.active() === source) {
      review();
    } else {
      this.host.ui.offer(`Search finished for ${source}. ${plan.summaryText}`, {
        label: 'Review',
        run: async (): Promise<void> => {
          await this.validate(select);
          review();
        }
      });
    }
  }

  private async unbound(request: Request): Promise<void> {
    const { root, source } = request;
    const folder = deriveExternalFolderPath(source, root);
    const { exists, uuids } = await inspectNavigationFolder(root, folder);
    if (!exists) {
      throw new Error(`Folder unavailable on this device: ${folder}`);
    }
    if (!uuids.length) {
      await this.validate(request);
      await this.host.open(folder);
      return;
    }
    this.remember(root, folder, uuids);
    const [uuid] = uuids;
    if (!uuid || uuids.length !== 1) {
      throw new Error(`Multiple marker identifiers in ${folder}. Review External folder status.`);
    }
    const owners = await findMarkerOwners(this.app, uuid, this.host.settings().templateExcludePatterns);
    const [owner] = owners;
    if (!owner || owners.length !== 1) {
      throw new Error(`Cannot verify a unique owning note for ${folder}. Review External folder status.`);
    }
    await this.validate(request);
    const openNote = this.host.ui.noteAction(owner);
    const recheck = async (): Promise<void> => {
      const freshOwners = await findMarkerOwners(this.app, uuid, this.host.settings().templateExcludePatterns);
      const current = await inspectNavigationFolder(root, folder);
      if (freshOwners.length !== 1 || freshOwners[0] !== owner || current.uuids.length !== 1 || current.uuids[0] !== uuid) {
        throw new Error('Owner or marker changed. Run Open again.');
      }
      await this.validate(request);
    };
    this.host.ui.compare('Folder already bound', `${folder} is already bound to ${owner}. ${source} has no binding.`, [
      {
        actions: [{
          label: 'Open folder',
          run: async (): Promise<void> => {
            await recheck();
            await this.host.open(folder);
          }
        }, {
          label: openNote.label,
          run: async (): Promise<void> => {
            await recheck();
            await openNote.run();
          }
        }],
        text: folder
      }
    ], false);
  }

  private async validate(request: Request): Promise<void> {
    const fresh = await this.request(request.source);
    if (identity(fresh.root) !== identity(request.root) || JSON.stringify(fresh.owners) !== JSON.stringify(request.owners)) {
      throw new Error('The root, note or binding changed. Run Open again.');
    }
  }
}
