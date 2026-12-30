import type { App } from 'obsidian';

import {
  Modal,
  Notice,
  TFile
} from 'obsidian';

import type { OpenExternalFolderRecoveryPlan } from '../core/openExternalFolderRecovery.ts';
import type { ExternalScanActivity } from './ExternalScanCoordinator.ts';

import { renderModalDetails } from '../modalDetails.ts';
import {
  buildRecoveryDetails,
  describeRecoveryReason,
  RECOVERY_SEARCH_DESCRIPTION,
  RECOVERY_SEARCH_FOOTER
} from '../openRecoveryPresentation.ts';

export interface NavigationAction {
  closeOnSelect?: boolean;
  label: string;
  run: () => Promise<void>;
}

export interface NavigationRow {
  actions: NavigationAction[];
  text: string;
}

type Prompt = { unchecked: string[] } & Pick<OpenExternalFolderRecoveryPlan, 'expectedState' | 'externalRootPath' | 'notePath' | 'uuid'>;
const PROGRESS_INTERVAL_MS = 250;

export class NavigationUi {
  private readonly dialogs = new Set<Modal>();
  private disposed = false;
  private readonly notices = new Map<Notice, HTMLElement>();
  private readonly progressNotices = new Set<() => void>();

  public constructor(private readonly app: App) {}

  public ask(input: Prompt, search: () => Promise<void>, repair?: () => Promise<void>): void {
    const dialog = this.dialog('Search for the external folder?');
    dialog.contentEl.addClass('external-note-folders-wide-modal', 'external-note-folders-search-prompt');
    dialog.contentEl.createEl('p', { text: describeRecoveryReason(input.expectedState) });
    for (const text of input.unchecked) {
      dialog.contentEl.createEl('p', { text });
    }
    renderModalDetails(dialog.contentEl, buildRecoveryDetails(input, 'Search in'));
    dialog.contentEl.createEl('p', { text: `${RECOVERY_SEARCH_DESCRIPTION} ${RECOVERY_SEARCH_FOOTER}` });
    this.action(dialog, { label: 'Search', run: search }, true);
    if (repair) {
      this.action(dialog, { label: `Review missing marker for ${input.notePath}`, run: repair }, true);
    }
    this.cancel(dialog);
  }

  public busy(active: ExternalScanActivity): void {
    this.notify(`${active.message}. Try again when it finishes.`);
    if (active.cancel) {
      const dismiss = this.progress(() => active);
      active.settled.then(dismiss).catch(() => undefined);
    }
  }

  public compare(title: string, message: string, rows: NavigationRow[], keepOpen = true): void {
    const dialog = this.dialog(title);
    dialog.contentEl.createEl('p', { text: message });
    for (const row of rows) {
      dialog.contentEl.createEl('p', { text: row.text });
      for (const action of row.actions) {
        this.action(dialog, action, !keepOpen || action.closeOnSelect === true);
      }
    }
    this.cancel(dialog);
  }

  public dispose(): void {
    this.disposed = true;
    for (const dialog of this.dialogs) {
      dialog.close();
    }
    for (const dismiss of this.progressNotices) {
      dismiss();
    }
    for (const notice of this.notices.keys()) {
      notice.hide();
    }
    this.notices.clear();
  }

  public noteAction(notePath: string): NavigationAction {
    return {
      label: `Open ${notePath}`,
      run: async (): Promise<void> => {
        const file = this.app.vault.getAbstractFileByPath(notePath);
        if (!(file instanceof TFile)) {
          throw new Error(`Note unavailable: ${notePath}`);
        }
        await this.app.workspace.getLeaf('tab').openFile(file);
      }
    };
  }

  public notify(text: string): void {
    if (!this.disposed) {
      new Notice(text);
    }
  }

  public offer(message: string, action: NavigationAction): void {
    if (this.disposed) {
      return;
    }
    const content = document.createDocumentFragment();
    content.append(`${message} `);
    const button = content.createEl('button', { text: action.label });
    const notice = new Notice(content, 0);
    for (const [old, element] of this.notices) {
      if (!element.isConnected) {
        this.notices.delete(old);
      }
    }
    this.notices.set(notice, button);
    button.onclick = (): void => {
      notice.hide();
      this.notices.delete(notice);
      this.invoke(action);
    };
  }

  public progress(current: () => ExternalScanActivity | undefined): () => void {
    const content = document.createDocumentFragment();
    const label = content.createEl('span', { cls: 'external-note-folders-search-progress' });
    const button = content.createEl('button', { text: 'Cancel' });
    const notice = new Notice(content, 0);
    function update(): void {
      const active = current();
      if (active) {
        label.setText(`${active.message} `);
      }
    }
    button.onclick = (event): void => {
      event.stopPropagation();
      current()?.cancel?.();
      button.disabled = true;
      button.setText('Cancelling…');
    };
    update();
    const timer = window.setInterval(update, PROGRESS_INTERVAL_MS);
    const dismiss = (): void => {
      window.clearInterval(timer);
      notice.hide();
      this.progressNotices.delete(dismiss);
    };
    this.progressNotices.add(dismiss);
    return dismiss;
  }

  private action(dialog: Modal, action: NavigationAction, close: boolean): void {
    const button = dialog.contentEl.createEl('button', { text: action.label });
    button.onclick = (): void => {
      if (close) {
        dialog.close();
      }
      this.invoke(action);
    };
  }

  private cancel(dialog: Modal): void {
    dialog.contentEl.createEl('button', { text: 'Cancel' }).onclick = (): void => {
      dialog.close();
    };
  }

  private dialog(title: string): Modal {
    const dialog = new Modal(this.app);
    this.dialogs.add(dialog);
    dialog.onClose = (): void => {
      this.dialogs.delete(dialog);
    };
    dialog.titleEl.setText(title);
    dialog.open();
    return dialog;
  }

  private invoke(action: NavigationAction): void {
    if (!this.disposed) {
      action.run().catch((error: unknown) => {
        this.notify(error instanceof Error && error.name === 'AbortError' ? 'External folder search cancelled.' : String(error));
      });
    }
  }
}
