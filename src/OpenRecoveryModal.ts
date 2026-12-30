import {
  ButtonComponent,
  Modal,
  Notice
} from 'obsidian';

import type {
  OpenExternalFolderRecoveryPlan,
  OpenRecoveryActiveMatchRow,
  OpenRecoveryCandidateRow
} from './core/openExternalFolderRecovery.ts';
import type { ReportContext } from './modalReport.ts';

import { renderModalDetails } from './modalDetails.ts';
import {
  renderCopyableReport,
  renderReportContext
} from './modalReport.ts';
import {
  buildRecoveryDetails,
  describeRecoveryOutcome,
  describeRecoveryReason
} from './openRecoveryPresentation.ts';

export interface OpenRecoveryModalInput {
  ambiguous?: boolean;
  inherited?: boolean;
  onAdoptCandidate: (row: OpenRecoveryCandidateRow) => Promise<void>;
  onAdoptExpected: () => Promise<void>;
  onCreateExpected: () => Promise<void>;
  onOpenFolder: (folderPath: string) => Promise<void>;
  openedFolderPath: null | string;
  plan: OpenExternalFolderRecoveryPlan;
  reportContext: ReportContext;
}

export class OpenRecoveryModal extends Modal {
  public constructor(
    app: Modal['app'],
    private readonly input: OpenRecoveryModalInput
  ) {
    super(app);
  }

  public override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('external-note-folders-wide-modal');
    contentEl.addClass('external-note-folders-recovery-modal');

    contentEl.createEl('h2', { text: 'External folder search results' });
    renderReportContext(contentEl, this.input.reportContext);
    contentEl.createEl('p', { text: describeRecoveryReason(this.input.plan.expectedState) });
    contentEl.createEl('p', { text: describeRecoveryOutcome(this.input.plan, this.input.openedFolderPath) });
    contentEl.createEl('p', { text: this.input.plan.summaryText });
    contentEl.createEl('p', {
      cls: 'setting-item-description',
      text:
        'The search checked this note’s UUID and folders with the expected name, following your configured ignores. Ignored or skipped folders are unchecked; see warnings below. Use the drift report for a full diagnosis.'
    });

    renderModalDetails(contentEl, buildRecoveryDetails(this.input.plan, 'Searched root'));
    this.renderTextSection(contentEl, 'Errors', this.input.plan.errors, 'No blocking recovery errors detected.');
    this.renderTextSection(contentEl, 'Warnings', this.input.plan.warnings, 'No scan warnings detected.');
    this.renderActiveMatches(contentEl);
    this.renderCandidates(contentEl);
    this.renderExpectedActions(contentEl);
    renderCopyableReport(contentEl, 'Copyable report', this.input.plan.markdownReport, this.input.reportContext);
  }

  private renderActiveMatches(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: 'Active UUID matches' });
    if (this.input.plan.activeMatches.length === 0) {
      containerEl.createEl('p', { text: 'No folders with the active note UUID were found.' });
      return;
    }

    const tableEl = containerEl.createEl('table', {
      cls: 'external-note-folders-verify-table'
    });
    const headerRowEl = tableEl.createEl('thead').createEl('tr');
    headerRowEl.createEl('th', { text: 'External folder' });
    headerRowEl.createEl('th', { text: 'UUID' });
    headerRowEl.createEl('th', { text: 'Action' });

    const bodyEl = tableEl.createEl('tbody');
    for (const row of this.input.plan.activeMatches) {
      this.renderActiveMatchRow(bodyEl, row);
    }
  }

  private renderActiveMatchRow(bodyEl: HTMLTableSectionElement, row: OpenRecoveryActiveMatchRow): void {
    const rowEl = bodyEl.createEl('tr');
    rowEl.createEl('td', { text: row.externalFolder });
    rowEl.createEl('td', { text: row.uuid });
    const actionEl = rowEl.createEl('td');

    if (this.input.plan.errors.length > 0) {
      actionEl.createSpan({ text: 'Resolve recovery errors before opening.' });
      return;
    }

    this.renderAsyncButton(actionEl, this.input.plan.activeMatches.length > 1 ? 'Inspect' : 'Open', async () => {
      await this.input.onOpenFolder(row.folderPath);
    });
  }

  private renderAsyncButton(containerEl: HTMLElement, label: string, onClick: () => Promise<void>): void {
    const button = new ButtonComponent(containerEl)
      .setButtonText(label)
      .onClick(() => {
        button.setDisabled(true);
        onClick()
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : `${label} failed.`;
            new Notice(message);
          })
          .finally(() => {
            button.setDisabled(false);
          });
      });
  }

  private renderCandidateRow(bodyEl: HTMLTableSectionElement, row: OpenRecoveryCandidateRow): void {
    const rowEl = bodyEl.createEl('tr');
    rowEl.createEl('td', { text: row.externalFolder });
    rowEl.createEl('td', { text: row.markerStatus });
    rowEl.createEl('td', { text: row.markerUuid ?? '-' });
    rowEl.createEl('td', { text: row.ownerNotePath ?? '-' });
    const actionEl = rowEl.createEl('td');

    if (
      this.input.inherited || this.input.ambiguous || row.folderPath === this.input.plan.expectedFolderPath || row.markerStatus !== 'unmarked'
      || row.markerMessage !== null || this.input.plan.activeMatches.length > 0 || this.input.plan.errors.length > 0
    ) {
      actionEl.createSpan({ text: row.markerMessage ?? 'Display only.' });
      return;
    }

    this.renderAsyncButton(actionEl, 'Write <uuid>.exnf and open', async () => {
      await this.input.onAdoptCandidate(row);
      this.close();
    });
  }

  private renderCandidates(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: 'Exact-name candidates' });
    if (this.input.plan.candidateRows.length === 0) {
      containerEl.createEl('p', { text: 'No exact-name candidate folders found.' });
      return;
    }

    containerEl.createEl('p', {
      text: 'A matching name alone does not confirm a binding. Review each folder’s marker and owner note before associating it with this note.'
    });
    const tableEl = containerEl.createEl('table', {
      cls: 'external-note-folders-verify-table'
    });
    const headerRowEl = tableEl.createEl('thead').createEl('tr');
    headerRowEl.createEl('th', { text: 'External folder' });
    headerRowEl.createEl('th', { text: 'Marker status' });
    headerRowEl.createEl('th', { text: 'Marker UUID' });
    headerRowEl.createEl('th', { text: 'Owner note' });
    headerRowEl.createEl('th', { text: 'Action' });

    const bodyEl = tableEl.createEl('tbody');
    for (const row of this.input.plan.candidateRows) {
      this.renderCandidateRow(bodyEl, row);
    }
  }

  private renderExpectedActions(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: 'Expected folder action' });
    const actionsEl = containerEl.createDiv({
      cls: 'external-note-folders-modal-actions'
    });

    new ButtonComponent(actionsEl)
      .setButtonText('Cancel')
      .onClick(() => {
        this.close();
      });

    if (!this.input.ambiguous && !this.input.inherited && this.input.plan.canCreateExpected) {
      this.renderAsyncButton(actionsEl, 'Create expected and open', async () => {
        await this.input.onCreateExpected();
        this.close();
      });
      return;
    }

    if (!this.input.ambiguous && this.input.plan.canAdoptExpected) {
      this.renderAsyncButton(actionsEl, this.input.inherited ? `Review missing marker for ${this.input.plan.notePath}` : 'Create missing marker', async () => {
        await this.input.onAdoptExpected();
        this.close();
      });
      return;
    }

    actionsEl.createSpan({
      text: 'No safe expected-folder action is available from this recovery state.'
    });
  }

  private renderTextSection(
    containerEl: HTMLElement,
    title: string,
    items: readonly string[],
    emptyMessage: string
  ): void {
    containerEl.createEl('h3', { text: title });
    if (items.length === 0) {
      containerEl.createEl('p', { text: emptyMessage });
      return;
    }

    const listEl = containerEl.createEl('ul');
    for (const item of items) {
      listEl.createEl('li', { text: item });
    }
  }
}
