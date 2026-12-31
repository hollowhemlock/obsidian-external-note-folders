import {
  Modal,
  Notice,
  Plugin as ObsidianPlugin,
  TFile
} from 'obsidian';

import type { CommandProgressOptions } from './CommandProgressModal.ts';
import type {
  AdoptionAdoptRow,
  AdoptionConflict,
  AdoptionPlan
} from './core/adoptionPlan.ts';
import type { ExnfFrontmatterValue } from './core/frontmatter.ts';
import type {
  OpenExternalFolderRecoveryPlan,
  OpenRecoveryCandidateRow
} from './core/openExternalFolderRecovery.ts';
import type { ReconcileMoveRow } from './core/reconcilePlan.ts';
import type { SetupPlan } from './core/setupPlan.ts';
import type { ReportContext } from './modalReport.ts';
import type { ExternalScanControl } from './obsidian/ExternalScanCoordinator.ts';
import type { RecoveryActions } from './obsidian/FolderNavigation.ts';
import type { MarkerRepairHost } from './obsidian/MarkerRepairController.ts';
import type { PluginSettings } from './PluginSettings.ts';
import type { AdoptionExecutionOperations } from './storage/adoptionExecutor.ts';
import type {
  SetupExecutionOperations,
  SetupJournal
} from './storage/setupExecutor.ts';

import { AdoptionPlanModal } from './AdoptionPlanModal.ts';
import { AdoptionResumeModal } from './AdoptionResumeModal.ts';
import { CommandProgressModal } from './CommandProgressModal.ts';
import {
  buildExactPathAdoptionPlan,
  buildExactPathCandidateIdentities,
  getAdoptionRows,
  haveSameAdoptionRows
} from './core/adoptionPlan.ts';
import { sameAdoptionScope } from './core/adoptionPolicy.ts';
import { buildDriftReport } from './core/driftReport.ts';
import { getExnfFrontmatterValue } from './core/frontmatter.ts';
import {
  buildExistingIdentifiedNoteTargets,
  findIdentifiedNoteConflict,
  overlappingNotePaths
} from './core/identifiedNoteTargets.ts';
import {
  buildMarkerMigrationPlan,
  haveSameMarkerMigrationRows
} from './core/markerMigrationPlan.ts';
import { markerOwnershipErrors } from './core/markerRepair.ts';
import { buildMovedFolderSuggestionReport } from './core/movedFolderSuggestions.ts';
import { findNotePathConflict } from './core/notePathConflict.ts';
import {
  deriveExternalFolderPath,
  normalizePathForIdentity
} from './core/pathPolicy.ts';
import {
  DEFAULT_PROGRESS_MODAL_MIN_VISIBLE_MS,
  waitForMinimumVisibleDuration
} from './core/progressTiming.ts';
import {
  buildReconcilePlan,
  checkReconcileNotePaths
} from './core/reconcilePlan.ts';
import {
  buildSetupPlan,
  collectTopologyErrors,
  haveSameSetupPlan,
  validateSetupMarkerUniqueness,
  validateSetupRestoration
} from './core/setupPlan.ts';
import {
  assertBindingNoteAllowed,
  buildTemplateExclusionMatcher
} from './core/templateExclusions.ts';
import { generateUnusedCanonicalUuid } from './core/uuid.ts';
import { buildVerifyReport } from './core/verify.ts';
import { DriftReportModal } from './DriftReportModal.ts';
import { MarkerMigrationPlanModal } from './MarkerMigrationPlanModal.ts';
import { MovedFolderSuggestionModal } from './MovedFolderSuggestionModal.ts';
import { assignUuidToNote } from './obsidian/assignUuidToNote.ts';
import {
  ExternalScanBusyError,
  ExternalScanCoordinator
} from './obsidian/ExternalScanCoordinator.ts';
import { FolderLocations } from './obsidian/FolderLocations.ts';
import { FolderNavigation } from './obsidian/FolderNavigation.ts';
import { GroupAdoptionController } from './obsidian/GroupAdoptionController.ts';
import {
  LEAF_REPORT_VIEW_TYPE,
  LeafReportTab
} from './obsidian/LeafReportTab.ts';
import { MarkerRepairController } from './obsidian/MarkerRepairController.ts';
import {
  readMarkerRepairNote,
  readMarkerRepairNotes
} from './obsidian/markerRepairVault.ts';
import { NavigationUi } from './obsidian/NavigationUi.ts';
import { openPluginSettings } from './obsidian/openPluginSettings.ts';
import {
  assertLiveBindingPaths,
  readVaultBindings,
  scanVault
} from './obsidian/scanVault.ts';
import { checkSetupAdoption } from './obsidian/setupAdoption.ts';
import {
  assertNoteUuidMatches,
  writeUuidToNoteIfMissing
} from './obsidian/writeUuidToNote.ts';
import { OpenRecoveryModal } from './OpenRecoveryModal.ts';
import {
  DEFAULT_SETTINGS,
  navigationSettings
} from './PluginSettings.ts';
import { PluginSettingsTab } from './PluginSettingsTab.ts';
import { ReconcilePlanModal } from './ReconcilePlanModal.ts';
import { SetupPlanModal } from './SetupPlanModal.ts';
import { SetupResumeModal } from './SetupResumeModal.ts';
import {
  executeAdoptionPlan,
  listIncompleteAdoptionJournals,
  readAdoptionJournal,
  resumeAdoptionJournal
} from './storage/adoptionExecutor.ts';
import {
  assertDirectoryUnchanged,
  assertExpectedMarkerMatches,
  assertSelectedDirectory,
  ensureExpectedBoundExternalFolder,
  inspectExpectedExternalFolder,
  navigationDirectoryId,
  openExternalFolderInFileManager,
  resolveExternalRootPath,
  writeExpectedMarkerIfMissingOrMatching,
  writeMarkerToExistingUnmarkedFolder
} from './storage/boundExternalFolder.ts';
import { inspectGroupMarker } from './storage/groupAdoptionJournal.ts';
import {
  buildAdoptionJournalRootPath,
  buildJournalRootPath,
  buildMarkerMigrationJournalRootPath,
  buildSetupJournalRootPath
} from './storage/journalPath.ts';
import { executeMarkerMigrationPlan } from './storage/markerMigrationExecutor.ts';
import { findKnownMarkerConflicts } from './storage/markerRepairInspection.ts';
import {
  assertNoPendingBulkAdoption,
  assertNoPendingGroupAdoption,
  assertNoPendingSetup
} from './storage/pendingReservations.ts';
import {
  BindingConflictError,
  checkReconcileLocations,
  executeReconcilePlan
} from './storage/reconcileExecutor.ts';
import { scanExternalRoot } from './storage/scanExternalRoot.ts';
import {
  executeSetupPlan,
  listIncompleteSetupJournals,
  readSetupJournal,
  resumeSetupJournal,
  updateSetupAdoptionJournal
} from './storage/setupExecutor.ts';
import {
  assertSetupMarkerWriteReady,
  createSetupTargetExclusively,
  inspectSetupTarget
} from './storage/setupTarget.ts';

interface ExactPathAdoptionAnalysis {
  movedSuggestionCount: null | number;
  plan: AdoptionPlan;
}

interface ScanContext {
  externalScan: Awaited<ReturnType<typeof scanExternalRoot>>;
  vaultScan: ReturnType<typeof scanVault>;
  verifyReport: ReturnType<typeof buildVerifyReport>;
}

interface VaultAdapterWithBasePath {
  getBasePath: () => string;
}

const LOG_PREFIX = '[external-note-folders]';

type BindingWrite = Pick<SetupJournal, 'notePath' | 'stage' | 'targetPath' | 'uuid'>;

export class Plugin extends ObsidianPlugin {
  public settings: PluginSettings = DEFAULT_SETTINGS;

  private groupAdoption: GroupAdoptionController | undefined;
  private isMutationInProgress = false;
  private lastTemplatePatterns = '[]';
  private readonly locations = new FolderLocations(this.app);
  private markerRepair: MarkerRepairController | undefined;
  private mutationActivitySequence = 0;
  private mutationSequence = 0;
  private readonly navigationUi = new NavigationUi(this.app);
  private readonly scans = new ExternalScanCoordinator((active) => {
    this.navigationUi.busy(active);
  });

  private readonly navigation = new FolderNavigation(this.app, {
    active: (): string | undefined => this.getActiveMarkdownFile()?.path,
    locations: this.locations,
    open: async (folder): Promise<void> => this.openExternalFolder(folder),
    recover: (plan, actions): void => {
      this.openRecoveryModal(plan, actions);
    },
    repair: async (owner, folder, validate): Promise<void> => this.markerRepairs().preview(owner, folder, [], undefined, validate),
    scans: this.scans,
    settings: (): PluginSettings => this.settings,
    ui: this.navigationUi
  });

  private settingsTab: PluginSettingsTab | undefined;

  public override async onload(): Promise<void> {
    await this.loadSettings();
    this.register(() => {
      this.navigation.dispose();
      this.navigationUi.dispose();
      this.scans.dispose();
    });
    this.groupAdoption = new GroupAdoptionController(this.app, this.manifest.id, {
      assertNoKnownConflict: async (...args): Promise<void> => this.assertNoKnownConflict(...args),
      assertNoPending: async (folder): Promise<void> => this.assertSetupAdoptionOverlap(folder, undefined, true),
      changed: (folder, note): void => {
        for (const leaf of this.app.workspace.getLeavesOfType(LEAF_REPORT_VIEW_TYPE)) {
          if (leaf.view instanceof LeafReportTab) {
            leaf.view.markAdopted(folder, note);
          }
        }
      },
      checkMove: async (row, markers): Promise<void> => this.checkMove(row, markers),
      completed: async (change): Promise<void> => {
        await this.observeAudit(change.evidence.external);
        await Promise.all(
          this.app.workspace.getLeavesOfType(LEAF_REPORT_VIEW_TYPE).map(async (leaf) => {
            if (leaf.view instanceof LeafReportTab) {
              await leaf.view.applyVerified(change);
            }
          })
        );
      },
      knownFolders: (root, uuid): string[] => this.locations.known(root, uuid),
      mutate: async (operation): Promise<void> => {
        if (this.isMutationInProgress) {
          throw new Error('Another mutation is running. Try again when it finishes.');
        }
        await this.runMutatingCommand('adopt folder group', operation);
      },
      observed: async (snapshot): Promise<void> => this.observeAudit(snapshot.external),
      observedMarker: (root, uuid, folder): void => {
        this.locations.checked(root, uuid, folder, true);
      },
      refresh: async (): Promise<void> => this.refreshStatus(),
      scans: this.scans,
      sequence: (): number => this.mutationSequence,
      settings: (): PluginSettings => this.settings
    });
    this.register(() => this.groupAdoption?.dispose());
    this.register(() => this.markerRepair?.dispose());
    this.addCommand({
      callback: () => {
        this.reviewPendingFolderOperations().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'resume-folder-adoption',
      name: 'Resume folder adoption…'
    });
    this.registerView(LEAF_REPORT_VIEW_TYPE, (leaf) =>
      new LeafReportTab(leaf, {
        adopt: (folder, known): void => this.groupAdoption?.open(folder, known),
        createMissingMarker: async (note, folder, known): Promise<void> => this.markerRepairs().preview(note, folder, known),
        externalRoot: (): string => this.settings.externalRootPath,
        inspectBinding: async (root, folder, notes): Promise<void> => this.navigation.inspectBinding(root, folder, notes),
        mutationState: (): { active: boolean; activity: number; sequence: number } => ({
          active: this.isMutationInProgress,
          activity: this.mutationActivitySequence,
          sequence: this.mutationSequence
        }),
        observed: (snapshot, root): void => {
          this.locations.observed(snapshot.external, root);
        },
        openTemplateSettings: (): void => {
          openPluginSettings(this.app, this.manifest.id);
          this.settingsTab?.focusTemplatePatterns();
        },
        pending: async (): Promise<number> =>
          ((await this.groupAdoption?.pending())?.length ?? 0) + (await listIncompleteSetupJournals(this.getSetupJournalRootPath())).length,
        pendingRepairs: async (): Promise<({ journalPath: string } & SetupJournal)[]> => listIncompleteSetupJournals(this.getSetupJournalRootPath()),
        repair: async (folder, direction, issues): Promise<void> => this.groupAdoption?.repair(folder, direction, issues),
        resume: async (): Promise<void> => this.reviewPendingFolderOperations(),
        scanPatterns: (): string[] => [...this.settings.externalRootIgnorePatterns],
        scans: this.scans,
        templatePatterns: (): string[] => [...(this.settings.templateExcludePatterns ?? [])]
      }));
    this.register(() => {
      for (const leaf of this.app.workspace.getLeavesOfType(LEAF_REPORT_VIEW_TYPE)) {
        if (leaf.view instanceof LeafReportTab) {
          leaf.view.shutdown();
        }
      }
      this.app.workspace.detachLeavesOfType(LEAF_REPORT_VIEW_TYPE);
    });
    this.addCommand({
      callback: () => {
        this.openLeafReport().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'explore-unmarked-external-leaf-folders',
      name: 'External folder status'
    });

    this.settingsTab = new PluginSettingsTab(this.app, this);
    this.addSettingTab(this.settingsTab);

    this.addCommand({
      callback: () => {
        this.runAssignUuidCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'assign-external-folder-uuid',
      name: 'Assign external folder identifier'
    });

    this.addCommand({
      callback: () => {
        this.runSetupExternalFolderCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'setup-external-folder',
      name: 'Set up external folder'
    });

    this.addCommand({
      callback: () => {
        this.runReportExternalFolderDriftCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'report-external-folder-drift',
      name: 'Report external folder drift'
    });

    this.addCommand({
      callback: () => {
        this.runAdoptExactPathExternalFoldersCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'adopt-existing-external-folders',
      name: 'Adopt exact-path external folders'
    });

    this.addCommand({
      callback: () => {
        this.runSuggestMovedExternalFolderMatchesCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'suggest-moved-external-folder-matches',
      name: 'Suggest moved external folder matches'
    });

    this.addCommand({
      callback: () => {
        this.runOpenExternalFolderCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'open-external-folder',
      name: 'Open external folder'
    });

    this.addCommand({
      callback: () => {
        this.runMigrateLegacyMarkersCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'migrate-legacy-marker-files',
      name: 'Migrate legacy marker files'
    });

    this.addCommand({
      callback: () => {
        this.runReconcileCommand().catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      },
      id: 'reconcile-external-folders',
      name: 'Reconcile external folders'
    });
  }

  public async saveSettings(): Promise<void> {
    const templatePatterns = JSON.stringify(this.settings.templateExcludePatterns ?? []);
    if (templatePatterns !== this.lastTemplatePatterns) {
      this.mutationSequence++;
      this.lastTemplatePatterns = templatePatterns;
    }
    await this.saveData(this.settings);
  }

  private async assertAdoptionWriteSafe(row: AdoptionAdoptRow, root: string, uuid: string, requireMarker: boolean): Promise<void> {
    await this.assertNoPendingMarkerRepair(row.folderPath);
    await assertSelectedDirectory(root, row.folderPath, deriveExternalFolderPath(row.notePath, root));
    await this.assertBindingTargetSafe(root, {
      notePath: row.notePath,
      stage: requireMarker ? 'frontmatter-write' : 'marker-write',
      targetPath: row.folderPath,
      uuid
    }, () => this.inspectAdoptionTarget(row, root));
  }

  private async assertBindingTargetSafe(
    root: string,
    binding: BindingWrite,
    inspect: () => ReturnType<typeof inspectSetupTarget>,
    checkAllOwners = false
  ): Promise<void> {
    const { notePath, targetPath, uuid } = binding;
    const paths = this.getMarkdownNotePaths();
    const vaultScan = await readVaultBindings(this.app, checkAllOwners ? paths : overlappingNotePaths(notePath, paths, root));
    const { identity } = await readMarkerRepairNote(this.app, this.getMarkdownFileByPath(notePath).path);
    await this.assertNoKnownConflict(root, targetPath, uuid);
    // Vault and remembered-location reads can outlive the marker they were checking.
    const inspection = await inspect();
    this.assertDistinctNotePath(notePath, root);
    if (
      inspection.externalRootPath !== root || identity.kind === 'invalid' || (identity.kind === 'valid' && identity.uuid !== uuid)
      || !isBindingTargetSafe(inspection, binding, vaultScan)
    ) {
      throw new Error('Expected folder topology, marker identity, or vault UUID ownership changed before writing.');
    }
  }

  private assertDistinctNotePath(notePath: string, root?: string): void {
    assertBindingNoteAllowed(notePath, this.settings.templateExcludePatterns);
    const conflict = findNotePathConflict(notePath, this.getMarkdownNotePaths(), root);
    if (conflict) {
      throw new Error(conflict.message);
    }
  }

  private async assertNoKnownConflict(root: string, target: string, uuid = '', selectedFolder?: string): Promise<void> {
    if (await resolveExternalRootPath(this.settings.externalRootPath) !== root) {
      throw new BindingConflictError('The configured external root changed.');
    }
    let known = this.locations.knownForWrite(root, uuid, target);
    if (selectedFolder && known.includes(selectedFolder) && await inspectGroupMarker(root, selectedFolder, uuid)) {
      known = known.filter((folder) => folder !== selectedFolder);
    }
    const errors = await this.knownMarkerErrors(root, target, uuid, known);
    if (errors.length) {
      throw new BindingConflictError(errors.join(' '));
    }
  }

  private async assertNoPendingMarkerRepair(folder: string): Promise<void> {
    assertNoPendingSetup(folder, await this.markerRepairs().pending(), 'Review pending marker repair');
  }

  private async assertSetupAdoptionOverlap(folder: string, except?: string, skipGroups = false): Promise<void> {
    assertNoPendingSetup(folder, await listIncompleteSetupJournals(this.getSetupJournalRootPath()), 'Review pending setup', except);
    await assertNoPendingGroupAdoption([folder], skipGroups ? [] : await this.groupAdoption?.pending() ?? [], 'Review pending folder adoption');
    await assertNoPendingBulkAdoption(folder, await listIncompleteAdoptionJournals(this.getAdoptionJournalRootPath()));
  }

  private async assertSetupJournalTargetSafe(journal: SetupJournal): Promise<void> {
    this.assertDistinctNotePath(journal.notePath, journal.externalRootPath);
    if (journal.inspectionPolicy) {
      const checked = await this.checkScopedSetup(journal.notePath, journal);
      if (!checked.inspectionPolicy || !sameAdoptionScope(journal.inspectionPolicy, checked.inspectionPolicy)) {
        throw new Error('Excluded locations changed. Review pending operation to confirm updated checks.');
      }
      if (journal.stage === 'frontmatter-write' || journal.stage === 'complete') {
        await assertExpectedMarkerMatches({
          externalRootPath: journal.externalRootPath,
          notePath: journal.notePath,
          rejectNonFileMarkers: true,
          uuid: journal.uuid
        });
      }
      return;
    }
    await this.assertBindingTargetSafe(journal.externalRootPath, journal, () =>
      this.inspectTarget({
        externalRootPath: journal.externalRootPath,
        ignorePatterns: this.settings.externalRootIgnorePatterns,
        notePath: journal.notePath
      }), journal.action === 'confirm-marker-restore');
  }

  private buildAdoptionExecutionOperations(externalRootPath: string): AdoptionExecutionOperations {
    return {
      assertMarkerMatches: async (row, uuid): Promise<void> => {
        await assertExpectedMarkerMatches({
          externalRootPath,
          notePath: row.notePath,
          observed: (folder, ids) => {
            this.locations.observedMarkers(externalRootPath, ids.map((id) => ({ folderPath: folder, uuid: id })));
          },
          rejectNonFileMarkers: true,
          selectedFolder: row.folderPath,
          uuid
        });
        await assertDirectoryUnchanged(row.folderPath, row.directoryId);
        this.locations.checked(externalRootPath, uuid, row.folderPath, true);
      },
      assertNoteUuidMatches: async (row, uuid): Promise<void> => {
        await assertNoteUuidMatches(this.app, this.getMarkdownFileByPath(row.notePath), uuid);
      },
      writeMarker: async (row, uuid): Promise<void> => {
        await this.assertAdoptionWriteSafe(row, externalRootPath, uuid, false);
        await writeExpectedMarkerIfMissingOrMatching({
          externalRootPath,
          notePath: row.notePath,
          rejectNonFileMarkers: true,
          ...(row.directoryId ? { selectedDirectoryId: row.directoryId } : {}),
          selectedFolder: row.folderPath,
          uuid
        });
      },
      writeNoteUuid: async (row, uuid): Promise<void> => {
        await this.assertAdoptionWriteSafe(row, externalRootPath, uuid, true);
        await writeUuidToNoteIfMissing(this.app, this.getMarkdownFileByPath(row.notePath), uuid);
      }
    };
  }

  private async buildExactPathAdoptionAnalysis(control?: ExternalScanControl): Promise<ExactPathAdoptionAnalysis> {
    const { externalScan, vaultScan } = await this.collectScanContext('Checking exact-path adoption', control, 'adoption');
    const notePaths = this.getMarkdownNotePaths();
    const exactCandidateIdentities = buildExactPathCandidateIdentities({
      externalScan,
      notePaths,
      vaultScan
    });
    const input = { externalScan, mutationSequence: this.mutationSequence, notePaths, vaultScan };
    const plan = buildExactPathAdoptionPlan(input);
    const directories = new Map<string, string>();
    const knownConflicts = new Map<string, AdoptionConflict>();
    const root = externalScan.rootPath;
    const known = this.locations.indexedForWrites(root);
    for (const row of getAdoptionRows(plan)) {
      control?.signal.throwIfAborted();
      const { folderPath } = row;
      try {
        const directoryId = await navigationDirectoryId(folderPath);
        const inspection = await this.inspectAdoptionTarget({ ...row, directoryId }, root, control?.signal);
        if (inspection.targetMarkerUuids.length) {
          throw new Error(`The adoption target already contains a marker: ${folderPath}`);
        }
        directories.set(folderPath, directoryId);
      } catch (error: unknown) {
        control?.signal.throwIfAborted();
        knownConflicts.set(folderPath, { message: String(error), reason: 'unsafe-target' });
        continue;
      }
      try {
        const errors = await this.knownMarkerErrors(root, folderPath, '', known('', folderPath), control?.signal);
        if (errors.length) {
          knownConflicts.set(folderPath, { message: errors.join(' '), reason: 'known-marker-conflict' });
        }
      } catch (error: unknown) {
        control?.signal.throwIfAborted();
        knownConflicts.set(folderPath, { message: `Could not verify a known marker location: ${String(error)}`, reason: 'known-marker-conflict' });
      }
    }
    const checkedPlan = knownConflicts.size ? buildExactPathAdoptionPlan({ ...input, knownConflicts }) : plan;
    for (const row of getAdoptionRows(checkedPlan)) {
      const directoryId = directories.get(row.folderPath);
      if (!directoryId) {
        throw new Error('The adoption selection changed. Preview again.');
      }
      row.directoryId = directoryId;
    }
    const suggestionReport = buildMovedFolderSuggestionReport({
      exactCandidateIdentities,
      externalScan,
      notePaths,
      vaultScan
    });
    return {
      movedSuggestionCount: suggestionReport.classificationOmitted
        ? null
        : suggestionReport.summary.uniqueSuggestions,
      plan: checkedPlan
    };
  }

  private buildSetupExecutionOperations(): SetupExecutionOperations {
    return {
      assertComplete: async (journal): Promise<void> => {
        await assertNoteUuidMatches(this.app, this.getMarkdownFileByPath(journal.notePath), journal.uuid);
        await this.assertSetupJournalTargetSafe(journal);
        this.locations.checked(journal.externalRootPath, journal.uuid, journal.targetPath, true);
      },
      createFolder: async (journal, resume): Promise<void> => {
        await this.assertSetupJournalTargetSafe(journal);
        await createSetupTargetExclusively(journal.externalRootPath, journal.targetPath, resume);
      },
      writeMarker: async (journal): Promise<void> => {
        await this.assertSetupJournalTargetSafe(journal);
        await assertSetupMarkerWriteReady({
          allowPayload: journal.action === 'confirm-unmarked-adoption',
          targetPath: journal.targetPath,
          uuid: journal.uuid
        });
        await writeExpectedMarkerIfMissingOrMatching({
          externalRootPath: journal.externalRootPath,
          notePath: journal.notePath,
          ...(journal.directoryId ? { selectedDirectoryId: journal.directoryId } : {}),
          uuid: journal.uuid
        });
      },
      writeNoteUuid: async (journal): Promise<void> => {
        await this.assertSetupJournalTargetSafe(journal);
        await writeUuidToNoteIfMissing(this.app, this.getMarkdownFileByPath(journal.notePath), journal.uuid);
      }
    };
  }

  private async buildSetupPlanForFile(activeFile: TFile, previous?: SetupPlan, control?: ExternalScanControl): Promise<SetupPlan> {
    assertBindingNoteAllowed(activeFile.path, this.settings.templateExcludePatterns);
    const { identity } = await readMarkerRepairNote(this.app, activeFile.path);
    if (identity.kind !== 'missing') {
      return buildSetupPlan({
        identity,
        inspection: null,
        mutationSequence: this.mutationSequence,
        notePath: activeFile.path,
        notePaths: this.getMarkdownNotePaths(),
        vaultScan: scanVault(this.app, this.settings.templateExcludePatterns)
      });
    }

    const shallow = await this.inspectTarget({
      externalRootPath: this.settings.externalRootPath,
      ignorePatterns: this.settings.externalRootIgnorePatterns,
      notePath: activeFile.path,
      shallow: true
    });
    if (findNotePathConflict(activeFile.path, this.getMarkdownNotePaths(), shallow.externalRootPath)) {
      return buildSetupPlan({
        identity,
        inspection: shallow,
        mutationSequence: this.mutationSequence,
        notePath: activeFile.path,
        notePaths: this.getMarkdownNotePaths(),
        vaultScan: scanVault(this.app, this.settings.templateExcludePatterns)
      });
    }
    if (shallow.targetKind === 'directory' && !shallow.targetMarkerUuids.length && !shallow.errors.length && !shallow.targetIgnored) {
      try {
        await this.assertSetupAdoptionOverlap(shallow.targetPath);
        return await this.checkScopedSetup(activeFile.path, previous?.inspectionPolicy ? previous : undefined);
      } catch (error: unknown) {
        const blocked = buildSetupPlan({
          identity,
          inspection: shallow,
          mutationSequence: this.mutationSequence,
          notePath: activeFile.path,
          notePaths: this.getMarkdownNotePaths(),
          vaultScan: scanVault(this.app, this.settings.templateExcludePatterns)
        });
        return { ...blocked, action: 'block', errors: [error instanceof Error ? error.message : String(error)] };
      }
    }
    // Missing-folder creation and imported identities keep their original non-Git checks.
    const inspection = await this.inspectTarget({
      externalRootPath: this.settings.externalRootPath,
      ignorePatterns: this.settings.externalRootIgnorePatterns,
      notePath: activeFile.path
    });
    const notePaths = this.getMarkdownNotePaths();
    const overlaps = overlappingNotePaths(activeFile.path, notePaths, inspection.externalRootPath);
    const vaultScan = await readVaultBindings(this.app, overlaps, control?.signal);
    const marker = inspection.targetMarkerUuids[0];
    inspection.errors.push(...await this.knownMarkerErrors(inspection.externalRootPath, inspection.targetPath, marker));
    let plan = buildSetupPlan({
      identity,
      inspection,
      mutationSequence: this.mutationSequence,
      notePath: activeFile.path,
      notePaths,
      vaultScan
    });
    // A newly appeared marker already invalidates a confirmed creation or adoption.
    if (plan.action === 'confirm-marker-restore' && (!previous || previous.action === plan.action)) {
      const externalScan = await this.withProgressModal(
        'Imported marker restoration scan started',
        'Scanning the complete external root to prove the imported UUID is unique.',
        () => this.scanRoot(inspection.externalRootPath, 'Checking imported marker', control)
      );
      plan = validateSetupRestoration(plan, externalScan, await readVaultBindings(this.app, this.getMarkdownNotePaths(), control?.signal));
    }
    return plan;
  }

  private async checkMove(row: ReconcileMoveRow, markers: readonly string[]): Promise<void> {
    const root = await resolveExternalRootPath(this.settings.externalRootPath);
    const paths = this.getMarkdownNotePaths();
    // A duplicate can appear anywhere in the vault, including an unrelated branch.
    const bindings = await readVaultBindings(this.app, paths);
    const current = this.getMarkdownNotePaths();
    if (JSON.stringify(paths) !== JSON.stringify(current)) {
      throw new BindingConflictError('Vault paths changed during the ownership check. Run reconcile again.');
    }
    const [checked] = checkReconcileNotePaths([row], current, root, bindings);
    if (checked?.kind === 'conflict') {
      throw new BindingConflictError(checked.message);
    }
    const other = markers.find((uuid) => uuid !== row.uuid && bindings.bindings.has(uuid));
    if (other) {
      throw new BindingConflictError(`Moving this folder would also move the binding for UUID ${other}.`);
    }
    await this.assertNoKnownConflict(root, row.sourcePath, row.uuid);
    await this.assertNoKnownConflict(root, row.targetPath);
  }

  private async checkScopedSetup(notePath: string, previous?: SetupJournal | SetupPlan): Promise<SetupPlan> {
    if (previous?.inspectionPolicy && normalizePathForIdentity(previous.inspectionPolicy.vaultRoot) !== normalizePathForIdentity(this.getVaultRootPath())) {
      throw new Error('Vault root changed before adoption.');
    }
    const root = await resolveExternalRootPath(this.settings.externalRootPath);
    if (previous && previous.externalRootPath !== root) {
      throw new Error('External root changed before adoption.');
    }
    const target = deriveExternalFolderPath(notePath, root);
    const directoryId = previous?.directoryId ?? await navigationDirectoryId(target);
    await this.assertNoKnownConflict(root, target, previous?.uuid ?? undefined);
    const plan = await checkSetupAdoption(this.app, {
      externalRoot: root,
      ignorePatterns: this.settings.externalRootIgnorePatterns,
      knownMarkerPaths: previous?.inspectionPolicy?.knownMarkerPaths ?? this.app.workspace.getLeavesOfType(LEAF_REPORT_VIEW_TYPE)
        .flatMap((leaf) => leaf.view instanceof LeafReportTab ? leaf.view.knownMarkerPaths() : []),
      mutationSequence: this.mutationSequence,
      notePath,
      observed: (snapshot) => {
        this.locations.observed(snapshot.external);
      },
      ...(previous?.adoptionSourceContent === undefined ? {} : { sourceContent: previous.adoptionSourceContent }),
      ...(previous?.uuid ? { uuid: previous.uuid } : {}),
      resume: !!previous && 'stage' in previous,
      templatePatterns: this.settings.templateExcludePatterns ?? [],
      vaultRoot: this.getVaultRootPath()
    });
    await assertDirectoryUnchanged(target, directoryId);
    return { ...plan, directoryId };
  }

  private async collectScanContext(label: string, control?: ExternalScanControl, fresh?: 'adoption' | 'strict'): Promise<ScanContext> {
    const externalScan = await this.scanRoot(this.settings.externalRootPath, label, control);
    const vaultScan = fresh
      ? await readVaultBindings(this.app, this.getMarkdownNotePaths(), control?.signal, fresh)
      : scanVault(this.app, this.settings.templateExcludePatterns);
    const verifyReport = buildVerifyReport(vaultScan, externalScan);
    this.logScanWarnings(verifyReport.warnings);

    return {
      externalScan,
      vaultScan,
      verifyReport
    };
  }

  private generateUnusedVaultUuid(): string {
    const vaultScan = scanVault(this.app, this.settings.templateExcludePatterns);
    const existingUuids = new Set([...vaultScan.bindings.keys(), ...vaultScan.duplicatePaths.keys()]);
    return generateUnusedCanonicalUuid(existingUuids);
  }

  private getActiveFileUuidValue(activeFile: TFile): ExnfFrontmatterValue {
    assertBindingNoteAllowed(activeFile.path, this.settings.templateExcludePatterns);
    const frontmatter = this.app.metadataCache.getFileCache(activeFile)?.frontmatter as
      | Record<string, unknown>
      | undefined;
    return getExnfFrontmatterValue(frontmatter);
  }

  private getActiveMarkdownFile(): null | TFile {
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile?.extension !== 'md') {
      return null;
    }

    return activeFile;
  }

  private getAdoptionJournalRootPath(): string {
    return buildAdoptionJournalRootPath({
      configDir: this.app.vault.configDir,
      pluginId: this.manifest.id,
      vaultRootPath: this.getVaultRootPath()
    });
  }

  private getJournalRootPath(): string {
    return buildJournalRootPath({
      configDir: this.app.vault.configDir,
      pluginId: this.manifest.id,
      vaultRootPath: this.getVaultRootPath()
    });
  }

  private getMarkdownFileByPath(notePath: string): TFile {
    assertBindingNoteAllowed(notePath, this.settings.templateExcludePatterns);
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile) || file.extension !== 'md') {
      throw new Error(`Markdown note not found: ${notePath}`);
    }

    return file;
  }

  private getMarkdownNotePaths(): string[] {
    const templates = buildTemplateExclusionMatcher(this.settings.templateExcludePatterns);
    return this.app.vault.getMarkdownFiles()
      .map((file) => file.path)
      .filter((notePath) => !templates.ignoresRelativeFilePath(notePath))
      .sort();
  }

  private getMarkerMigrationJournalRootPath(): string {
    return buildMarkerMigrationJournalRootPath({
      configDir: this.app.vault.configDir,
      pluginId: this.manifest.id,
      vaultRootPath: this.getVaultRootPath()
    });
  }

  private getReportContext(externalRootPath: string): ReportContext {
    return {
      externalRootPath,
      vaultPath: this.getVaultRootPath()
    };
  }

  private getSetupJournalRootPath(): string {
    return buildSetupJournalRootPath({
      configDir: this.app.vault.configDir,
      pluginId: this.manifest.id,
      vaultRootPath: this.getVaultRootPath()
    });
  }

  private getVaultRootPath(): string {
    const adapter = this.app.vault.adapter as Partial<VaultAdapterWithBasePath>;
    if (typeof adapter.getBasePath === 'function') {
      return adapter.getBasePath();
    }

    return this.app.vault.getName();
  }

  private async inspectAdoptionTarget(row: AdoptionAdoptRow, root: string, signal?: AbortSignal): ReturnType<typeof inspectSetupTarget> {
    const inspection = await this.inspectTarget({
      externalRootPath: root,
      ignorePatterns: this.settings.externalRootIgnorePatterns,
      notePath: row.notePath,
      ...(signal ? { signal } : {})
    });
    const errors = collectTopologyErrors(inspection);
    if (errors.length) {
      throw new Error(`Unsafe folder topology: ${errors.join(' ')}`);
    }
    if (inspection.targetKind !== 'directory') {
      throw new Error(`The folder selected for adoption is no longer available: ${row.folderPath}`);
    }
    await assertSelectedDirectory(root, row.folderPath, inspection.targetPath);
    await assertDirectoryUnchanged(row.folderPath, row.directoryId);
    return inspection;
  }

  private async inspectTarget(input: Parameters<typeof inspectSetupTarget>[0]): ReturnType<typeof inspectSetupTarget> {
    const inspection = await inspectSetupTarget(input);
    input.signal?.throwIfAborted();
    this.locations.observedMarkers(inspection.externalRootPath, inspection.observedMarkers ?? []);
    return inspection;
  }

  private async knownMarkerErrors(
    root: string,
    target: string,
    uuid = '',
    known = this.locations.knownForWrite(root, uuid, target),
    signal?: AbortSignal
  ): Promise<string[]> {
    const conflicts = await findKnownMarkerConflicts(root, target, uuid, known, signal, this.locations.observedMarkers.bind(this.locations));
    return conflicts.map((folder) => `A known marker conflicts with this binding: ${folder}`);
  }

  private async loadSettings(): Promise<void> {
    const loadedData = (await this.loadData()) as null | Partial<PluginSettings>;
    const externalRootIgnorePatterns = Array.isArray(loadedData?.externalRootIgnorePatterns)
      ? loadedData.externalRootIgnorePatterns
        .filter((pattern): pattern is string => typeof pattern === 'string')
      : DEFAULT_SETTINGS.externalRootIgnorePatterns;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...navigationSettings(loadedData),
      dryRunByDefault: loadedData?.dryRunByDefault ?? DEFAULT_SETTINGS.dryRunByDefault,
      externalRootIgnorePatterns,
      externalRootPath: loadedData?.externalRootPath ?? DEFAULT_SETTINGS.externalRootPath,
      templateExcludePatterns: Array.isArray(loadedData?.templateExcludePatterns)
        ? loadedData.templateExcludePatterns.filter((pattern): pattern is string => typeof pattern === 'string')
        : []
    };
    this.lastTemplatePatterns = JSON.stringify(this.settings.templateExcludePatterns ?? []);
  }

  private logError(message: string, error: unknown, details?: Record<string, unknown>): void {
    console.error(LOG_PREFIX, message, {
      ...details,
      error: error instanceof Error
        ? {
          message: error.message,
          name: error.name,
          stack: error.stack
        }
        : error
    });
  }

  private logInfo(message: string, details?: Record<string, unknown>): void {
    console.debug(LOG_PREFIX, message, details ?? {});
  }

  private logScanWarnings(warnings: readonly string[]): void {
    if (warnings.length === 0) {
      return;
    }

    this.logWarn('external root scan completed with warnings', { warnings });
  }

  private logWarn(message: string, details?: Record<string, unknown>): void {
    console.warn(LOG_PREFIX, message, details ?? {});
  }

  private markerRepairs(): MarkerRepairController {
    if (this.markerRepair) {
      return this.markerRepair;
    }
    const host: MarkerRepairHost = {
      assertNoPending: async (folder, except) => {
        assertNoPendingSetup(folder, await listIncompleteSetupJournals(this.getSetupJournalRootPath()), 'Review pending setup or marker repair', except);
        await assertNoPendingGroupAdoption([folder], await this.groupAdoption?.pending() ?? [], 'Review pending folder adoption');
        await assertNoPendingBulkAdoption(folder, await listIncompleteAdoptionJournals(this.getAdoptionJournalRootPath()));
      },
      changed: (folder, note) => {
        for (const leaf of this.app.workspace.getLeavesOfType(LEAF_REPORT_VIEW_TYPE)) {
          if (leaf.view instanceof LeafReportTab) {
            leaf.view.markAdopted(folder, note);
          }
        }
      },
      journalRoot: () => this.getSetupJournalRootPath(),
      markerObservations: (uuid, root, target) => this.locations.observationsForWrite(root, uuid, target),
      mutate: async (operation) => {
        if (this.isMutationInProgress) {
          throw new Error('Another mutation is running. Try again when it finishes.');
        }
        await this.runMutatingCommand('create missing marker', operation);
      },
      observedMarkers: (root, markers) => {
        this.locations.observedMarkers(root, markers);
      },
      openFolder: async (folder) => this.openExternalFolder(folder),
      refresh: async () => this.refreshStatus(),
      sequence: () => this.mutationSequence,
      settings: () => this.settings
    };
    this.markerRepair = new MarkerRepairController(this.app, host);
    return this.markerRepair;
  }

  private async observeAudit(scan: ScanContext['externalScan']): Promise<void> {
    // Status reports use display paths. Open and writes key evidence by the resolved device root.
    if (scan.bindings.size) {
      this.locations.observed(scan, await resolveExternalRootPath(scan.rootPath));
    }
  }

  private async openBoundExternalFolder(
    folderResult: { created: boolean; folderPath: string; kind: 'bound' },
    notePath: string,
    uuid: string
  ): Promise<void> {
    await this.openExternalFolder(folderResult.folderPath);
    if (folderResult.created) {
      new Notice(`Created and opened external folder for ${notePath}.`);
      this.logInfo('created and opened external folder', {
        folderPath: folderResult.folderPath,
        notePath,
        uuid
      });
      return;
    }

    new Notice(`Opened external folder for ${notePath}.`);
    this.logInfo('opened existing external folder', {
      folderPath: folderResult.folderPath,
      notePath,
      uuid
    });
  }

  private async openCompletedSetup(journal: SetupJournal, journalPath: string): Promise<void> {
    try {
      await this.openExternalFolder(journal.targetPath);
      new Notice(`Resumed setup and opened external folder for ${journal.notePath}.`);
    } catch (error: unknown) {
      new Notice(`External folder setup completed, but the folder could not be opened. Journal: ${journalPath}`);
      this.logError('resumed setup completed but open failed', error, { journal, journalPath });
    }
  }

  private async openExternalFolder(folderPath: string): Promise<void> {
    await openExternalFolderInFileManager(folderPath);
  }

  private async openLeafReport(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(LEAF_REPORT_VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getLeaf('tab');
    if (!existing) {
      await leaf.setViewState({ active: true, type: LEAF_REPORT_VIEW_TYPE });
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  private openRecoveryModal(plan: OpenExternalFolderRecoveryPlan, actions: RecoveryActions): void {
    const validate = async (): Promise<void> => {
      await actions.validate();
      this.assertDistinctNotePath(plan.notePath, plan.externalRootPath);
    };
    const checkWrite = async (targetPath: string, kind: 'directory' | 'missing'): Promise<void> => {
      await this.assertNoPendingMarkerRepair(targetPath);
      await validate();
      const notes = await readMarkerRepairNotes(this.app, this.settings.templateExcludePatterns ?? []);
      const errors = markerOwnershipErrors({ ...plan, targetPath }, notes);
      if (errors.length) {
        throw new Error(errors.join(' '));
      }
      const inspection = await this.inspectTarget({
        externalRootPath: plan.externalRootPath,
        ignorePatterns: this.settings.externalRootIgnorePatterns,
        targetPath
      });
      errors.push(...collectTopologyErrors(inspection));
      errors.push(...await this.knownMarkerErrors(inspection.externalRootPath, targetPath, plan.uuid));
      if (inspection.targetKind !== kind || inspection.targetMarkerUuids.length) {
        errors.push('The selected folder changed. Run Open again.');
      }
      if (errors.length) {
        throw new Error(errors.join(' '));
      }
      await validate();
    };
    new OpenRecoveryModal(this.app, {
      ambiguous: actions.ambiguous,
      inherited: actions.inherited,
      onAdoptCandidate: async (row: OpenRecoveryCandidateRow): Promise<void> => {
        await this.runMutatingCommand('adopt an exact-name candidate external folder', async () => {
          if (!row.directoryId) {
            throw new Error('The selected directory was not verified. Run Open again.');
          }
          await checkWrite(row.folderPath, 'directory');
          const result = await writeMarkerToExistingUnmarkedFolder({
            externalRootPath: plan.externalRootPath,
            folderPath: row.folderPath,
            selectedDirectoryId: row.directoryId,
            uuid: plan.uuid
          });
          this.locations.checked(plan.externalRootPath, plan.uuid, result.folderPath, true);
          await this.openExternalFolder(result.folderPath);
          new Notice(`Adopted and opened external folder for ${plan.notePath}.`);
          this.logInfo('adopted recovery candidate external folder', {
            folderPath: result.folderPath,
            notePath: plan.notePath,
            uuid: plan.uuid
          });
        });
      },
      onAdoptExpected: async (): Promise<void> => {
        await validate();
        await this.markerRepairs().preview(plan.notePath, plan.expectedFolderPath, plan.activeMatches.map((match) => match.folderPath), undefined, validate);
      },
      onCreateExpected: async (): Promise<void> => {
        await this.runMutatingCommand('create the expected external folder', async () => {
          await checkWrite(plan.expectedFolderPath, 'missing');
          const folderResult = await ensureExpectedBoundExternalFolder({
            createIfMissing: true,
            externalRootPath: plan.externalRootPath,
            notePath: plan.notePath,
            uuid: plan.uuid
          });
          if (folderResult.kind === 'missing') {
            throw new Error('Expected external folder was not created.');
          }

          this.locations.checked(plan.externalRootPath, plan.uuid, folderResult.folderPath, true);
          await this.openBoundExternalFolder(folderResult, plan.notePath, plan.uuid);
        });
      },
      onOpenFolder: actions.inspect,
      openedFolderPath: null,
      plan,
      reportContext: this.getReportContext(plan.externalRootPath)
    }).open();
  }

  private async refreshStatus(): Promise<void> {
    await Promise.all(
      this.app.workspace.getLeavesOfType(LEAF_REPORT_VIEW_TYPE).map(async (leaf) => {
        if (leaf.view instanceof LeafReportTab) {
          await leaf.view.refreshAfterRepair();
        }
      })
    );
  }

  private async reviewPendingFolderOperations(): Promise<void> {
    const repairs = await listIncompleteSetupJournals(this.getSetupJournalRootPath());
    if (!repairs.length) {
      await this.groupAdoption?.showRecovery();
      return;
    }
    const modal = new Modal(this.app);
    modal.titleEl.setText('Review pending folder operations');
    for (const repair of repairs) {
      modal.contentEl.createEl('p', { text: `${repair.notePath}\n${repair.targetPath}\n${repair.message ?? ''}` });
      const button = modal.contentEl.createEl('button', {
        text: repair.action === 'create-missing-marker' ? 'Review pending marker repair' : 'Review pending setup adoption'
      });
      button.onclick = (): void => {
        modal.close();
        this.runSetupResumeCommand(repair).catch((error: unknown) => {
          this.showUnexpectedError(error);
        });
      };
    }
    const adoptions = modal.contentEl.createEl('button', { text: 'Review pending adoptions' });
    adoptions.onclick = (): void => {
      modal.close();
      this.groupAdoption?.showRecovery().catch((error: unknown) => {
        this.showUnexpectedError(error);
      });
    };
    modal.open();
  }

  private async runAdoptExactPathExternalFoldersCommand(): Promise<void> {
    const incompleteJournals = await listIncompleteAdoptionJournals(this.getAdoptionJournalRootPath());
    if (incompleteJournals.length > 1) {
      new Notice('Multiple incomplete adoption journals exist. Inspect the journal folder before resuming adoption.');
      this.logWarn('adoption blocked by multiple incomplete journals', { incompleteJournals });
      return;
    }

    if (incompleteJournals.length === 1) {
      const journal = incompleteJournals[0];
      if (!journal) {
        throw new Error('Unable to load incomplete adoption journal.');
      }

      new AdoptionResumeModal(
        this.app,
        journal,
        async () => {
          try {
            await this.runAdoptionResumeCommand(journal.journalPath);
          } catch (error: unknown) {
            this.showUnexpectedError(error);
          }
        },
        this.getReportContext(journal.externalRootPath)
      ).open();
      return;
    }

    this.logInfo('external folder adoption dry-run started', {
      externalRootPath: this.settings.externalRootPath,
      vaultRootPath: this.getVaultRootPath()
    });

    const analysis = await this.withProgressModal(
      'External folder adoption started',
      'Scanning the vault and external root to build the adoption dry-run plan.',
      () => this.buildExactPathAdoptionAnalysis()
    );
    const { plan } = analysis;
    new Notice(`External folder adoption dry-run complete: ${plan.summaryText}.`);
    this.logInfo('external folder adoption dry-run complete', { plan });
    new AdoptionPlanModal(
      this.app,
      plan,
      async () => {
        try {
          await this.runAdoptionExecuteCommand(plan);
        } catch (error: unknown) {
          this.showUnexpectedError(error);
        }
      },
      this.settings.dryRunByDefault,
      analysis.movedSuggestionCount,
      this.getReportContext(plan.externalRootPath)
    ).open();
  }

  private async runAdoptionExecuteCommand(plan: AdoptionPlan): Promise<void> {
    await this.runMutationWithScan('execute external folder adoption', 'Checking exact-path adoption', async (control) => {
      if (plan.hasGlobalErrors) {
        new Notice('Cannot execute adoption while global blockers exist. Review the dry-run plan for details.');
        this.logWarn('adoption execution blocked by global errors', { plan });
        return false;
      }

      if (plan.mutationSequence !== this.mutationSequence) {
        new Notice('Cannot execute adoption from a stale dry-run plan. Run adoption again.');
        this.logWarn('adoption execution blocked by stale plan', {
          currentMutationSequence: this.mutationSequence,
          planMutationSequence: plan.mutationSequence
        });
        return false;
      }

      const currentAnalysis = await this.withProgressModal(
        'External folder adoption preflight started',
        'Rescanning the vault and external root before writing marker files or note frontmatter.',
        () => this.buildExactPathAdoptionAnalysis(control)
      );
      const currentPlan = currentAnalysis.plan;
      if (currentPlan.hasGlobalErrors || !haveSameAdoptionRows(plan, currentPlan)) {
        new Notice('Adoption preflight changed. Review the opened dry-run plan before executing.');
        this.logWarn('adoption execution blocked by changed preflight', {
          currentPlan,
          plan
        });
        new AdoptionPlanModal(
          this.app,
          currentPlan,
          async () => {
            try {
              await this.runAdoptionExecuteCommand(currentPlan);
            } catch (error: unknown) {
              this.showUnexpectedError(error);
            }
          },
          true,
          currentAnalysis.movedSuggestionCount,
          this.getReportContext(currentPlan.externalRootPath)
        ).open();
        return false;
      }

      const result = await this.withProgressModal(
        'External folder adoption execution started',
        'Writing marker files and note frontmatter. Adoption journals each row and stops on first failure.',
        () =>
          executeAdoptionPlan({
            journalRootPath: this.getAdoptionJournalRootPath(),
            operations: this.buildAdoptionExecutionOperations(currentPlan.externalRootPath),
            plan: currentPlan
          })
      );
      if (result.succeeded) {
        new Notice(`External folder adoption complete. Journal: ${result.journalPath}`);
        this.logInfo('external folder adoption complete', { result });
        return true;
      }

      new Notice(`External folder adoption stopped after a failure. Journal: ${result.journalPath}`);
      this.logWarn('external folder adoption stopped after failure', { result });
      return true;
    });
  }

  private async runAdoptionResumeCommand(journalPath: string): Promise<void> {
    await this.runMutatingCommand('resume external folder adoption', async () => {
      const journal = await readAdoptionJournal(journalPath);
      const result = await this.withProgressModal(
        'External folder adoption resume started',
        'Resuming marker and frontmatter writes from the incomplete adoption journal.',
        async () => {
          // A UUID persisted by an interrupted run may have acquired an unrelated owner during sync.
          const fresh = await readVaultBindings(this.app, this.getMarkdownNotePaths());
          for (const entry of journal.entries) {
            const owner = fresh.bindings.get(entry.uuid);
            if (fresh.duplicatePaths.has(entry.uuid) || (owner && owner !== entry.notePath)) {
              throw new Error(`Cannot resume adoption. Another vault note owns the identifier for ${entry.notePath}.`);
            }
          }
          return resumeAdoptionJournal({
            journalPath,
            operations: this.buildAdoptionExecutionOperations(journal.externalRootPath)
          });
        }
      );
      if (result.succeeded) {
        new Notice(`External folder adoption resume complete. Journal: ${result.journalPath}`);
        this.logInfo('external folder adoption resume complete', { result });
        return;
      }

      new Notice(`External folder adoption resume stopped after a failure. Journal: ${result.journalPath}`);
      this.logWarn('external folder adoption resume stopped after failure', { result });
    });
  }

  private async runAssignUuidCommand(): Promise<void> {
    const activeFile = this.getActiveMarkdownFile();
    if (!activeFile) {
      new Notice('Open a markdown note to assign an external folder identifier.');
      return;
    }

    const identity = this.getActiveFileUuidValue(activeFile);
    if (identity.kind === 'valid') {
      new Notice(`Note already has an external folder identifier: ${identity.uuid}`);
      this.logInfo('note already has external folder identifier', {
        notePath: activeFile.path,
        uuid: identity.uuid
      });
      return;
    }
    if (identity.kind === 'invalid') {
      new Notice(`Cannot assign UUID because exnf frontmatter ${identity.reason}.`);
      return;
    }

    if (this.showNoteConflict(activeFile.path)) {
      return;
    }
    await this.runMutatingCommand('assign an external folder UUID', async () => {
      try {
        const root = this.settings.externalRootPath;
        const source = activeFile.path;
        await assertLiveBindingPaths(this.app, () => this.getMarkdownNotePaths(), [source], root);
        if (activeFile.path !== source || root !== this.settings.externalRootPath) {
          throw new Error('The note or root changed. Run Assign again.');
        }
        const vaultScan = scanVault(this.app, this.settings.templateExcludePatterns);
        const existingUuids = new Set([
          ...vaultScan.bindings.keys(),
          ...vaultScan.duplicatePaths.keys()
        ]);
        this.assertDistinctNotePath(activeFile.path, root);
        const outcome = await assignUuidToNote(this.app, activeFile, { existingUuids });
        if (outcome.kind === 'assigned') {
          new Notice(`Assigned external folder identifier to ${activeFile.path}.`);
          this.logInfo('assigned external folder identifier', {
            notePath: activeFile.path,
            uuid: outcome.uuid
          });
          return true;
        }

        new Notice(`Note already has an external folder identifier: ${outcome.uuid}`);
        return false;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to assign UUID.';
        new Notice(message);
        this.logError('assign UUID failed', error, { notePath: activeFile.path });
        return false;
      }
    });
  }

  private async runMarkerMigrationExecuteCommand(plan: ReturnType<typeof buildMarkerMigrationPlan>): Promise<void> {
    await this.runMutationWithScan('execute legacy marker migration', 'Checking marker migration', async (control) => {
      if (plan.hasGlobalErrors) {
        new Notice('Cannot execute marker migration while blockers exist. Review the dry-run plan for details.');
        this.logWarn('marker migration execution blocked by global errors', { plan });
        return false;
      }

      if (plan.mutationSequence !== this.mutationSequence) {
        new Notice('Cannot execute marker migration from a stale dry-run plan. Run migration again.');
        this.logWarn('marker migration execution blocked by stale plan', {
          currentMutationSequence: this.mutationSequence,
          planMutationSequence: plan.mutationSequence
        });
        return false;
      }

      const currentPlan = await this.withProgressModal(
        'Legacy marker migration preflight started',
        'Rescanning the external root before renaming legacy marker files.',
        async () => {
          const currentExternalScan = await this.scanRoot(plan.externalRootPath, 'Checking marker migration', control);
          return buildMarkerMigrationPlan({
            externalScan: currentExternalScan,
            mutationSequence: this.mutationSequence
          });
        }
      );
      if (currentPlan.hasGlobalErrors || !haveSameMarkerMigrationRows(plan, currentPlan)) {
        new Notice('Marker migration preflight changed. Review the opened dry-run plan before executing.');
        this.logWarn('marker migration execution blocked by changed preflight', {
          currentPlan,
          plan
        });
        new MarkerMigrationPlanModal(
          this.app,
          currentPlan,
          async () => {
            try {
              await this.runMarkerMigrationExecuteCommand(currentPlan);
            } catch (error: unknown) {
              this.showUnexpectedError(error);
            }
          },
          true,
          this.getReportContext(currentPlan.externalRootPath)
        ).open();
        return false;
      }

      for (const row of currentPlan.rows) {
        await this.assertNoPendingMarkerRepair(row.sourcePath);
        await this.assertNoPendingMarkerRepair(row.targetPath);
      }
      const result = await this.withProgressModal(
        'Legacy marker migration execution started',
        'Renaming legacy .exnf marker files to <uuid>.exnf files and writing a journal.',
        () =>
          executeMarkerMigrationPlan({
            journalRootPath: this.getMarkerMigrationJournalRootPath(),
            plan: currentPlan
          })
      );
      if (result.succeeded) {
        new Notice(`Legacy marker migration complete. Journal: ${result.journalPath}`);
        this.logInfo('legacy marker migration complete', { result });
        return true;
      }

      new Notice(`Legacy marker migration stopped after a failure. Journal: ${result.journalPath}`);
      this.logWarn('legacy marker migration stopped after failure', { result });
      return true;
    });
  }

  private async runMigrateLegacyMarkersCommand(): Promise<void> {
    this.logInfo('legacy marker migration dry-run started', {
      externalRootPath: this.settings.externalRootPath,
      vaultRootPath: this.getVaultRootPath()
    });

    const plan = await this.withProgressModal(
      'Legacy marker migration started',
      'Scanning the external root to build the legacy marker migration dry-run plan.',
      async () => {
        const externalScan = await this.scanRoot(this.settings.externalRootPath, 'Checking marker migration');
        return buildMarkerMigrationPlan({
          externalScan,
          mutationSequence: this.mutationSequence
        });
      }
    );

    new Notice(`Legacy marker migration dry-run complete: ${plan.summaryText}.`);
    this.logInfo('legacy marker migration dry-run complete', { plan });
    new MarkerMigrationPlanModal(
      this.app,
      plan,
      async () => {
        try {
          await this.runMarkerMigrationExecuteCommand(plan);
        } catch (error: unknown) {
          this.showUnexpectedError(error);
        }
      },
      this.settings.dryRunByDefault,
      this.getReportContext(plan.externalRootPath)
    ).open();
  }

  private async runMutatingCommand(
    actionDescription: string,
    operation: () => Promise<unknown>
  ): Promise<void> {
    if (this.isMutationInProgress) {
      new Notice(`Cannot ${actionDescription} while another mutating command is already running.`);
      return;
    }

    this.isMutationInProgress = true;
    this.mutationActivitySequence += 1;
    let shouldAdvanceMutationSequence = true;
    try {
      shouldAdvanceMutationSequence = await operation() !== false;
    } catch (error: unknown) {
      if (error instanceof ExternalScanBusyError) {
        shouldAdvanceMutationSequence = false;
      }
      throw error;
    } finally {
      this.isMutationInProgress = false;
      if (shouldAdvanceMutationSequence) {
        this.mutationSequence += 1;
      }
    }
  }

  // Reserve before reporting mutation activity, even while the progress dialog opens.
  private async runMutationWithScan(
    action: string,
    label: string | undefined,
    operation: (control?: ExternalScanControl) => Promise<unknown>
  ): Promise<void> {
    if (label) {
      await this.scans.run(label, async (control) => this.runMutatingCommand(action, async () => operation(control)));
    } else {
      await this.runMutatingCommand(action, operation);
    }
  }

  private async runOpenExternalFolderCommand(activeFile = this.getActiveMarkdownFile()): Promise<void> {
    if (!activeFile) {
      new Notice('Open a markdown note to open its external folder.');
      return;
    }

    try {
      await this.navigation.open(activeFile.path);
    } catch (error: unknown) {
      if (error instanceof ExternalScanBusyError) {
        return;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        this.navigationUi.notify('External folder search cancelled.');
        return;
      }
      this.navigationUi.notify(error instanceof Error ? error.message : 'Failed to open external folder.');
      this.logError('open external folder failed', error, { notePath: activeFile.path });
    }
  }

  private async runReconcileCommand(): Promise<void> {
    this.logInfo('reconcile dry-run started', {
      externalRootPath: this.settings.externalRootPath,
      vaultRootPath: this.getVaultRootPath()
    });

    const plan = await this.withProgressModal(
      'Reconcile dry-run started',
      'Scanning the vault and external root to build the reconcile dry-run plan.',
      async () => {
        const { externalScan, vaultScan } = await this.collectScanContext('Checking reconciliation', undefined, 'strict');
        return checkReconcileLocations(
          buildReconcilePlan({
            externalScan,
            mutationSequence: this.mutationSequence,
            notePaths: this.getMarkdownNotePaths(),
            vaultScan
          }),
          this.locations,
          this.settings.externalRootIgnorePatterns,
          vaultScan.bindings.keys()
        );
      }
    );

    new Notice(`Reconcile dry-run complete: ${plan.summaryText}.`);
    this.logInfo('reconcile dry-run complete', { plan });
    new ReconcilePlanModal(
      this.app,
      plan,
      async () => {
        try {
          await this.runReconcileExecuteCommand(plan);
        } catch (error: unknown) {
          this.showUnexpectedError(error);
        }
      },
      this.settings.dryRunByDefault,
      this.getReportContext(plan.externalRootPath)
    ).open();
  }

  private async runReconcileExecuteCommand(plan: ReturnType<typeof buildReconcilePlan>): Promise<void> {
    await this.runMutatingCommand('execute reconcile', async () => {
      if (plan.hasGlobalErrors) {
        new Notice('Cannot execute reconcile while integrity errors exist. Review the dry-run plan for details.');
        this.logWarn('reconcile execution blocked by global errors', { plan });
        return false;
      }

      if (plan.mutationSequence !== this.mutationSequence) {
        new Notice('Cannot execute reconcile from a stale dry-run plan. Run reconcile again.');
        this.logWarn('reconcile execution blocked by stale plan', {
          currentMutationSequence: this.mutationSequence,
          planMutationSequence: plan.mutationSequence
        });
        return false;
      }

      for (const row of plan.rows) {
        if (row.kind === 'move') {
          await this.assertNoPendingMarkerRepair(row.sourcePath);
          await this.assertNoPendingMarkerRepair(row.targetPath);
        }
      }
      const current = await this.withProgressModal(
        'Reconcile preflight',
        'Checking current note ownership and source folders before moving them.',
        async () => {
          if (await resolveExternalRootPath(this.settings.externalRootPath) !== plan.externalRootPath) {
            return null;
          }
          const fresh = await readVaultBindings(this.app, this.getMarkdownNotePaths());
          const checked = checkReconcileNotePaths(plan.rows, this.getMarkdownNotePaths(), plan.externalRootPath, fresh);
          const { rows } = await checkReconcileLocations(
            { ...plan, rows: checked },
            this.locations,
            this.settings.externalRootIgnorePatterns,
            fresh.bindings.keys(),
            'confirmation'
          );
          return { fresh, rows };
        }
      );
      if (!current || await resolveExternalRootPath(this.settings.externalRootPath) !== plan.externalRootPath) {
        new Notice('External root changed. Run reconcile again.');
        return false;
      }
      const { fresh, rows } = current;
      for (const [index, row] of rows.entries()) {
        if (row.kind === 'conflict' && plan.rows[index]?.kind === 'move') {
          new Notice(`Skipped move for ${row.notePath}. ${row.message}`);
        }
      }
      if (!rows.some((row) => row.kind === 'move')) {
        return false;
      }
      const result = await this.withProgressModal(
        'Reconcile execution started',
        'Moving external folders according to the reconcile plan and writing a journal.',
        () =>
          executeReconcilePlan({
            checkMove: async (row, markers) => this.checkMove(row, markers),
            configuredRoot: () => this.settings.externalRootPath,
            currentOwners: fresh.bindings.keys(),
            ignorePatterns: this.settings.externalRootIgnorePatterns,
            journalRootPath: this.getJournalRootPath(),
            observedMarkers: (root, markers) => {
              this.locations.observedMarkers(root, markers);
            },
            onSkippedMove: (row, message) => {
              new Notice(`Skipped move for ${row.notePath}. ${message}`);
            },
            plan: { ...plan, rows }
          })
      );
      if (result.succeeded) {
        new Notice(`Reconcile execution complete. Journal: ${result.journalPath}`);
        this.logInfo('reconcile execution complete', { result });
        return true;
      }

      new Notice(`Reconcile stopped after a failed move. Journal: ${result.journalPath}`);
      this.logWarn('reconcile execution stopped after failure', { result });
      return true;
    });
  }

  private async runReportExternalFolderDriftCommand(): Promise<void> {
    this.logInfo('drift report started', {
      externalRootPath: this.settings.externalRootPath,
      vaultRootPath: this.getVaultRootPath()
    });

    const { driftReport, externalRootPath } = await this.withProgressModal(
      'External folder drift report started',
      'Scanning the vault and external root to build the drift report.',
      async () => {
        const { externalScan, vaultScan } = await this.collectScanContext('Checking external folder drift');
        return {
          driftReport: buildDriftReport(vaultScan, externalScan),
          externalRootPath: externalScan.rootPath
        };
      }
    );
    new Notice(`External folder drift report complete: ${driftReport.summaryText}.`);
    this.logInfo('drift report complete', { report: driftReport });
    new DriftReportModal(this.app, driftReport, this.getReportContext(externalRootPath)).open();
  }

  private async runSetupExecuteCommand(plan: SetupPlan): Promise<void> {
    const label = plan.action === 'confirm-marker-restore' ? 'Checking imported marker' : undefined;
    await this.runMutationWithScan('set up an external folder', label, async (control) => {
      if (plan.inspectionPolicy) {
        await this.assertSetupAdoptionOverlap(plan.targetPath);
      }
      await this.assertNoPendingMarkerRepair(plan.targetPath);
      if (plan.mutationSequence !== this.mutationSequence) {
        new Notice('External folder setup changed before execution. Run setup again.');
        return false;
      }
      const activeFile = this.getMarkdownFileByPath(plan.notePath);
      const currentPlan = await this.buildSetupPlanForFile(activeFile, plan, control);
      if (!haveSameSetupPlan(plan, currentPlan)) {
        new Notice('External folder setup preflight changed. Nothing was written; run setup again.');
        return false;
      }

      const executablePlan = plan.uuid ? plan : { ...plan, uuid: this.generateUnusedVaultUuid() };
      const result = await executeSetupPlan({
        journalRootPath: this.getSetupJournalRootPath(),
        operations: this.buildSetupExecutionOperations(),
        plan: executablePlan
      });
      if (!result.succeeded) {
        new Notice(`External folder setup stopped after a failure. Journal: ${result.journalPath}`);
        this.logWarn('external folder setup stopped after failure', { result });
        return true;
      }
      try {
        await this.openExternalFolder(result.journal.targetPath);
        new Notice(`Set up and opened external folder for ${result.journal.notePath}.`);
      } catch (error: unknown) {
        new Notice(`External folder setup completed, but the folder could not be opened. Journal: ${result.journalPath}`);
        this.logError('external folder setup completed but open failed', error, { result });
      }
      return true;
    });
  }

  private async runSetupExternalFolderCommand(): Promise<void> {
    const activeFile = this.getActiveMarkdownFile();
    if (!activeFile) {
      new Notice('Open a markdown note to set up an external folder.');
      return;
    }

    const incompleteJournals = await listIncompleteSetupJournals(this.getSetupJournalRootPath(), activeFile.path);
    if (incompleteJournals.length > 1) {
      new Notice('Multiple incomplete setup journals exist for this note. Inspect the setup journal folder before continuing.');
      return;
    }
    const incompleteJournal = incompleteJournals[0];
    if (incompleteJournal) {
      if (incompleteJournal.action === 'create-missing-marker') {
        await this.markerRepairs().preview(incompleteJournal.notePath, incompleteJournal.targetPath, [], incompleteJournal.journalPath);
        return;
      }
      new SetupResumeModal(this.app, incompleteJournal, async () => {
        try {
          await this.runSetupResumeCommand(incompleteJournal);
        } catch (error: unknown) {
          this.showUnexpectedError(error);
        }
      }, this.getReportContext(incompleteJournal.externalRootPath)).open();
      return;
    }

    const plan = await this.buildSetupPlanForFile(activeFile);
    if (plan.action === 'open-existing') {
      if (plan.uuid) {
        const expected = await inspectExpectedExternalFolder({
          externalRootPath: this.settings.externalRootPath,
          notePath: activeFile.path,
          uuid: plan.uuid
        }).catch(() => undefined);
        if (expected?.kind === 'unmarked') {
          await this.markerRepairs().preview(activeFile.path, expected.folderPath);
          return;
        }
      }
      await this.runOpenExternalFolderCommand(activeFile);
      return;
    }
    if (plan.action === 'block') {
      if (this.showNoteConflict(activeFile.path, plan.externalRootPath)) {
        return;
      }
      new Notice('External folder setup is blocked. Review the opened details.');
      new SetupPlanModal(
        this.app,
        plan,
        async () => undefined,
        this.getReportContext(plan.externalRootPath || this.settings.externalRootPath)
      ).open();
      return;
    }
    if (plan.action === 'create-new') {
      await this.runSetupExecuteCommand(plan);
      return;
    }

    new SetupPlanModal(
      this.app,
      plan,
      async () => {
        try {
          await this.runSetupExecuteCommand(plan);
        } catch (error: unknown) {
          this.showUnexpectedError(error);
        }
      },
      this.getReportContext(plan.externalRootPath || this.settings.externalRootPath)
    ).open();
  }

  private async runSetupResumeCommand(journal: { journalPath: string } & SetupJournal, confirmed?: SetupPlan): Promise<void> {
    if (journal.action === 'create-missing-marker') {
      await this.markerRepairs().preview(journal.notePath, journal.targetPath, [], journal.journalPath);
      return;
    }
    assertBindingNoteAllowed(journal.notePath, this.settings.templateExcludePatterns);
    const conflict = findNotePathConflict(journal.notePath, this.getMarkdownNotePaths(), journal.externalRootPath);
    if (conflict) {
      new Notice(conflict.message);
      return;
    }
    if (journal.inspectionPolicy && !confirmed) {
      const current = await readSetupJournal(journal.journalPath);
      await this.assertSetupAdoptionOverlap(current.targetPath, journal.journalPath);
      const preview = await this.checkScopedSetup(current.notePath, current);
      new SetupPlanModal(
        this.app,
        preview,
        async () => this.runSetupResumeCommand({ ...current, journalPath: journal.journalPath }, preview),
        this.getReportContext(current.externalRootPath),
        true
      ).open();
      return;
    }
    const label = journal.action === 'confirm-marker-restore' ? 'Checking imported marker' : undefined;
    await this.runMutationWithScan('resume external folder setup', label, async (control) => {
      if (journal.inspectionPolicy) {
        const current = await readSetupJournal(journal.journalPath);
        await this.assertSetupAdoptionOverlap(current.targetPath, journal.journalPath);
        const fresh = await this.checkScopedSetup(current.notePath, current);
        if (!confirmed?.inspectionPolicy || !haveSameSetupPlan(confirmed, fresh) || confirmed.mutationSequence !== this.mutationSequence) {
          throw new Error('Adoption checks changed. Review pending operation again.');
        }
        await updateSetupAdoptionJournal(journal.journalPath, fresh);
        const result = await resumeSetupJournal({ journalPath: journal.journalPath, operations: this.buildSetupExecutionOperations() });
        if (result.succeeded) {
          await this.openCompletedSetup(result.journal, result.journalPath);
        } else {
          new Notice(`Adoption remains pending: ${result.journal.message ?? ''}. Review pending operation.`);
        }
        return true;
      }
      await this.assertNoPendingMarkerRepair(journal.targetPath);
      const note = this.getMarkdownFileByPath(journal.notePath);
      const { identity } = await readMarkerRepairNote(this.app, note.path);
      if (identity.kind === 'invalid' || (identity.kind === 'valid' && identity.uuid !== journal.uuid)) {
        new Notice('Cannot resume setup because the note identity changed. Inspect the setup journal.');
        return false;
      }
      const vaultScan = await readVaultBindings(this.app, this.getMarkdownNotePaths(), control?.signal);
      const ownerPath = vaultScan.bindings.get(journal.uuid);
      if (vaultScan.duplicatePaths.has(journal.uuid) || (ownerPath && ownerPath !== journal.notePath)) {
        new Notice('Cannot resume setup because its UUID now belongs to another vault note.');
        return false;
      }
      const inspection = await this.inspectTarget({
        externalRootPath: journal.externalRootPath,
        ignorePatterns: this.settings.externalRootIgnorePatterns,
        notePath: journal.notePath
      });
      if (!isBindingTargetSafe(inspection, journal, vaultScan)) {
        new Notice('Cannot resume setup because the expected folder topology changed. Inspect the setup journal.');
        return false;
      }
      if (journal.action === 'confirm-marker-restore') {
        const externalScan = await this.withProgressModal(
          'Imported marker restoration resume scan started',
          'Rescanning the complete external root before restoring note identity.',
          () => this.scanRoot(journal.externalRootPath, 'Checking imported marker', control)
        );
        if (validateSetupMarkerUniqueness(journal.uuid, journal.targetPath, externalScan).length > 0) {
          new Notice('Cannot resume marker restoration because UUID uniqueness can no longer be proven.');
          return false;
        }
      }
      const result = await resumeSetupJournal({
        journalPath: journal.journalPath,
        operations: this.buildSetupExecutionOperations()
      });
      if (!result.succeeded) {
        new Notice(`External folder setup resume stopped after a failure. Journal: ${result.journalPath}`);
        return true;
      }
      await this.openCompletedSetup(result.journal, result.journalPath);
      return true;
    });
  }

  private async runSuggestMovedExternalFolderMatchesCommand(): Promise<void> {
    this.logInfo('moved external folder suggestion scan started', {
      externalRootPath: this.settings.externalRootPath,
      vaultRootPath: this.getVaultRootPath()
    });
    const { externalRootPath, report } = await this.withProgressModal(
      'Moved external folder suggestion scan started',
      'Scanning the vault and external root for unique equivalently named paths.',
      async () => {
        const { externalScan, vaultScan } = await this.collectScanContext('Finding moved folders');
        const notePaths = this.getMarkdownNotePaths();
        return {
          externalRootPath: externalScan.rootPath,
          report: buildMovedFolderSuggestionReport({
            exactCandidateIdentities: buildExactPathCandidateIdentities({ externalScan, notePaths, vaultScan }),
            externalScan,
            notePaths,
            vaultScan
          })
        };
      }
    );
    new Notice(`Moved external folder suggestion scan complete: ${report.summaryText}.`);
    this.logInfo('moved external folder suggestion scan complete', { report });
    new MovedFolderSuggestionModal(this.app, report, this.getReportContext(externalRootPath)).open();
  }

  private async scanRoot(root: string, label: string, control?: ExternalScanControl): Promise<ScanContext['externalScan']> {
    const inspect = async (reservation: ExternalScanControl): Promise<ScanContext['externalScan']> =>
      scanExternalRoot(root, { ...reservation, ignorePatterns: this.settings.externalRootIgnorePatterns });
    const scan = await (control ? inspect(control) : this.scans.run(label, inspect));
    this.locations.observed(scan);
    return scan;
  }

  private showNoteConflict(notePath: string, root?: string): boolean {
    const conflict = findNotePathConflict(notePath, this.getMarkdownNotePaths(), root);
    if (!conflict) {
      return false;
    }
    this.navigationUi.compare(
      'Competing folder notes',
      conflict.message,
      conflict.notePaths.map((note) => ({
        actions: [this.navigationUi.noteAction(note)],
        text: note
      }))
    );
    return true;
  }

  private showUnexpectedError(error: unknown): void {
    if (error instanceof ExternalScanBusyError) {
      return;
    }
    const message = error instanceof Error ? error.message : 'Command failed.';
    new Notice(message);
    this.logError('command failed unexpectedly', error);
  }

  private async withProgressModal<T>(
    title: string,
    description: string,
    operation: () => Promise<T>,
    options: CommandProgressOptions = {}
  ): Promise<T> {
    const progressModal = new CommandProgressModal(this.app, title, description, options);
    progressModal.open();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    const openedAtMs = Date.now();

    try {
      return await operation();
    } finally {
      await waitForMinimumVisibleDuration({
        minimumVisibleMs: DEFAULT_PROGRESS_MODAL_MIN_VISIBLE_MS,
        now: () => Date.now(),
        openedAtMs,
        sleep: async (durationMs) => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, durationMs);
          });
        }
      });
      progressModal.close();
    }
  }
}

function isBindingTargetSafe(
  inspection: Awaited<ReturnType<typeof inspectSetupTarget>>,
  journal: BindingWrite,
  vaultScan: ReturnType<typeof scanVault>
): boolean {
  const reservation = findIdentifiedNoteConflict(
    buildExistingIdentifiedNoteTargets(vaultScan, inspection.externalRootPath, journal.notePath),
    normalizePathForIdentity(inspection.targetPath),
    journal.notePath
  );
  const requiresMarker = journal.stage === 'frontmatter-write' || journal.stage === 'complete';
  const ownerPath = vaultScan.bindings.get(journal.uuid);
  return collectTopologyErrors(inspection).length === 0
    && !vaultScan.duplicatePaths.has(journal.uuid)
    && (!ownerPath || ownerPath === journal.notePath)
    && normalizePathForIdentity(inspection.targetPath) === normalizePathForIdentity(journal.targetPath)
    && !reservation
    && (!requiresMarker || (inspection.targetKind === 'directory' && inspection.targetMarkerUuids.length === 1))
    && inspection.targetMarkerUuids.every((uuid) => uuid === journal.uuid);
}
