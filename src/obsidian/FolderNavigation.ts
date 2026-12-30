import type { App } from 'obsidian';

// eslint-disable-next-line import-x/no-nodejs-modules -- Display the basename of a desktop folder.
import path from 'node:path';

import type {
  ExpectedExternalFolderState,
  InitialOpenExternalFolderAction
} from '../core/openExternalFolderFlow.ts';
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
  deriveExternalFolderRelativeSegments
} from '../core/pathPolicy.ts';
import {
  inspectExpectedExternalFolder,
  inspectNavigationFolder,
  inspectRootMarkerUuids,
  navigationDirectoryId,
  navigationFolderExists,
  resolveExternalRootPath,
  sameDirectory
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

type FolderCheck = Destination | UncheckedFolder;

type MarkerCheck = { unchecked: string } | null | string[];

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
  exclusions: string;
  owners: NavigationOwner[];
  root: string;
  source: string;
}

interface Selection extends Request {
  owner: NavigationOwner;
}

interface UncheckedFolder {
  folder: string;
  unchecked: string;
}

const SLOW_CHECK_MS = 1200;

export class FolderNavigation {
  private disposed = false;

  public constructor(private readonly app: App, private readonly host: NavigationHost) {}

  public dispose(): void {
    this.disposed = true;
  }

  /** Status can outlive the root, the notes or the markers it displayed. */
  public async inspectBinding(root: string, folder: string, notes: NavigationOwner[]): Promise<void> {
    const [owner] = notes;
    if (!owner) {
      throw new Error('No binding to inspect.');
    }
    const fresh = await this.request(owner.notePath);
    if (root !== fresh.root || notes.some((note) => !fresh.owners.some((entry) => entry.notePath === note.notePath && entry.uuid === note.uuid))) {
      throw new Error('The root, note or binding changed. Refresh external folder status.');
    }
    const select = { ...fresh, owner };
    const extras = await this.verifyMarker(select, folder, notes);
    await this.launch(select, { extras, folder });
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

  private async checkLocations(select: Selection): Promise<{ action: InitialOpenExternalFolderAction; matches: FolderCheck[] }> {
    const { owner, root } = select;
    const expected: ExpectedExternalFolderState = await this.inspectExpected(root, owner)
      .catch((error: unknown) => {
        let folderPath: string;
        try {
          folderPath = deriveExternalFolderPath(owner.notePath, root);
        } catch {
          // Display only. This device cannot derive a supported target for this synced owner.
          folderPath = path.join(root, ...deriveExternalFolderRelativeSegments(owner.notePath));
        }
        return { folderPath, kind: 'unchecked' as const, message: String(error) };
      });
    this.live();
    // Marker observations were recorded separately from the decision to open.
    const action = chooseInitialOpenExternalFolderAction({ expectedState: expected, identity: { kind: 'valid', uuid: owner.uuid } });
    let check: MarkerCheck = action.kind === 'open-expected' ? action.additionalMarkerUuids : null;
    if ('message' in expected) {
      check = { unchecked: expected.kind === 'unchecked' ? expected.message : `${expected.markerPath} · ${expected.message}` };
    }
    return { action, matches: await this.matches(select, expected.folderPath, check) };
  }

  private async compare(request: Request): Promise<void> {
    const { owners, root } = request;
    const rows: NavigationRow[] = [];
    const candidates = new Map<string, NavigationOwner[]>();
    for (const owner of owners) {
      const folders = this.host.locations.known(root, owner.uuid);
      try {
        folders.unshift(deriveExternalFolderPath(owner.notePath, root));
      } catch (error: unknown) {
        rows.push({ actions: [], text: `${owner.notePath} · Unchecked: ${String(error)}` });
      }
      for (const folder of new Set(folders)) {
        candidates.set(folder, [...candidates.get(folder) ?? [], owner]);
      }
    }
    // A location remembered for one owner can also contain (or now belong to) another.
    const destinations = new Map<string, NavigationRow>();
    const verified = new Set<NavigationOwner>();
    for (const [folder, expected] of candidates) {
      try {
        const uuids = await this.readLocation(root, folder);
        for (const owner of expected) {
          this.host.locations.checked(root, owner.uuid, folder, uuids.includes(owner.uuid));
        }
        const notes = owners.filter((owner) => uuids.includes(owner.uuid));
        const [owner] = notes;
        if (!owner) {
          continue;
        }
        if (folder === root) {
          throw new Error('The external root cannot be opened as a bound folder.');
        }
        const id = await navigationDirectoryId(folder);
        if (!destinations.has(id)) {
          destinations.set(id, {
            actions: [{ label: 'Inspect folder', run: async (): Promise<void> => this.inspect({ ...request, owner }, folder, notes) }],
            text: `${notes.map((note) => note.notePath).join(', ')} → ${folder}`
          });
          for (const note of notes) {
            verified.add(note);
          }
        }
      } catch (error: unknown) {
        rows.push({ actions: [], text: `${expected.map((note) => note.notePath).join(', ')} · Unchecked: ${folder} · ${String(error)}` });
      }
    }
    for (const owner of owners) {
      const select = { ...request, owner };
      const actions = [this.host.ui.noteAction(owner.notePath)];
      const detail = verified.has(owner) ? 'See the verified locations below.' : 'No verified location on this device.';
      if (!verified.has(owner)) {
        actions.push({ closeOnSelect: true, label: `Find folder for ${owner.notePath}`, run: async (): Promise<void> => this.follow(select) });
      }
      rows.push({ actions, text: `${owner.notePath} · ${owner.uuid} · ${detail}` });
    }
    rows.push(...destinations.values());
    await this.validate(request);
    this.review(request, `Competing folder notes for ${request.source}`, () => {
      this.host.ui.compare(
        'Competing folder notes',
        'Choose a binding for this visit. Move or rename one note to give each binding a distinct path. Repairs are blocked until ownership is clear.',
        rows
      );
    });
  }

  private compareLocations(select: Selection, matches: FolderCheck[], binding?: { recheck: () => Promise<void>; row: NavigationRow }): void {
    this.review(select, `Several locations for ${select.source}`, () => {
      const incomplete = matches.some((item) => 'unchecked' in item);
      const explanation = incomplete
        ? `Some locations for ${select.owner.notePath} could not be checked. Only verified copies can be inspected.`
        : `Several folders contain the identifier for ${select.owner.notePath}. Inspect any copy. No choice will be saved.`;
      const rows: NavigationRow[] = binding ? [binding.row] : [];
      for (const item of matches) {
        if ('unchecked' in item) {
          rows.push({ actions: [], text: `Unchecked: ${item.folder} · ${item.unchecked}` });
          continue;
        }
        const run = async (): Promise<void> => {
          await binding?.recheck();
          await this.inspect(select, item.folder);
        };
        rows.push({ actions: [{ label: 'Inspect', run }], text: item.folder });
      }
      const [match] = matches;
      this.host.ui.compare(
        incomplete ? 'Unchecked folder locations' : 'Duplicate folder identifier',
        explanation + (match && !('unchecked' in match) ? match.warning ?? '' : ''),
        rows
      );
    });
  }

  private async follow(select: Selection, ready?: () => void): Promise<void> {
    const { owner, root } = select;
    if (!ready) {
      await this.validate(select);
    }
    const { action, matches } = await this.checkLocations(select);
    ready?.();
    if (matches.some((match) => !('unchecked' in match)) || action.kind !== 'run-recovery') {
      await this.present(select, matches);
      return;
    }
    const expected = action.expectedState;
    const search = async (): Promise<void> => this.search(select, expected);
    if (this.host.scans.reportBusy()) {
      return;
    }
    if (this.host.settings().automaticFolderSearch) {
      await search();
      return;
    }
    const repair = !matches.length && expected.kind === 'unmarked' && select.owners.length === 1
      ? async (): Promise<void> => {
        await this.validate(select);
        await this.host.repair(owner.notePath, expected.folderPath, async () => this.validate(select));
      }
      : undefined;
    this.review(select, `Search for the external folder for ${select.source}?`, () => {
      this.host.ui.ask({ ...owner, expectedState: expected, externalRootPath: root, unchecked: uncheckedMessages(matches) }, search, repair);
    });
  }

  private async inspect(select: Selection, folder: string, notes?: NavigationOwner[]): Promise<void> {
    await this.validate(select);
    await this.launch(select, { extras: await this.verifyMarker(select, folder, notes), folder });
  }

  private async inspectExpected(root: string, owner: NavigationOwner): Promise<ExpectedExternalFolderState> {
    return inspectExpectedExternalFolder({ externalRootPath: root, ...owner, observed: this.observe(root), rejectNonFileMarkers: true });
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
    let competing: string | undefined;
    try {
      const child = deriveExternalFolderPath(source, root);
      if (child !== match.folder && await navigationFolderExists(root, child) && !await sameDirectory(child, match.folder)) {
        competing = child;
      }
    } catch { /* An unavailable child path cannot invalidate the verified launch or suppress marker warnings. */ }
    if (competing || warning || this.host.settings().showInheritedNotices !== false) {
      const why = competing ? ` because ${owner.notePath} owns the binding. ${competing} also exists.` : ` via ${owner.notePath}.`;
      this.host.ui.notify(`Opened ${match.folder}${why}${warning}`);
    }
  }

  private live(): void {
    if (this.disposed) {
      throw new Error('Plugin unloaded.');
    }
  }

  private async markerCheck(select: Selection, folder: string): Promise<MarkerCheck> {
    const { owner: { uuid }, root } = select;
    const uuids = await this.readLocation(root, folder);
    if (!uuids.includes(uuid)) {
      return null;
    }
    if (folder === root) {
      return { unchecked: 'The external root contains this UUID and cannot be opened as a bound folder.' };
    }
    return uuids.filter((id) => id !== uuid);
  }

  private async matches(select: Selection, expected: string, knownExpected?: MarkerCheck): Promise<FolderCheck[]> {
    const { owner: { uuid }, root } = select;
    const folders = new Set([expected, ...this.host.locations.known(root, uuid)]);
    const matches: Destination[] = [];
    const unchecked: FolderCheck[] = [];
    for (const folder of folders.values()) {
      let extras = knownExpected;
      if (folder !== expected || extras === undefined) {
        extras = await this.markerCheck(select, folder).catch((error: unknown) => ({ unchecked: String(error) }));
      }
      this.live();
      if (extras && 'unchecked' in extras) {
        unchecked.push({ folder, unchecked: extras.unchecked });
        continue;
      }
      this.host.locations.checked(root, uuid, folder, extras !== null);
      if (extras) {
        matches.push({ extras, folder });
      }
    }
    if (matches.length <= 1) {
      return [...matches, ...unchecked];
    }
    const distinct = new Map<string, Destination>();
    for (const match of matches) {
      const id = await navigationDirectoryId(match.folder).catch((error: unknown) => {
        unchecked.push({ folder: match.folder, unchecked: String(error) });
      });
      if (!id) {
        continue;
      }
      const existing = distinct.get(id);
      if (existing) {
        (existing.aliases ??= []).push(match.folder);
      } else {
        distinct.set(id, match);
      }
    }
    return [...distinct.values(), ...unchecked];
  }

  private observe(root: string): (folder: string, uuids: string[]) => void {
    return (folder, uuids): void => {
      this.live();
      this.host.locations.observedMarkers(root, uuids.map((uuid) => ({ folderPath: folder, uuid })));
    };
  }

  private async present(select: Selection, matches: FolderCheck[]): Promise<void> {
    const [match] = matches;
    if (!match) {
      throw new Error('Folder unavailable on this device. Run Open again.');
    }
    if (matches.length > 1) {
      await this.validate(select);
      this.verifyKnown(select, matches);
      this.compareLocations(select, matches);
      return;
    }
    if ('unchecked' in match) {
      throw new Error(match.unchecked);
    }
    const verified = await this.verifyDestination(select, match);
    if (this.host.active() === select.source) {
      await this.launch(select, verified);
    } else {
      const warning = verified.extras.length ? ` Additional marker UUIDs: ${verified.extras.join(', ')}` : '';
      this.host.ui.offer(`Found ${match.folder}${warning}${match.warning ?? ''}`, {
        label: `Open ${path.basename(match.folder)}`,
        run: async (): Promise<void> => {
          await this.validate(select);
          const { matches: current } = await this.checkLocations(select);
          if (current.length !== 1 || current[0]?.folder !== match.folder || 'unchecked' in current[0]) {
            throw new Error('The matching locations changed. Run Open again.');
          }
          await this.launch(select, await this.verifyDestination(select, current[0]));
        }
      });
    }
  }

  private async readLocation(root: string, folder: string): Promise<string[]> {
    const observed = this.observe(root);
    const uuids = root === folder ? await inspectRootMarkerUuids(root, observed) : (await inspectNavigationFolder(root, folder, observed)).uuids;
    this.live();
    return uuids;
  }

  private async request(source: string): Promise<Request> {
    const settings = this.host.settings();
    const exclusions = JSON.stringify([settings.externalRootIgnorePatterns, settings.templateExcludePatterns ?? []]);
    const configured = settings.externalRootPath;
    let owners = await resolveNavigation(this.app, source, settings.templateExcludePatterns, configured);
    const root = await resolveExternalRootPath(configured);
    if (root !== configured) {
      owners = await resolveNavigation(this.app, source, settings.templateExcludePatterns, root);
    }
    this.live();
    return { exclusions, owners, root, source };
  }

  private review(request: Request, message: string, show: () => void): void {
    this.live();
    if (this.host.active() === request.source) {
      show();
      return;
    }
    this.host.ui.offer(message, {
      label: 'Review',
      run: async (): Promise<void> => {
        await this.validate(request);
        show();
      }
    });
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
    this.live();
    if (scan.rootPath !== root) {
      throw new Error('Search root changed. Run Open again.');
    }
    // The coordinator discarded cancelled reads. A stale request only invalidates presentation.
    this.host.locations.observed(scan);
    await this.validate(select);
    const { matches } = await this.checkLocations(select);
    const plan = buildOpenExternalFolderRecoveryPlan({
      ...owner,
      expectedState,
      externalScan: scan,
      uncheckedLocations: matches.some((match) => !('unchecked' in match)) ? [] : uncheckedMessages(matches),
      vaultScan: scanVault(this.app, settings.templateExcludePatterns)
    });
    if (!plan.errors.length && matches.length) {
      if (plan.warnings.length) {
        for (const match of matches) {
          if (!('unchecked' in match)) {
            match.warning = ` Search warnings: ${String(plan.warnings.length)}. ${plan.warnings[0] ?? ''}`;
          }
        }
      }
      await this.present(select, matches);
      return;
    }
    if (!plan.errors.length && !plan.activeMatches.length && select.owners.length === 1 && source === owner.notePath) {
      for (const row of plan.candidateRows) {
        if (row.markerStatus !== 'unmarked' || row.markerMessage || row.folderPath === plan.expectedFolderPath) {
          continue;
        }
        try {
          row.directoryId = await navigationDirectoryId(row.folderPath);
        } catch (error: unknown) {
          row.markerMessage = `Could not verify this directory: ${String(error)}`;
        }
      }
      await this.validate(select);
    }
    const review = (): void => {
      this.host.recover(plan, {
        ambiguous: select.owners.length > 1,
        inherited: source !== owner.notePath,
        inspect: async (folder) => this.inspect(select, folder),
        validate: async () => {
          if (plan.errors.length) {
            throw new Error(plan.errors.join(' '));
          }
          await this.validate(select);
          const current = await this.inspectExpected(root, owner);
          if (JSON.stringify(current) !== JSON.stringify(expectedState) || (await this.matches(select, expectedState.folderPath)).length) {
            throw new Error('The destination or known marker locations changed. Run Open again.');
          }
          await this.validate(select);
        }
      });
    };
    this.review(select, `Search finished for ${source}. ${plan.summaryText}`, review);
  }

  private async unbound(request: Request): Promise<void> {
    const { root, source } = request;
    const folder = deriveExternalFolderPath(source, root);
    const observed = this.observe(root);
    const { exists, uuids } = await inspectNavigationFolder(root, folder, observed);
    if (!exists) {
      throw new Error(`Folder unavailable on this device: ${folder}`);
    }
    if (!uuids.length) {
      const recheck = async (): Promise<void> => {
        await this.validate(request);
        const current = await inspectNavigationFolder(root, folder, observed);
        if (!current.exists || current.uuids.length) {
          throw new Error('Folder or marker changed. Run Open again.');
        }
        this.live();
      };
      await recheck();
      if (this.host.active() === source) {
        await this.host.open(folder);
      } else {
        this.host.ui.offer(`Found ${folder}`, {
          label: `Open ${path.basename(folder)}`,
          run: async (): Promise<void> => {
            await recheck();
            await this.host.open(folder);
          }
        });
      }
      return;
    }
    const [uuid] = uuids;
    if (!uuid || uuids.length !== 1) {
      throw new Error(`Multiple marker identifiers in ${folder}. Review External folder status.`);
    }
    const owners = await findMarkerOwners(this.app, uuid, this.host.settings().templateExcludePatterns);
    const [owner] = owners;
    if (!owner || owners.length !== 1) {
      throw new Error(`Cannot verify a unique owning note for ${folder}. Review External folder status.`);
    }
    const select = { ...request, owner: { notePath: owner, uuid } };
    const matches = await this.matches(select, folder, []);
    await this.validate(request);
    this.verifyKnown(select, matches);
    const openNote = this.host.ui.noteAction(owner);
    const recheck = async (): Promise<void> => {
      const freshOwners = await findMarkerOwners(this.app, uuid, this.host.settings().templateExcludePatterns);
      await this.validate(request);
      const current = await inspectNavigationFolder(root, folder, observed);
      if (freshOwners.length !== 1 || freshOwners[0] !== owner || current.uuids.length !== 1 || current.uuids[0] !== uuid) {
        throw new Error('Owner or marker changed. Run Open again.');
      }
      this.live();
    };
    const noteAction = {
      label: openNote.label,
      run: async (): Promise<void> => {
        await recheck();
        await openNote.run();
      }
    };
    const message = `${folder} is already bound to ${owner}. ${source} has no binding.`;
    if (matches.length > 1) {
      this.compareLocations(select, matches, { recheck, row: { actions: [noteAction], text: message } });
      return;
    }
    const rows: NavigationRow[] = [
      {
        actions: [{
          label: 'Open folder',
          run: async (): Promise<void> => {
            await recheck();
            await this.host.open(folder);
          }
        }, noteAction],
        text: folder
      }
    ];
    this.review(request, `Folder already bound for ${source}`, () => {
      this.host.ui.compare('Folder already bound', message, rows, false);
    });
  }

  private async validate(request: Request): Promise<void> {
    const fresh = await this.request(request.source);
    if (fresh.exclusions !== request.exclusions) {
      throw new Error('Folder exclusions changed. Run Open again.');
    }
    if (fresh.root !== request.root || JSON.stringify(fresh.owners) !== JSON.stringify(request.owners)) {
      throw new Error('The root, note or binding changed. Run Open again.');
    }
  }

  private async verifyDestination(select: Selection, match: Destination): Promise<Destination> {
    await this.validate(select);
    // A slow check of another location can outlive the first marker.
    const extras = await this.verifyMarker(select, match.folder);
    this.verifyKnown(select, [match]);
    return { ...match, extras };
  }

  private verifyKnown(select: Selection, matches: FolderCheck[]): void {
    const considered = new Set(matches.flatMap((item) => 'unchecked' in item ? [item.folder] : [item.folder, ...item.aliases ?? []]));
    if (this.host.locations.known(select.root, select.owner.uuid).some((folder) => !considered.has(folder))) {
      throw new Error('The known folder locations changed. Run Open again.');
    }
  }

  private async verifyMarker(select: Selection, folder: string, notes: NavigationOwner[] = []): Promise<string[]> {
    const extras = await this.markerCheck(select, folder);
    this.live();
    if (!Array.isArray(extras) || notes.some((note) => note.uuid !== select.owner.uuid && !extras.includes(note.uuid))) {
      throw new Error('Marker changed. Run Open again.');
    }
    return extras;
  }
}

function uncheckedMessages(matches: FolderCheck[]): string[] {
  return matches.flatMap((match) => 'unchecked' in match ? [`Unchecked: ${match.folder} · ${match.unchecked}`] : []);
}
