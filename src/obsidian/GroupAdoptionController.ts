import type { App } from 'obsidian';

// eslint-disable-next-line import-x/no-nodejs-modules -- Adapter uses pure path computation only.
import path from 'node:path';
import {
  Modal,
  Notice,
  parseYaml,
  TFile
} from 'obsidian';

import type { AdoptionInspectionPolicy } from '../core/adoptionPolicy.ts';
import type {
  AuditIssue,
  AuditSnapshot
} from '../core/auditTypes.ts';
import type {
  AdoptionNoteChoice,
  GroupAdoptionPlan,
  NoteLayout
} from '../core/groupAdoption.ts';
import type { ReconcileMoveRow } from '../core/reconcilePlan.ts';
import type { VerifiedBindingChange } from '../core/verifiedBindingChange.ts';
import type { NoteResult } from '../storage/auditScan.ts';
import type { GroupAdoptionJournal } from '../storage/groupAdoptionJournal.ts';
import type { ExternalScanControl } from './ExternalScanCoordinator.ts';

import {
  isIntentionalExclusion,
  sameAdoptionScope
} from '../core/adoptionPolicy.ts';
import {
  buildExternalRepair,
  buildNoteRepair,
  checkMoveCoverage,
  repairBinding
} from '../core/folderRepair.ts';
import { getExnfFrontmatterValue } from '../core/frontmatter.ts';
import {
  buildAdoptionResumeSnapshot,
  buildGroupAdoptionPlan,
  confirmedNoteLayout,
  matchingNotePath,
  noteMatchReason,
  pathsOverlap
} from '../core/groupAdoption.ts';
import { assertDistinctBindingPaths } from '../core/notePathConflict.ts';
import {
  deriveExternalFolderPath,
  normalizePathForIdentity
} from '../core/pathPolicy.ts';
import {
  assertBindingNoteAllowed,
  buildTemplateExclusionMatcher
} from '../core/templateExclusions.ts';
import { generateUnusedCanonicalUuid } from '../core/uuid.ts';
import { inspectAdoption } from '../storage/adoptionInspection.ts';
import { AdoptionNoteCache } from '../storage/adoptionNoteCache.ts';
import { assertAuditRoots } from '../storage/auditPaths.ts';
import { scanAdoptionAudit } from '../storage/auditScan.ts';
import {
  assertDirectoryUnchanged,
  navigationDirectoryId,
  resolveExternalRootPath,
  writeMarkerToExistingUnmarkedFolder
} from '../storage/boundExternalFolder.ts';
import {
  assertSafeNotePath,
  createGroupJournal,
  inspectGroupMarker,
  pendingGroupJournals,
  readGroupJournal,
  runGroupJournal,
  saveGroupJournal
} from '../storage/groupAdoptionJournal.ts';
import { buildJournalRootPath } from '../storage/journalPath.ts';
import { assertNoPendingGroupAdoption } from '../storage/pendingReservations.ts';
import { executeReconcilePlan } from '../storage/reconcileExecutor.ts';
import { InflightPreviews } from '../ui/inflightPreviews.ts';
import { ExternalScanCoordinator } from './ExternalScanCoordinator.ts';
import { GroupAdoptionModal } from './GroupAdoptionModal.ts';
import { addNoteLayoutSelector } from './noteLayout.ts';
import { assertLiveBindingPaths } from './scanVault.ts';

export interface GroupAdoptionHost {
  assertNoKnownConflict?: (root: string, target: string, uuid?: string, selectedFolder?: string) => Promise<void>;
  assertNoPending?: (folder: string) => Promise<void>;
  changed: (folder: string, note: null | string) => void;
  checkMove?: (row: ReconcileMoveRow, markers: readonly string[]) => Promise<void>;
  completed?: (change: VerifiedBindingChange) => Promise<void> | void;
  knownFolders?: (root: string, uuid: string) => string[];
  mutate: (operation: () => Promise<void>) => Promise<void>;
  observed?: (snapshot: AuditSnapshot) => Promise<void> | void;
  observedMarker?: (root: string, uuid: string, folder: string) => void;
  refresh?: () => Promise<void> | void;
  scans?: ExternalScanCoordinator;
  sequence: () => number;
  settings: () => { externalRootIgnorePatterns: string[]; externalRootPath: string; noteLayout?: NoteLayout; templateExcludePatterns?: string[] };
}

const FRONTMATTER_PATTERN = /^\uFEFF?---\r?\n(?<yaml>(?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/u;

class AdoptionScopeChangedError extends Error {
  public constructor(public readonly policy: AdoptionInspectionPolicy) {
    super('Excluded locations changed. Review the updated checks before resuming this operation.');
  }
}
class PendingAdoptionError extends Error {
  public constructor(public readonly journal: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}
class UnacknowledgedDescendantsError extends Error {
  public constructor(public readonly descendants: string[]) {
    super(`Additional descendant notes require acknowledgment before resuming:\n${descendants.join('\n')}`);
  }
}

export class GroupAdoptionController {
  private cacheScope = '';
  private completion: undefined | VerifiedBindingChange;
  private readonly dialogs = new Set<Modal>();
  private disposed = false;
  private localScans?: ExternalScanCoordinator;
  private readonly noteCache = new AdoptionNoteCache<NoteResult>();
  private readonly notices = new Set<Notice>();
  private readonly previews = new InflightPreviews<{ content: null | string; plan: GroupAdoptionPlan }>();
  private get scans(): ExternalScanCoordinator {
    return this.host.scans ?? (this.localScans ??= new ExternalScanCoordinator());
  }

  public constructor(private readonly app: App, private readonly pluginId: string, private readonly host: GroupAdoptionHost) {}
  public choices(): AdoptionNoteChoice[] {
    const templates = buildTemplateExclusionMatcher(this.host.settings().templateExcludePatterns);
    return this.app.vault.getMarkdownFiles().filter((file) => !templates.ignoresRelativeFilePath(file.path)).map((file) => ({
      aliases: this.app.metadataCache.getFileCache(file)?.frontmatter?.['aliases'] as unknown,
      path: file.path
    }));
  }

  public dismiss(dialog: Modal): void {
    this.dialogs.delete(dialog);
    this.noteCache.clear();
  }

  public dispose(): void {
    this.disposed = true;
    this.previews.clear();
    this.noteCache.clear();
    for (const dialog of this.dialogs) {
      if (dialog instanceof GroupAdoptionModal) {
        dialog.cancel();
      } else {
        dialog.close();
      }
    }
    for (const notice of this.notices) {
      notice.hide();
    }
    this.notices.clear();
    this.dialogs.clear();
  }

  public async execute(plan: GroupAdoptionPlan, content: null | string, previewWarning?: string): Promise<void> {
    await this.mutate(!!plan.inspectionPolicy, async (control) => {
      await this.host.assertNoPending?.(plan.folderPath);
      await this.host.assertNoPending?.(plan.expectedFolder);
      if (this.disposed || plan.mutationSequence !== this.host.sequence()) {
        throw new Error('Plan is stale. Preview again.');
      }
      this.assertTemplateScope(plan);
      await this.assertNoOverlappingAdoption([plan.folderPath, plan.expectedFolder]);
      const { directoryId, ...confirmed } = plan;
      await assertDirectoryUnchanged(plan.folderPath, directoryId);
      const checked = plan.inspectionPolicy
        ? await this.scopedScan(plan.folderPath, plan.expectedFolder, plan.inspectionPolicy.knownMarkerPaths)
        : undefined;
      const snapshot = checked?.snapshot ?? await this.scan(control);
      if (plan.sourcePath && await this.readNote(plan.sourcePath) !== content) {
        throw new Error('Note changed. Preview again.');
      }
      const fresh = plan.repair && plan.sourcePath
        ? buildNoteRepair(
          snapshot,
          plan.folderPath,
          { aliases: frontmatter(content ?? '')['aliases'], path: plan.sourcePath },
          this.host.sequence(),
          this.host.settings().externalRootIgnorePatterns,
          confirmedNoteLayout(plan)
        )
        : buildGroupAdoptionPlan({
          folderPath: plan.folderPath,
          ignorePatterns: this.host.settings().externalRootIgnorePatterns,
          ...(checked ? { inspectionPolicy: checked.inspectionPolicy } : {}),
          layout: confirmedNoteLayout(plan),
          move: plan.sourcePath !== plan.notePath,
          mutationSequence: this.host.sequence(),
          note: plan.sourcePath ? { aliases: frontmatter(content ?? '')['aliases'], path: plan.sourcePath } : null,
          snapshot,
          uuid: plan.uuid
        });
      if (JSON.stringify(fresh) !== JSON.stringify(confirmed)) {
        throw new Error('Folder, settings, or note evidence changed. Preview again.');
      }
      await this.checkNoteMoveGaps(snapshot, plan, previewWarning);
      await this.assertDestination(plan);
      if (this.isDisposed()) {
        throw new Error('Plugin unloaded before adoption.');
      }
      const file = await createGroupJournal(this.journalRoot(), plan, content);
      try {
        await this.executeJournal(file, false, [], undefined, control);
      } catch (error: unknown) {
        throw new PendingAdoptionError(file, error);
      }
    });
    await this.publishCompletion();
  }

  public async executeForDialog(plan: GroupAdoptionPlan, content: null | string, previewWarning?: string): Promise<
    { journal: string; kind: 'pending'; message: string } | { kind: 'complete' } | { kind: 'retry'; message: string }
  > {
    try {
      await this.execute(plan, content, previewWarning);
      return { kind: 'complete' };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof PendingAdoptionError) {
        const journal = await readGroupJournal(error.journal).catch(() => undefined);
        if (journal?.stage === 'complete') {
          return { kind: 'complete' };
        }
        return { journal: error.journal, kind: 'pending', message };
      }
      return { kind: 'retry', message };
    }
  }

  public externalRoot(): string {
    return this.host.settings().externalRootPath;
  }

  public noteLayout(): NoteLayout {
    return this.host.settings().noteLayout ?? 'beside';
  }

  public open(folder: string, knownMarkerPaths: string[] = []): void {
    if (this.disposed) {
      return;
    }
    const dialog = new GroupAdoptionModal(this.app, this, folder, knownMarkerPaths);
    this.dialogs.add(dialog);
    dialog.open();
  }

  public async openNote(notePath: string): Promise<void> {
    if (this.disposed) {
      throw new Error('Plugin has unloaded.');
    }
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) {
      throw new Error('Note no longer exists.');
    }
    await this.app.workspace.getLeaf('tab').openFile(file);
  }

  public async pending(): Promise<string[]> {
    return pendingGroupJournals(this.journalRoot());
  }

  public async preview(
    folder: string,
    source: null | string,
    move: boolean,
    signal: AbortSignal,
    knownMarkerPaths: readonly string[] = [],
    layout: NoteLayout = this.noteLayout()
  ): Promise<{ content: null | string; plan: GroupAdoptionPlan }> {
    const destination = !source || move ? matchingNotePath(this.externalRoot(), folder, layout) : source;
    const key = JSON.stringify([folder, source, move, destination, this.roots(), this.host.settings(), [...knownMarkerPaths].sort(), this.host.sequence()]);
    return this.previews.run(key, signal, async (shared) => this.inspectPreview(folder, source, move, shared, knownMarkerPaths, layout));
  }

  public async repair(folder: string, direction: 'external' | 'note', statusIssues: readonly AuditIssue[] = []): Promise<void> {
    await this.host.assertNoPending?.(folder);
    const sequence = this.host.sequence();
    const directoryId = direction === 'note' ? await navigationDirectoryId(folder) : undefined;
    const snapshot = await this.scan();
    const binding = repairBinding(snapshot, folder);
    // Full move scans read through Git exclusions and do not validate repository metadata.
    const failures = statusIssues.filter((issue) => issue.unchecked && !isIntentionalExclusion(issue));
    const { warning } = await this.checkRepairGaps({ ...snapshot, issues: [...snapshot.issues, ...failures] }, folder, binding.note, binding.uuid);
    const content = await this.readNote(binding.note);
    const externalPlan = direction === 'external'
      ? await this.checkExternalMove(snapshot, folder, sequence)
      : undefined;
    if (this.disposed) {
      return;
    }
    const modal = new Modal(this.app);
    this.dialogs.add(modal);
    modal.onClose = (): void => {
      this.dismiss(modal);
    };
    modal.titleEl.setText(direction === 'note' ? 'Move note to match external folder' : 'Move external folder to match note');
    modal.contentEl.createEl('p', { text: `Vault: ${snapshot.vaultRoot}\nExternal root: ${snapshot.externalRoot}` });
    modal.contentEl.createEl('p', { text: `Note: ${binding.note}\nExternal folder: ${folder}` });
    if (warning) {
      modal.contentEl.createEl('p', { text: warning });
    }
    const layout = direction === 'note' ? addNoteLayoutSelector(modal.contentEl, snapshot.externalRoot, folder, this.noteLayout()) : undefined;
    const destination = modal.contentEl.createEl('p', { text: externalPlan?.markdownReport ?? '' });
    modal.contentEl.createEl('p', {
      text: layout ? 'The external folder and UUID remain unchanged.' : 'The entire external folder subtree moves. The note and UUID remain unchanged.'
    });
    const status = modal.contentEl.createEl('p');
    const confirm = modal.contentEl.createEl('button', { text: 'Confirm move' });
    let notePlan: GroupAdoptionPlan | undefined;
    if (layout) {
      const acknowledgment = modal.contentEl.createDiv();
      let revision = 0;
      const update = async (): Promise<void> => {
        const request = ++revision;
        notePlan = undefined;
        confirm.disabled = true;
        acknowledgment.empty();
        destination.empty();
        status.setText('Checking destination…');
        try {
          const plan = buildNoteRepair(
            snapshot,
            folder,
            { aliases: frontmatter(content)['aliases'], path: binding.note },
            sequence,
            this.host.settings().externalRootIgnorePatterns,
            layout.value === 'inside' ? 'inside' : 'beside'
          );
          if (directoryId !== undefined) {
            plan.directoryId = directoryId;
          }
          await this.assertDestination(plan);
          if (revision !== request) {
            return;
          }
          notePlan = plan;
          destination.setText(
            `Move only ${binding.note} to ${plan.notePath}. Links follow Obsidian settings. A renamed note retains its old name as an alias.`
          );
          status.setText(plan.warnings.join('\n'));
          confirm.disabled = plan.descendants.length > 0;
          if (plan.descendants.length) {
            const label = acknowledgment.createEl('label', { text: `Acknowledge descendant notes: ${plan.descendants.join(', ')}` });
            const checkbox = label.createEl('input', { type: 'checkbox' });
            checkbox.onchange = (): void => {
              confirm.disabled = !checkbox.checked;
            };
          }
        } catch (error: unknown) {
          if (request === revision) {
            status.setText(error instanceof Error ? error.message : String(error));
          }
        }
      };
      layout.onchange = update;
      await update();
      if (this.isDisposed()) {
        return;
      }
    }
    // eslint-disable-next-line func-style -- Capture the controller for a dialog-local retry.
    const retry = (): void => {
      const button = modal.contentEl.createEl('button', { text: 'Retry checks' });
      button.onclick = (): void => {
        button.disabled = true;
        this.repair(folder, direction, statusIssues).then(() => {
          modal.close();
        }).catch((error: unknown) => {
          status.setText(String(error));
          button.disabled = false;
        });
      };
    };
    confirm.onclick = (): void => {
      if (confirm.disabled) {
        return;
      }
      confirm.disabled = true;
      if (layout) {
        layout.disabled = true;
      }
      for (const box of Array.from(modal.contentEl.querySelectorAll('input'))) {
        box.disabled = true;
      }
      const execute = async (): Promise<void> => {
        if (notePlan) {
          const result = await this.executeForDialog(notePlan, content, warning);
          if (result.kind === 'complete') {
            modal.close();
            return;
          }
          status.setText(result.message);
          if (result.kind === 'retry') {
            retry();
          }
          if (result.kind === 'pending') {
            const recovery = modal.contentEl.createEl('button', { text: 'Inspect / resume operation' });
            recovery.onclick = (): void => {
              this.showRecovery(result.journal).catch((error: unknown) => {
                status.setText(String(error));
              });
            };
          }
          return;
        }
        if (!externalPlan) {
          return;
        }
        const outcome = { moved: false };
        await this.mutate(false, async (control) => {
          await this.host.assertNoPending?.(folder);
          if (this.disposed || sequence !== this.host.sequence()) {
            throw new Error('Plan is stale. Open a fresh preview.');
          }
          const current = await this.scan(control);
          const fresh = await this.checkExternalMove(current, folder, sequence);
          await this.checkRepairGaps(current, folder, binding.note, binding.uuid, warning ?? '');
          if (JSON.stringify(fresh.rows) !== JSON.stringify(externalPlan.rows) || await this.readNote(binding.note) !== content) {
            throw new Error('Evidence changed. Open a fresh preview.');
          }
          if (this.isDisposed()) {
            throw new Error('Plugin unloaded before repair.');
          }
          const result = await executeReconcilePlan({
            ...(this.host.checkMove ? { checkMove: this.host.checkMove } : {}),
            configuredRoot: () => this.host.settings().externalRootPath,
            currentOwners: current.vault.bindings.keys(),
            ignorePatterns: this.host.settings().externalRootIgnorePatterns,
            journalRootPath: buildJournalRootPath({ configDir: this.app.vault.configDir, pluginId: this.pluginId, vaultRootPath: this.roots().vault }),
            observedMarkers: (root, markers) => {
              for (const { folderPath, uuid } of markers) {
                this.host.observedMarker?.(root, uuid, folderPath);
              }
            },
            plan: fresh
          });
          outcome.moved = result.succeeded;
          this.host.changed(folder, binding.note);
          status.setText(
            `${result.succeeded ? 'Move complete.' : 'Move stopped. Inspect source and destination before further action.'} Journal: ${result.journalPath}`
          );
        });
        // Refresh only after both the mutation and the broad scan have released their slots.
        if (outcome.moved && !this.disposed) {
          try {
            await this.host.refresh?.();
          } catch {
            new Notice('Move completed. Refresh the status report to verify the destination.');
          }
        }
      };
      execute().catch((error: unknown) => {
        status.setText(error instanceof Error ? error.message : String(error));
      });
    };
    modal.contentEl.createEl('button', { text: 'Close' }).onclick = (): void => {
      modal.close();
    };
    modal.open();
  }

  public async resume(file: string, acknowledgedDescendants: readonly string[] = [], confirmedScope?: AdoptionInspectionPolicy): Promise<void> {
    const journal = await readGroupJournal(file);
    await this.mutate(!!journal.plan.inspectionPolicy, async (control) => this.executeJournal(file, true, acknowledgedDescendants, confirmedScope, control));
    await this.publishCompletion();
  }

  public async showRecovery(journalFile?: string): Promise<void> {
    const files = (await this.pending()).filter((file) => !journalFile || file === journalFile);
    if (!files.length) {
      new Notice('No pending folder adoptions.');
      return;
    }
    const modal = new Modal(this.app);
    modal.onClose = (): void => {
      this.dismiss(modal);
    };
    this.dialogs.add(modal);
    modal.contentEl.createEl('h2', { text: 'Resume folder adoption' });
    for (const file of files) {
      const journal = await readGroupJournal(file);
      const row = modal.contentEl.createDiv();
      row.createEl('p', { text: `${journal.plan.folderPath} → ${journal.plan.notePath}\nStage: ${journal.stage}. ${journal.error}\nJournal: ${file}` });
      const acknowledgment = row.createDiv();
      let descendants: string[] = [];
      let checkbox: HTMLInputElement | undefined;
      let confirmedScope: AdoptionInspectionPolicy | undefined;
      function acknowledgedDescendants(): readonly string[] {
        return checkbox?.checked ? descendants : [];
      }
      function showError(error: unknown): void {
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
        if (cause instanceof UnacknowledgedDescendantsError) {
          descendants = cause.descendants;
          acknowledgment.empty();
          acknowledgment.createEl('p', {
            text: `Additional unassigned notes remain unchanged and cannot have separate nested bindings:\n${descendants.join('\n')}`
          });
          const label = acknowledgment.createEl('label');
          checkbox = label.createEl('input', { attr: { type: 'checkbox' } });
          label.createSpan({ text: 'I acknowledge these additional descendant notes' });
        } else if (cause instanceof AdoptionScopeChangedError) {
          confirmedScope = cause.policy;
          row.createEl('p', {
            text: 'Updated checks exclude these locations. Confirm to continue the same operation; its UUID, files, and completed steps stay unchanged.'
          });
          row.createEl('pre', { text: cause.policy.omissions.map((item) => `${item.location}\n${item.reason}`).join('\n\n') || 'No intentional omissions.' });
          button.textContent = 'Confirm updated checks and resume';
        } else {
          row.createEl('p', { text: error instanceof Error ? error.message : String(error) });
        }
      }
      const button = row.createEl('button', { text: 'Resume' });
      button.onclick = (): void => {
        button.disabled = true;
        this.resume(file, acknowledgedDescendants(), confirmedScope).then(() => {
          modal.close();
        }).catch((error: unknown) => {
          showError(error);
          button.disabled = false;
        });
      };
      if (journal.stage === 'move' && journal.attempted) {
        row.createEl('p', {
          text:
            'If the note has reached its intended destination, inspect and correct its links before verifying completion. This action never retries an uncertain rename.'
        });
        const verified = row.createEl('button', { text: 'I checked links — verify completion' });
        verified.onclick = (): void => {
          verified.disabled = true;
          this.mutate(!!journal.plan.inspectionPolicy, async (control) => {
            const current = await readGroupJournal(file);
            if (!current.plan.sourcePath || await this.app.vault.adapter.exists(current.plan.sourcePath)) {
              throw new Error('Original note path still exists. Resolve the move manually first.');
            }
            const identity = getExnfFrontmatterValue(frontmatter(await this.readNote(current.plan.notePath)));
            if (identity.kind !== 'valid' || identity.uuid !== current.plan.uuid) {
              throw new Error('Destination identity does not match.');
            }
            await this.preflightResume(current, acknowledgedDescendants(), confirmedScope, control);
            current.stage = 'verify';
            current.attempted = false;
            await saveGroupJournal(file, current);
            await this.executeJournal(file, true, [], undefined, control);
          }).then(async () => {
            await this.publishCompletion();
            modal.close();
          }).catch((error: unknown) => {
            showError(error);
            verified.disabled = false;
          });
        };
      }
    }
    modal.open();
  }

  public async suggestions(folder: string, signal: AbortSignal): Promise<{ path: string; reason: string; restriction: string; unresolved: boolean }[]> {
    const candidates = this.choices().map((note) => ({ note, reason: noteMatchReason(note, folder, this.externalRoot()) }))
      .filter((item): item is { note: AdoptionNoteChoice; reason: string } => item.reason !== null);
    const results: { path: string; reason: string; restriction: string; unresolved: boolean }[] = [];
    for (
      const {
        note,
        reason
      } of candidates
    ) {
      signal.throwIfAborted();
      let restriction = '';
      let unresolved = false;
      try {
        const content = await this.readNote(note.path);
        if (/^\uFEFF?---\r?\n/u.test(content) && !FRONTMATTER_PATTERN.test(content)) {
          throw new Error('Invalid frontmatter');
        }
        const identity = getExnfFrontmatterValue(frontmatter(content));
        if (identity.kind === 'invalid') {
          restriction = 'Invalid external folder identifier';
        }
        if (identity.kind === 'valid') {
          restriction = 'Existing identifier — identity checks required';
        }
      } catch {
        restriction = 'Note could not be checked';
        unresolved = true;
      }
      results.push({ path: note.path, reason, restriction, unresolved });
    }
    signal.throwIfAborted();
    return results;
  }

  public trackNotice(notice: Notice): void {
    if (this.disposed) {
      notice.hide();
    } else {
      this.notices.add(notice);
    }
  }

  private async assertDestination(plan: GroupAdoptionPlan, alreadyOccupied = false): Promise<void> {
    this.assertTemplateScope(plan);
    await this.checkKnownMarkers(plan);
    if (plan.notePath.split('/').some((part) => part.startsWith('.'))) {
      throw new Error('Obsidian cannot manage a note in a hidden path. Choose an existing visible note and bind without moving.');
    }
    await assertSafeNotePath(plan.vaultRoot, plan.notePath);
    if (!alreadyOccupied && plan.sourcePath !== plan.notePath && await this.app.vault.adapter.exists(plan.notePath)) {
      throw new Error(`Destination exists: ${plan.notePath}`);
    }
    await assertDirectoryUnchanged(plan.folderPath, plan.directoryId);
  }

  private assertDistinctPaths(plan: GroupAdoptionPlan): void {
    assertDistinctBindingPaths(plan.notePath, plan.sourcePath, this.eligibleNotePaths(), plan.externalRoot);
  }

  private async assertNoOverlappingAdoption(targets: readonly string[], except?: string): Promise<void> {
    await assertNoPendingGroupAdoption(targets, await this.pending(), 'Another pending adoption overlaps this operation', except);
  }

  private async assertPendingRepair(plan: GroupAdoptionJournal['plan']): Promise<void> {
    await this.host.assertNoPending?.(plan.folderPath);
    await this.host.assertNoPending?.(plan.expectedFolder);
  }

  private async assertResumeScope(plan: GroupAdoptionPlan): Promise<void> {
    const roots = this.roots();
    const external = plan.inspectionPolicy ? await resolveExternalRootPath(roots.external) : path.resolve(roots.external);
    if (
      path.resolve(roots.vault) !== plan.vaultRoot
      || external !== plan.externalRoot
      || (!plan.inspectionPolicy && JSON.stringify(this.host.settings().externalRootIgnorePatterns) !== JSON.stringify(plan.ignorePatterns))
    ) {
      throw new Error('Roots or ignore settings changed; restore them before resuming.');
    }
  }

  private assertTemplateScope(plan: GroupAdoptionPlan): void {
    const patterns = buildTemplateExclusionMatcher(this.host.settings().templateExcludePatterns).patterns;
    if (!plan.inspectionPolicy && JSON.stringify(patterns) !== JSON.stringify(plan.templateExcludePatterns ?? [])) {
      throw new Error('Template exclusion settings changed. Preview again, or restore the original settings before resuming.');
    }
    assertBindingNoteAllowed(plan.notePath, patterns);
    if (plan.sourcePath) {
      assertBindingNoteAllowed(plan.sourcePath, patterns);
    }
  }

  private async checkExternalMove(snapshot: AuditSnapshot, folder: string, sequence: number): Promise<ReturnType<typeof buildExternalRepair>> {
    const plan = buildExternalRepair(snapshot, folder, sequence, this.host.settings().externalRootIgnorePatterns);
    const move = plan.rows[0];
    if (move?.kind !== 'move') {
      throw new Error('No verified move is available.');
    }
    const { expectedFolder, externalRoot, folderPath } = await this.checkKnownMarkers({
      expectedFolder: move.targetPath,
      externalRoot: plan.externalRootPath,
      folderPath: move.sourcePath,
      uuid: move.uuid
    });
    return { ...plan, externalRootPath: externalRoot, rows: [{ ...move, sourcePath: folderPath, targetPath: expectedFolder }] };
  }

  // A full scan can see a malformed replacement without knowing which UUID it used to identify.
  private async checkKnownMarkers(
    plan: Pick<GroupAdoptionPlan, 'expectedFolder' | 'externalRoot' | 'folderPath' | 'uuid'>
  ): Promise<{ expectedFolder: string; externalRoot: string; folderPath: string }> {
    const externalRoot = await resolveExternalRootPath(plan.externalRoot);
    const folderPath = path.resolve(externalRoot, path.relative(plan.externalRoot, plan.folderPath));
    const expectedFolder = path.resolve(externalRoot, path.relative(plan.externalRoot, plan.expectedFolder));
    await this.host.assertNoKnownConflict?.(externalRoot, folderPath, plan.uuid);
    if (folderPath !== expectedFolder && pathsOverlap(folderPath, expectedFolder)) {
      // One offset binding can reserve both paths. Its own marker is the only exception.
      await this.host.assertNoKnownConflict?.(externalRoot, expectedFolder, plan.uuid, folderPath);
    } else if (folderPath !== expectedFolder) {
      await this.host.assertNoKnownConflict?.(externalRoot, expectedFolder);
    }
    return { expectedFolder, externalRoot, folderPath };
  }

  private async checkNoteMoveGaps(scan: AuditSnapshot, plan: GroupAdoptionPlan, previousWarning: null | string = ''): Promise<AuditSnapshot> {
    if (!plan.repair || !plan.sourcePath) {
      return scan;
    }
    const coverage = await this.checkRepairGaps(scan, plan.folderPath, plan.sourcePath, plan.uuid, previousWarning);
    return coverage.snapshot;
  }

  private async checkRepairGaps(
    scan: AuditSnapshot,
    folder: string,
    sourceNote: string,
    uuid: string,
    previousWarning: null | string = null
  ): Promise<ReturnType<typeof checkMoveCoverage>> {
    if (!scan.external.accessErrors.length && !scan.issues.some((issue) => issue.unchecked)) {
      return { snapshot: scan };
    }
    const root = await resolveExternalRootPath(scan.externalRoot);
    const known = this.host.knownFolders?.(root, uuid) ?? [];
    const copies = known.map((copy) => path.resolve(scan.externalRoot, path.relative(root, copy)));
    const coverage = checkMoveCoverage(scan, folder, sourceNote, copies);
    if (previousWarning !== null && coverage.warning && coverage.warning !== previousWarning) {
      new Notice(coverage.warning);
    }
    return coverage;
  }

  private confirmResumeScope(plan: GroupAdoptionPlan, checked: AdoptionInspectionPolicy, confirmed?: AdoptionInspectionPolicy): void {
    if (plan.inspectionPolicy && !sameAdoptionScope(plan.inspectionPolicy, checked)) {
      if (!confirmed || !sameAdoptionScope(confirmed, checked)) {
        throw new AdoptionScopeChangedError(checked);
      }
      plan.inspectionPolicy = checked;
      plan.ignorePatterns = [...checked.ignorePatterns];
      if (checked.templatePatterns.length) {
        plan.templateExcludePatterns = [...checked.templatePatterns];
      } else {
        delete plan.templateExcludePatterns;
      }
    }
  }

  private eligibleNotePaths(): string[] {
    const patterns = buildTemplateExclusionMatcher(this.host.settings().templateExcludePatterns);
    return this.app.vault.getMarkdownFiles().map((file) => file.path).filter((file) => !patterns.ignoresRelativeFilePath(file));
  }

  private async executeJournal(
    file: string,
    resume = true,
    acknowledgedDescendants: readonly string[] = [],
    confirmedScope?: AdoptionInspectionPolicy,
    control?: ExternalScanControl
  ): Promise<void> {
    const journal = await readGroupJournal(file);
    const plan = journal.plan;
    let verified: AuditSnapshot | undefined;
    async function save(): Promise<void> {
      await saveGroupJournal(file, journal);
    }
    try {
      if (resume) {
        await this.preflightResume(journal, acknowledgedDescendants, confirmedScope, control);
        await save();
      }
      await this.assertNoOverlappingAdoption([plan.folderPath, plan.expectedFolder], file);
      await runGroupJournal(journal, {
        marker: async () => {
          if (plan.inspectionPolicy) {
            await this.preflightResume(journal, acknowledgedDescendants);
          } else {
            await this.checkKnownMarkers(plan);
          }
          this.assertTemplateScope(plan);
          if (!await inspectSelectedMarker(plan)) {
            this.assertDistinctPaths(plan);
            await writeMarkerToExistingUnmarkedFolder({
              externalRootPath: plan.externalRoot,
              folderPath: plan.folderPath,
              ...(plan.directoryId === undefined ? {} : { selectedDirectoryId: plan.directoryId }),
              uuid: plan.uuid
            });
          }
        },
        move: async (interrupted) => {
          if (!plan.sourcePath || plan.sourcePath === plan.notePath) {
            return;
          }
          if (interrupted) {
            throw new Error('An interrupted rename may have updated links. Inspect both note paths and links; manual recovery is required.');
          }
          // The journal already records intent on disk. If a check fails, persist a retryable refusal with its error.
          journal.attempted = false;
          if (plan.inspectionPolicy) {
            await this.preflightResume(journal, acknowledgedDescendants);
          }
          this.assertTemplateScope(plan);
          if (!plan.sourcePath || plan.sourcePath === plan.notePath) {
            return;
          }
          const source = this.app.vault.getAbstractFileByPath(plan.sourcePath);
          if (!(source instanceof TFile) || await this.app.vault.read(source) !== journal.preparedContent) {
            throw new Error('Source note changed before relocation.');
          }
          await this.assertDestination(plan);
          await this.parents(plan.notePath);
          await assertLiveBindingPaths(this.app, () => this.eligibleNotePaths(), [plan.sourcePath, plan.notePath], plan.externalRoot);
          if (!await inspectSelectedMarker(plan)) {
            throw new Error('Marker disappeared before the move.');
          }
          this.assertDistinctPaths(plan);
          // eslint-disable-next-line require-atomic-updates -- The mutation lock gives this executor sole ownership until rename completes.
          journal.attempted = true;
          await this.app.fileManager.renameFile(source, plan.notePath);
        },
        note: async () => {
          if (plan.inspectionPolicy) {
            await this.preflightResume(journal, acknowledgedDescendants);
          } else {
            await this.checkKnownMarkers(plan);
          }
          this.assertTemplateScope(plan);
          if (!await inspectSelectedMarker(plan)) {
            throw new Error('Marker disappeared before the note write.');
          }
          const location = plan.sourcePath ?? plan.notePath;
          await assertSafeNotePath(plan.vaultRoot, location);
          let note = this.app.vault.getAbstractFileByPath(location);
          if (!plan.sourcePath && !note) {
            await this.parents(location);
            this.assertDistinctPaths(plan);
            note = await this.app.vault.create(location, `---\nexnf: ${plan.uuid}\n---\n`);
          }
          if (!(note instanceof TFile)) {
            throw new Error('Expected note is missing or replaced.');
          }
          const current = await this.app.vault.read(note);
          const prepared = isPreparedNoteContent(current, journal);
          if (current !== journal.sourceContent && !prepared) {
            throw new Error('Note changed since confirmation; manual recovery required.');
          }
          if (!prepared) {
            await this.app.fileManager.processFrontMatter(note, (metadata: Record<string, unknown>) => {
              this.assertDistinctPaths(plan);
              const value = getExnfFrontmatterValue(metadata);
              if (value.kind === 'invalid' || (value.kind === 'valid' && value.uuid !== plan.uuid)) {
                throw new Error('Note identity changed.');
              }
              metadata['exnf'] = plan.uuid;
              if (plan.aliases !== null) {
                metadata['aliases'] = plan.aliases;
              }
            });
          }
          const preparedContent = await this.app.vault.read(note);
          // eslint-disable-next-line require-atomic-updates -- The plugin mutation lock gives this executor sole ownership.
          journal.preparedContent = preparedContent;
        },
        verify: async () => {
          const metadata = frontmatter(await this.readNote(plan.notePath));
          const value = getExnfFrontmatterValue(metadata);
          if (value.kind !== 'valid' || value.uuid !== plan.uuid) {
            throw new Error('Final note identity does not match.');
          }
          if (plan.aliases !== null && JSON.stringify(metadata['aliases']) !== JSON.stringify(plan.aliases)) {
            throw new Error('Final note aliases changed.');
          }
          verified = await this.preflightResume(journal, [], undefined, control);
          if (!await inspectSelectedMarker(plan)) {
            throw new Error('Marker is missing.');
          }
        }
      }, save);
      if (verified) {
        this.completion = {
          affectedFolders: [plan.folderPath],
          evidence: verified,
          externalRoot: plan.externalRoot,
          ignorePatterns: [...plan.ignorePatterns],
          mutationRevision: this.host.sequence(),
          newNotePath: plan.notePath,
          oldNotePath: plan.sourcePath,
          operationId: file,
          templatePatterns: [...(plan.templateExcludePatterns ?? [])],
          uuid: plan.uuid,
          vaultRoot: plan.vaultRoot,
          verifiedAt: verified.finishedAt
        };
      }
      new Notice(`Adopted ${plan.folderPath}. Note: ${plan.notePath}`);
    } catch (error) {
      this.host.changed(plan.folderPath, null);
      throw new Error(`${error instanceof Error ? error.message : String(error)} Journal: ${file}. Use Resume folder adoption.`, { cause: error });
    }
  }

  private async inspectPreview(
    folder: string,
    source: null | string,
    move: boolean,
    signal: AbortSignal,
    knownMarkerPaths: readonly string[],
    layout: NoteLayout
  ): Promise<{ content: null | string; plan: GroupAdoptionPlan }> {
    await this.host.assertNoPending?.(folder);
    if (source) {
      assertBindingNoteAllowed(source, this.host.settings().templateExcludePatterns);
    }
    const content = source ? await this.readNote(source) : null;
    const identity = getExnfFrontmatterValue(frontmatter(content ?? ''));
    const notePath = !source || move ? matchingNotePath(this.externalRoot(), folder, layout) : source;
    const expected = deriveExternalFolderPath(notePath, this.externalRoot());
    await this.host.assertNoPending?.(expected);
    await this.assertNoOverlappingAdoption([folder, expected]);
    const directoryId = await navigationDirectoryId(folder);
    const checked = identity.kind === 'missing' ? await this.scopedScan(folder, expected, knownMarkerPaths, signal) : undefined;
    const snapshot = checked?.snapshot ?? await this.scan(undefined, signal);
    const plan = buildGroupAdoptionPlan({
      folderPath: folder,
      ignorePatterns: this.host.settings().externalRootIgnorePatterns,
      ...(checked ? { inspectionPolicy: checked.inspectionPolicy } : {}),
      layout,
      move,
      mutationSequence: this.host.sequence(),
      note: source ? { aliases: frontmatter(content ?? '')['aliases'], path: source } : null,
      snapshot,
      uuid: generateUnusedCanonicalUuid(new Set([...snapshot.notes.map((note) => note.uuid), ...snapshot.markers.map((marker) => marker.uuid)]))
    });
    plan.directoryId = directoryId;
    await this.assertDestination(plan);
    signal.throwIfAborted();
    return { content, plan };
  }

  private async inspectResumeNote(journal: GroupAdoptionJournal): Promise<{ content: null | string; currentPath: string }> {
    const plan = journal.plan;
    const beforeNoteWrite = journal.stage === 'marker' || journal.stage === 'note';
    const currentPath = plan.sourcePath && (beforeNoteWrite || this.app.vault.getAbstractFileByPath(plan.sourcePath)) ? plan.sourcePath : plan.notePath;
    const content = this.app.vault.getAbstractFileByPath(currentPath) ? await this.readNote(currentPath) : null;
    if (beforeNoteWrite) {
      assertResumableNoteContent(content, journal);
    }
    // A created or already-relocated note legitimately occupies the destination.
    await this.assertDestination(plan, currentPath === plan.notePath && content !== null);
    return { content, currentPath };
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private journalRoot(): string {
    return path.join(
      buildJournalRootPath({ configDir: this.app.vault.configDir, pluginId: this.pluginId, vaultRootPath: this.roots().vault }),
      'group-adoption'
    );
  }

  private async mutate(scoped: boolean, operation: (control?: ExternalScanControl) => Promise<void>): Promise<void> {
    if (scoped) {
      await this.host.mutate(operation);
      return;
    }
    await this.scans.run('Checking folder adoption or repair', async (control) => this.host.mutate(async () => operation(control)));
  }

  private async parents(notePath: string): Promise<void> {
    const parts = notePath.split('/').slice(0, -1);
    let parent = '';
    for (const part of parts) {
      parent = parent ? `${parent}/${part}` : part;
      if (!await this.app.vault.adapter.exists(parent)) {
        await this.app.vault.createFolder(parent);
      }
    }
    await assertSafeNotePath(this.roots().vault, notePath);
  }

  private async preflightResume(
    journal: GroupAdoptionJournal,
    acknowledgedDescendants: readonly string[] = [],
    confirmedScope?: AdoptionInspectionPolicy,
    control?: ExternalScanControl
  ): Promise<AuditSnapshot> {
    await this.assertPendingRepair(journal.plan);
    const plan = journal.plan;
    this.assertTemplateScope(plan);
    await this.assertResumeScope(plan);
    const checked = plan.inspectionPolicy
      ? await this.scopedScan(plan.folderPath, plan.expectedFolder, plan.inspectionPolicy.knownMarkerPaths)
      : undefined;
    const evidence = checked?.snapshot ?? await this.scan(control);
    const scan = await this.checkNoteMoveGaps(evidence, plan, journal.stage === 'verify' ? null : '');
    if (plan.inspectionPolicy || plan.repair) {
      await inspectSelectedMarker(plan);
    }
    if (journal.sourceContent && getExnfFrontmatterValue(frontmatter(journal.sourceContent)).kind === 'valid' && scan.issues.some((issue) => issue.unchecked)) {
      throw new Error('Unchecked evidence prevents proving the existing UUID is unique.');
    }
    const { content, currentPath } = await this.inspectResumeNote(journal);
    const fresh = buildGroupAdoptionPlan({
      folderPath: plan.folderPath,
      ignorePatterns: checked ? this.host.settings().externalRootIgnorePatterns : plan.ignorePatterns,
      ...(checked ? { inspectionPolicy: checked.inspectionPolicy } : {}),
      layout: confirmedNoteLayout(plan),
      move: currentPath !== plan.notePath,
      mutationSequence: this.host.sequence(),
      note: content === null ? null : { aliases: frontmatter(content)['aliases'], path: currentPath },
      snapshot: buildAdoptionResumeSnapshot(scan, { folderPath: plan.folderPath, notePath: currentPath, uuid: plan.uuid }),
      uuid: plan.uuid
    });
    if (fresh.notePath !== plan.notePath || normalizePathForIdentity(fresh.expectedFolder) !== normalizePathForIdentity(plan.expectedFolder)) {
      throw new Error('The confirmed note destination no longer matches the folder. Inspect the interrupted operation.');
    }
    const additions = fresh.descendants.filter((descendant) => !plan.descendants.includes(descendant));
    if (additions.some((descendant) => !acknowledgedDescendants.includes(descendant))) {
      throw new UnacknowledgedDescendantsError(additions);
    }
    if (checked) {
      this.confirmResumeScope(plan, checked.inspectionPolicy, confirmedScope);
    }
    // The executor persists acknowledged scope with its next intent record, before effects.
    plan.descendants.push(...additions);
    plan.descendants.sort();
    return evidence;
  }

  private async publishCompletion(): Promise<void> {
    const change = this.completion;
    this.completion = undefined;
    this.noteCache.clear();
    if (!change) {
      return;
    }
    change.mutationRevision = this.host.sequence();
    try {
      if (this.host.completed) {
        await this.host.completed(change);
      } else {
        this.host.changed(change.affectedFolders[0] ?? '', change.newNotePath);
      }
    } catch {
      new Notice('Adoption completed; status update needs verification.');
    }
  }

  private async readNote(notePath: string): Promise<string> {
    await assertSafeNotePath(this.roots().vault, notePath);
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) {
      throw new Error(`Note is unavailable: ${notePath}`);
    }

    return this.app.vault.read(file);
  }

  private roots(): { external: string; vault: string } {
    const vault = (this.app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
    const external = this.externalRoot();
    assertAuditRoots(vault, external);
    return { external, vault };
  }

  private async scan(control?: ExternalScanControl, signal?: AbortSignal): Promise<Awaited<ReturnType<typeof scanAdoptionAudit>>> {
    const roots = this.roots();
    const inspect = async (reservation: ExternalScanControl): Promise<Awaited<ReturnType<typeof scanAdoptionAudit>>> =>
      scanAdoptionAudit(roots.vault, roots.external, {
        ...reservation,
        templateExcludePatterns: [...(this.host.settings().templateExcludePatterns ?? [])]
      });
    const snapshot = control
      ? await inspect(control)
      : await this.scans.run('Checking folder adoption or repair', inspect, { cancellable: true, ...(signal ? { signal } : {}) });
    control?.signal.throwIfAborted();
    // A rejected preview can still reveal a second copy of a previously known marker.
    await this.host.observed?.(snapshot);
    return snapshot;
  }

  private async scopedScan(
    folder: string,
    expected: string,
    knownMarkerPaths: readonly string[],
    signal?: AbortSignal
  ): Promise<Awaited<ReturnType<typeof inspectAdoption>>> {
    const roots = this.roots();
    const scope = JSON.stringify([roots, folder, this.host.settings()]);
    if (scope !== this.cacheScope) {
      this.noteCache.clear();
      this.cacheScope = scope;
    }
    const checked = await inspectAdoption({
      externalRoot: roots.external,
      ignorePatterns: this.host.settings().externalRootIgnorePatterns,
      knownMarkerPaths,
      noteCache: this.noteCache,
      ...(signal ? { signal } : {}),
      targets: [...new Set([expected, folder])],
      templatePatterns: this.host.settings().templateExcludePatterns ?? [],
      vaultRoot: roots.vault
    });
    signal?.throwIfAborted();
    if (checked.snapshot.external.bindings.size) {
      await this.host.observed?.(checked.snapshot);
    }
    signal?.throwIfAborted();
    return checked;
  }
}

function assertResumableNoteContent(content: null | string, journal: GroupAdoptionJournal): void {
  if (content !== journal.sourceContent && (content === null || !isPreparedNoteContent(content, journal))) {
    throw new Error('Note changed since confirmation; manual recovery required.');
  }
}

function frontmatter(content: string): Record<string, unknown> {
  const match = FRONTMATTER_PATTERN.exec(content);
  if (!match) {
    return {};
  }
  const value: unknown = parseYaml(match.groups?.['yaml'] ?? '');
  if (value === null || value === undefined) {
    return {};
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Frontmatter must be a YAML mapping.');
  }
  return value as Record<string, unknown>;
}

async function inspectSelectedMarker(plan: GroupAdoptionPlan): Promise<boolean> {
  const present = await inspectGroupMarker(plan.externalRoot, plan.folderPath, plan.uuid);
  await assertDirectoryUnchanged(plan.folderPath, plan.directoryId);
  if (!present && plan.repair) {
    throw new Error('Marker missing. Moving a note requires its existing marker.');
  }
  return present;
}

function isPreparedNoteContent(current: string, journal: GroupAdoptionJournal): boolean {
  const metadata = frontmatter(current);
  const identity = getExnfFrontmatterValue(metadata);
  return identity.kind === 'valid' && identity.uuid === journal.plan.uuid
    && (journal.plan.aliases === null || JSON.stringify(metadata['aliases']) === JSON.stringify(journal.plan.aliases))
    && matchesPreparedContent(current, journal);
}

function matchesPreparedContent(current: string, journal: GroupAdoptionJournal): boolean {
  if (journal.preparedContent !== null) {
    return current === journal.preparedContent;
  }
  if (journal.sourceContent === null) {
    return current === `---\nexnf: ${journal.plan.uuid}\n---\n`;
  }
  const before = frontmatter(journal.sourceContent);
  const after = frontmatter(current);
  delete before['exnf'];
  delete after['exnf'];
  if (journal.plan.aliases !== null) {
    delete before['aliases'];
    delete after['aliases'];
  }
  function body(text: string): string {
    return text.replace(FRONTMATTER_PATTERN, '').replace(/^\r?\n/u, '');
  }
  return JSON.stringify(before) === JSON.stringify(after) && body(current) === body(journal.sourceContent);
}
