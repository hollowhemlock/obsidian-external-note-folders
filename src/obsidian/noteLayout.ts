import type { NoteLayout } from '../core/groupAdoption.ts';

import { matchingNotePath } from '../core/groupAdoption.ts';

export function addNoteLayoutSelector(parent: HTMLElement, root: string, folder: string, layout: NoteLayout): HTMLSelectElement {
  const select = parent.createEl('select', { attr: { 'aria-label': 'Note layout' } });
  for (const value of ['beside', 'inside'] as const) {
    const name = value === 'inside' ? 'Inside folder' : 'Beside folder';
    select.createEl('option', { attr: { value }, text: `${name} (${matchingNotePath(root, folder, value)})` });
  }
  select.value = layout;
  return select;
}
