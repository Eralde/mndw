import type {OverlayService} from '@mndw/sdk';
import {
  type GroupInput,
  type ResolvedEntry,
  addGroup,
  addSeparator,
  deleteGroup,
  deleteRow,
  moveDown,
  moveTo,
  moveToIndex,
  moveUp,
  resolveMenu,
  updateGroup,
} from '../../../layout/menu/menu-layout.js';
import {
  MENU_GROUP_DELETED_TOAST_KEY,
  type MenuNavItem,
  type MenuStore,
  getMenuNavItems,
} from '../../../layout/menu/menu-store.svelte.js';
import type {PluginRegistry} from '../../../runtime/plugin-registry.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {confirmHost, openHostModal} from '../../../services/overlay/host-overlay.js';
import type {ToastStore} from '../../../services/toast/toast.svelte.js';
import {EditLog, type EditNote} from './edit-log.js';
import GroupDialog from './GroupDialog.svelte';
import {locateRow, uniqueMenuId} from './menu-rows.js';

/** How long the "group deleted" toast with Undo stays: long enough to read it and reach the button on a phone. */
const GROUP_DELETED_TOAST_MS = 8000;

const T = 'settings.menu-editor.';

/** The controls of a row that focus can return to after the row moved. */
export type RowControl = 'handle' | 'up' | 'down' | 'move-to';

export interface FocusTarget {
  rowId: string;
  control: RowControl;
}

export interface MenuActionsDeps {
  menu: MenuStore;
  registry: Pick<PluginRegistry, 'getPages'>;
  overlay: OverlayService;
  toast: Pick<ToastStore, 'info'>;
  /** Says something in the polite live region. */
  announce: (text: string) => void;
  /** Puts focus on a control of a row once the list is drawn; `undefined` is the list itself (the row is gone). */
  focus: (target: FocusTarget | undefined) => void;
  /** The host services for the group dialog: its icon picker draws and uploads icons of the library. */
  context: Map<unknown, unknown>;
}

/**
 * Everything the user can do to the menu from the Settings tab. Each change goes through the store, which owns the
 * history and the write to the device; this class adds the words (live region, toast) and the focus after it.
 */
export class MenuActions {
  private readonly log: EditLog;

  constructor(private readonly deps: MenuActionsDeps) {
    this.log = new EditLog(deps.menu.stepNotes);
  }

  /** The rows the editor lists, as the sidebar would resolve them. Reactive while read inside a derived or an effect. */
  public get rows(): ResolvedEntry<MenuNavItem>[] {
    return resolveMenu(this.deps.menu.current, getMenuNavItems(this.deps.registry), this.deps.menu.knownIcons);
  }

  public moveUp(id: string, control: RowControl): void {
    this.relocate(id, control, (layout, unavailable) => moveUp(layout, id, unavailable));
  }

  public moveDown(id: string, control: RowControl): void {
    this.relocate(id, control, (layout, unavailable) => moveDown(layout, id, unavailable));
  }

  /** `parentId` is the group to send the row to, `null` the top level. */
  public moveTo(id: string, parentId: string | null): void {
    this.relocate(id, 'move-to', (layout, unavailable) => moveTo(layout, id, parentId, unavailable));
  }

  /**
   * A drop: `index` is the place in the container counted without the row, as `moveToIndex` takes it. False when the
   * drop changed nothing (so nothing was said and focus did not move).
   */
  public dropAt(id: string, parentId: string | null, index: number): boolean {
    return this.relocate(id, 'handle', (layout, unavailable) => moveToIndex(layout, id, parentId, index, unavailable));
  }

  public async addGroup(): Promise<void> {
    const input = await this.askGroup(undefined, undefined);

    if (input === undefined) {
      return;
    }

    let created = '';

    const changed = this.change(
      (layout) => {
        created = uniqueMenuId('group', layout);

        return addGroup(layout, created, input);
      },
      () => ({text: hostT(`${T}group-added`, {title: input.title}), rowId: created}),
    );

    // The dialog gives focus back to "Add group", which may be disabled now; the new row is also at the end of a
    // long list.
    if (changed) {
      this.deps.focus({rowId: created, control: 'handle'});
    }
  }

  public async editGroup(id: string): Promise<void> {
    const group = this.deps.menu.current.items.find((entry) => entry.id === id);

    if (group?.kind !== 'group') {
      return;
    }

    const input = await this.askGroup(id, {title: group.title, icon: group.icon});

    if (input === undefined) {
      return;
    }

    this.change(
      (layout) => updateGroup(layout, id, input),
      () => ({text: hostT(`${T}group-changed`, {title: input.title}), rowId: id}),
    );
  }

  public deleteGroup(id: string): void {
    const group = this.rows.find((row) => row.id === id);

    if (group?.kind !== 'group') {
      return;
    }

    const text = hostT(`${T}group-deleted`, {title: group.title});

    // The toast says it, and it is a polite status of its own: the live region of the list stays quiet.
    if (!this.change((layout) => deleteGroup(layout, id), () => ({text, rowId: id}), false)) {
      return;
    }

    this.deps.focus(undefined);
    this.deps.toast.info(
      text,
      {
        key: MENU_GROUP_DELETED_TOAST_KEY,
        duration: GROUP_DELETED_TOAST_MS,
        action: {label: hostT('common.undo'), onAction: () => void this.undo()},
      },
    );
  }

  public addSeparator(): void {
    let created = '';

    const changed = this.change(
      (layout) => {
        created = uniqueMenuId('separator', layout);

        return addSeparator(layout, created);
      },
      () => ({text: hostT(`${T}separator-added`), rowId: created}),
    );

    // The button may be disabled now (the menu is full), and the new row is at the end of a long list.
    if (changed) {
      this.deps.focus({rowId: created, control: 'handle'});
    }
  }

  public deleteSeparator(id: string): void {
    if (this.change((layout) => deleteRow(layout, id), () => ({text: hostT(`${T}separator-deleted`), rowId: id}))) {
      this.deps.focus(undefined);
    }
  }

  public async reset(): Promise<void> {
    const confirmed = await confirmHost(
      this.deps.overlay,
      {
        title: hostT(`${T}reset-title`),
        message: hostT(`${T}reset-confirm`),
        confirmLabel: hostT(`${T}reset`),
        danger: true,
      },
    );

    if (!confirmed) {
      return;
    }

    const before = this.deps.menu.layout;
    // The store sets the menu to "default" before it waits for the device, so everything below is true at once; the
    // note, the announcement and the focus must not wait for a slow device. "Reset to default" is disabled now, and the
    // dialog gave focus back to it.
    const pending = this.deps.menu.reset();
    const note = {text: hostT(`${T}reset-done`), rowId: undefined};

    this.log.note(before, this.deps.menu.layout, note);
    this.deps.announce(note.text);
    this.deps.focus(undefined);

    await pending;
  }

  /** Takes back the last change. False when there is nothing to take back. */
  public undo(): boolean {
    const after = this.deps.menu.layout;

    if (!this.deps.menu.undo()) {
      return false;
    }

    // The step that was taken back led from the state we are in now to the one we were in.
    this.report('undone', this.log.get(this.deps.menu.layout, after));

    return true;
  }

  public redo(): boolean {
    const before = this.deps.menu.layout;

    if (!this.deps.menu.redo()) {
      return false;
    }

    this.report('redone', this.log.get(before, this.deps.menu.layout));

    return true;
  }

  private relocate(
    id: string,
    control: RowControl,
    operation: Parameters<MenuStore['edit']>[0],
  ): boolean {
    const changed = this.change(operation, () => ({text: this.describeMove(id), rowId: id}));

    if (changed) {
      this.deps.focus({rowId: id, control});
    }

    return changed;
  }

  /** One edit through the store; the note is written down against the step it made, and said unless `say` is off. */
  private change(operation: Parameters<MenuStore['edit']>[0], note: () => EditNote, say = true): boolean {
    const before = this.deps.menu.layout;

    if (!this.deps.menu.edit(operation)) {
      return false;
    }

    const made = note();

    this.log.note(before, this.deps.menu.layout, made);

    if (say) {
      this.deps.announce(made.text);
    }

    return true;
  }

  /** "Backup moved to position 2 of 3 in group Network", read from the rows as they are after the move. */
  private describeMove(id: string): string {
    const location = locateRow(this.rows, id);

    if (location === undefined) {
      return hostT(`${T}changed`);
    }

    const label = this.rowLabel(location.row);
    const values = {label, pos: location.index + 1, total: location.count};

    return location.parent === null
      ? hostT(`${T}moved`, values)
      : hostT(`${T}moved-in-group`, {...values, group: location.parent.title});
  }

  private rowLabel(row: ResolvedEntry<MenuNavItem>): string {
    switch (row.kind) {
      case 'item':
        return row.item.label;
      case 'separator':
        return hostT(`${T}separator`);
      case 'group':
        return row.title;
    }
  }

  private report(key: 'undone' | 'redone', note: EditNote | undefined): void {
    this.deps.announce(hostT(`${T}${key}`, {what: note?.text ?? hostT(`${T}changed`)}));

    this.deps.focus(note?.rowId === undefined ? undefined : {rowId: note.rowId, control: 'handle'});
  }

  private async askGroup(id: string | undefined, initial: GroupInput | undefined): Promise<GroupInput | undefined> {
    const session = openHostModal<GroupInput | undefined, {
      title: string;
      icon: string | undefined;
      close: (result: GroupInput | undefined) => void;
    }>(
      this.deps.overlay,
      GroupDialog,
      {
        title: hostT(id === undefined ? `${T}group-dialog-new` : `${T}group-dialog-edit`),
        props: {title: initial?.title ?? '', icon: initial?.icon},
        context: this.deps.context,
      },
    );
    const event = await session.closed;

    return event.result;
  }
}
