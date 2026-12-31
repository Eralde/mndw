// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {layoutReorderList, reorderPointerEvent} from '@mndw/ui/testing';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, unmount} from 'svelte';
import {MENU_LIMITS, type MenuLayoutV1} from '../../../layout/menu/menu-layout.js';
import type {UploadedMenuIcon} from '../../../layout/menu/menu-icon-library.js';
import {MENU_GROUP_DELETED_TOAST_KEY} from '../../../layout/menu/menu-store.svelte.js';
import {HostApiError} from '../../../services/rest.js';
import {type MenuKit, createMenuKit, pickIconFile} from './menu-editor-test-kit.js';

type Control = HTMLElement & {disabled: boolean; value: string};

const LAYOUT: MenuLayoutV1 = {
  version: 1,
  items: [
    {kind: 'item', id: 'host:dashboard'},
    {kind: 'item', id: 'host:packages'},
    {kind: 'group', id: 'g-net', title: 'Network', icon: 'wifi', items: [{kind: 'item', id: 'plugin:backup'}]},
  ],
};

let kit: MenuKit;
let target: HTMLElement;
let instance: ReturnType<MenuKit['mountSettings']>['instance'];

async function open(stored: MenuLayoutV1 | null = LAYOUT, icons: UploadedMenuIcon[] = []): Promise<void> {
  kit = createMenuKit({stored, pages: [['backup', 'Backup']], icons});

  await kit.menu.load();
  await kit.menu.loadIcons();

  ({instance, target} = kit.mountSettings());
}

const control = (rowId: string, name: string): Control | null => {
  return target.querySelector<Control>(`[data-row-id="${rowId}"][data-control="${name}"]`);
};

const buttonByText = (root: ParentNode, text: string): Control => {
  const found = [...root.querySelectorAll<Control>('mndw-button')].find((button) =>
    button.textContent?.trim() === text
  );

  if (found === undefined) {
    throw new Error(`no button "${text}"`);
  }

  return found;
};

const dialog = (): HTMLElement => {
  const layer = kit.services.overlayRuntime.store.layers.find((candidate) => candidate.state !== 'closed');

  if (layer === undefined) {
    throw new Error('no dialog is open');
  }

  return layer.contentElement;
};

const field = (): HTMLElement & {label: string; error: string} => {
  return dialog().querySelector('mndw-field') as HTMLElement & {label: string; error: string};
};

const list = (): HTMLElement | null => target.querySelector<HTMLElement>('ul.menu-list');

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

const announcement = (): string =>
  (target.querySelector('.menu-editor [role="status"]')?.textContent ?? '').replace(/\u200b/gu, '');

const labels = (): string[] => {
  return [...target.querySelectorAll('.menu-row__label')].map((label) => label.textContent?.trim() ?? '');
};

// The dialog content is not attached to the document here, so the radios are not upgraded: the group says what it
// would say after a click (GroupDialog.test.ts clicks the real radios).
function pickIcon(value: string): void {
  const group = dialog().querySelector<HTMLElement & {value: string}>('mndw-radio-group');

  if (group === null) {
    throw new Error('no icon picker');
  }

  group.value = value;

  group.dispatchEvent(new Event('change', {bubbles: true}));
  flushSync();
}

function typeTitle(title: string): void {
  const input = dialog().querySelector<Control>('mndw-input');

  if (input === null) {
    throw new Error('no title field');
  }

  input.value = title;

  input.dispatchEvent(new Event('input', {bubbles: true}));
  flushSync();
}

function pressKey(key: string, init: KeyboardEventInit = {}, on: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, composed: true, ...init});

  on.dispatchEvent(event);
  flushSync();

  return event;
}

beforeAll(() => {
  defineMndwUi();
});

beforeEach(async () => {
  await open();
});

afterEach(() => {
  for (const layer of [...kit.services.overlayRuntime.store.layers]) {
    layer.close();
  }

  void unmount(instance);

  document.body.innerHTML = '';

  window.localStorage.clear();
  vi.useRealTimers();
});

describe('MenuSettings', () => {
  it('names the step that is undone, also when the same state is reached by different steps', () => {
    // [Dashboard, Entware, Network]: Dashboard down, Network up, Network down. The first and the third step end in
    // the same menu, so a note kept per resulting state would call the first undo of Dashboard "Network moved".
    control('host:dashboard', 'down')?.click();
    flushSync();
    control('g-net', 'up')?.click();
    flushSync();
    control('g-net', 'down')?.click();
    flushSync();

    const said: string[] = [];

    for (let step = 0; step < 3; step += 1) {
      pressKey('z', {ctrlKey: true});

      said.push(announcement());
    }

    expect(said).toEqual([
      'Undone: Network moved to position 3 of 3',
      'Undone: Network moved to position 2 of 3',
      'Undone: Dashboard moved to position 2 of 3',
    ]);

    pressKey('z', {ctrlKey: true, shiftKey: true});

    expect(announcement()).toBe('Redone: Dashboard moved to position 2 of 3');
  });

  it('does not try an undo before the menu has been read', () => {
    void unmount(instance);
    document.body.innerHTML = '';

    kit = createMenuKit({stored: LAYOUT});

    kit.mgmtClient.getMenu.mockReturnValue(new Promise(() => {}));

    const undo = vi.spyOn(kit.menu, 'undo');

    ({instance, target} = kit.mountSettings());

    expect(pressKey('z', {ctrlKey: true}).defaultPrevented).toBe(false);
    expect(undo).not.toHaveBeenCalled();
  });

  it('reads the menu again when the tab opens', () => {
    expect(kit.mgmtClient.getMenu).toHaveBeenCalledTimes(2);
  });

  it('shows a progress bar and no list until the device has answered', () => {
    void unmount(instance);
    document.body.innerHTML = '';

    kit = createMenuKit({stored: LAYOUT});

    kit.mgmtClient.getMenu.mockReturnValue(new Promise(() => {}));

    ({instance, target} = kit.mountSettings());

    expect(target.querySelector('mndw-progress')).not.toBeNull();
    expect(target.querySelector('.menu-editor')).toBeNull();
  });

  it('shows Saving… from the first edit, writes once and then shows Saved', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    control('host:dashboard', 'down')?.click();
    flushSync();

    expect(target.querySelector('.menu-settings__status')?.textContent).toBe('Saving…');
    expect(target.querySelector('.menu-editor [role="status"]')?.textContent).not.toContain('Saving');

    await vi.advanceTimersByTimeAsync(800);
    flushSync();

    expect(kit.mgmtClient.putMenu).toHaveBeenCalledTimes(1);
    expect(target.querySelector('.menu-settings__status')?.textContent).toBe('Saved');
  });

  it('keeps the edits on a failed write and offers Retry, which writes again', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    kit.mgmtClient.putMenu.mockRejectedValueOnce(new Error('offline'));

    control('host:dashboard', 'down')?.click();

    await vi.advanceTimersByTimeAsync(800);
    flushSync();

    const alert = target.querySelector('mndw-status-notice');

    expect(alert?.textContent).toContain('Could not save the menu on the device');
    expect(labels().slice(0, 2)).toEqual(['Entware', 'Dashboard']);

    buttonByText(alert as HTMLElement, 'Retry').click();

    await vi.advanceTimersByTimeAsync(0);
    flushSync();

    expect(kit.mgmtClient.putMenu).toHaveBeenCalledTimes(2);
    expect(target.querySelector('mndw-status-notice')).toBeNull();
  });

  it('says so when the menu cannot be read, leaves the list unchangeable and reads again on Retry', async () => {
    void unmount(instance);
    document.body.innerHTML = '';

    kit = createMenuKit({stored: LAYOUT});

    kit.mgmtClient.getMenu.mockRejectedValue(new Error('offline'));

    await kit.menu.load();

    ({instance, target} = kit.mountSettings());

    // Opening the tab asks again; that answer fails too.
    await settle();
    flushSync();

    const alert = target.querySelector('mndw-status-notice');

    expect(alert?.textContent).toContain('Could not load the menu from the device');
    expect(buttonByText(target, 'Add group').disabled).toBe(true);
    expect(buttonByText(target, 'Add separator').disabled).toBe(true);
    expect(control('host:dashboard', 'down')?.disabled).toBe(true);

    kit.mgmtClient.getMenu.mockResolvedValue(LAYOUT);
    buttonByText(alert as HTMLElement, 'Retry').click();

    await settle();
    flushSync();

    expect(target.querySelector('mndw-status-notice')).toBeNull();
    expect(control('host:dashboard', 'down')?.disabled).toBe(false);
  });

  it('adds a group from the dialog at the end of the menu, and nothing when the dialog is cancelled', async () => {
    buttonByText(target, 'Add group').click();
    flushSync();

    expect(field().label).toBe('Title');

    buttonByText(dialog(), 'Cancel').click();

    await settle();

    expect(labels()).not.toContain('Cloud');

    buttonByText(target, 'Add group').click();
    flushSync();
    typeTitle('  Cloud  ');
    buttonByText(dialog(), 'Save').click();

    await settle();
    flushSync();

    expect(labels().at(-1)).toBe('Cloud');
    expect(announcement()).toBe('Group “Cloud” added');

    const created = kit.menu.layout?.items.find((entry) => entry.kind === 'group' && entry.title === 'Cloud');

    expect(document.activeElement).toBe(control(created?.id ?? '', 'handle'));
  });

  it('shows the reason in the dialog and keeps it open until the title is valid', () => {
    buttonByText(target, 'Add group').click();
    flushSync();
    buttonByText(dialog(), 'Save').click();
    flushSync();

    expect(field().error).toBe('Enter a title.');

    typeTitle('Cloud');

    expect(field().error).toBe('');
  });

  it('renames a group and keeps the icon it has', async () => {
    control('g-net', 'edit')?.click();
    flushSync();
    typeTitle('Net');
    buttonByText(dialog(), 'Save').click();

    await settle();
    flushSync();

    expect(labels()).toContain('Net');
    expect(kit.menu.layout?.items.find((entry) => entry.id === 'g-net')).toMatchObject({title: 'Net', icon: 'wifi'});
  });

  it('draws the icon of a group in its row and changes it from the dialog', async () => {
    const rowIcon = (): string | null | undefined =>
      target.querySelector('[data-row-id="g-net"] .menu-row--group .menu-row__main mndw-icon')?.getAttribute('name');

    expect(rowIcon()).toBe('wifi');

    control('g-net', 'edit')?.click();
    flushSync();
    pickIcon('server');
    buttonByText(dialog(), 'Save').click();

    await settle();
    flushSync();

    expect(kit.menu.layout?.items.find((entry) => entry.id === 'g-net')).toMatchObject({icon: 'server'});
    expect(rowIcon()).toBe('server');

    control('g-net', 'edit')?.click();
    flushSync();
    pickIcon(':none');
    buttonByText(dialog(), 'Save').click();

    await settle();
    flushSync();

    expect(kit.menu.layout?.items.find((entry) => entry.id === 'g-net')).not.toHaveProperty('icon');
    expect(rowIcon()).toBeUndefined();
    expect(target.querySelector('[data-row-id="g-net"] .menu-row--group .menu-row__main > .menu-icon')).not.toBeNull();
  });

  it('deletes a group at once and offers Undo in a toast that brings it back', async () => {
    control('g-net', 'delete')?.click();
    flushSync();

    await settle();

    expect(labels()).toEqual(['Dashboard', 'Entware', 'Backup']);
    // The toast says it; the list does not say it a second time, and focus goes to the named list.
    expect(announcement()).toBe('');
    expect(document.activeElement).toBe(list());

    const toast = kit.toast.toasts.find((candidate) => candidate.key === MENU_GROUP_DELETED_TOAST_KEY);

    expect(toast?.message).toBe('Group “Network” deleted');
    expect(toast?.action?.label).toBe('Undo');

    void toast?.action?.onAction();
    flushSync();

    expect(announcement()).toBe('Undone: Group “Network” deleted');

    expect(labels()).toEqual(['Dashboard', 'Entware', 'Network', 'Backup']);
    expect(kit.toast.toasts.find((candidate) => candidate.key === MENU_GROUP_DELETED_TOAST_KEY)).toBeUndefined();
  });

  it('adds a separator at the end and puts focus on it', async () => {
    buttonByText(target, 'Add separator').click();
    flushSync();

    await settle();

    const created = kit.menu.layout?.items.find((entry) => entry.kind === 'separator');

    expect(labels().at(-1)).toBe('Separator');
    expect(announcement()).toBe('Separator added');
    expect(document.activeElement).toBe(control(created?.id ?? '', 'handle'));
  });

  it('puts focus on the list after a separator is deleted', async () => {
    buttonByText(target, 'Add separator').click();
    flushSync();

    await settle();

    const created = kit.menu.layout?.items.find((entry) => entry.kind === 'separator');

    control(created?.id ?? '', 'delete')?.click();
    flushSync();

    await settle();

    expect(document.activeElement).toBe(list());
  });

  it('refuses another group or separator once the menu is full', async () => {
    void unmount(instance);
    document.body.innerHTML = '';

    const groups = Array.from(
      {length: MENU_LIMITS.maxGroups},
      (_, index): MenuLayoutV1['items'][number] => ({
        kind: 'group',
        id: `g-${index}`,
        title: `Group ${index}`,
        items: [],
      }),
    );

    await open({version: 1, items: [{kind: 'item', id: 'host:dashboard'}, ...groups]});

    const note = target.querySelector('#menu-limits-note');

    expect(buttonByText(target, 'Add group').disabled).toBe(true);
    expect(buttonByText(target, 'Add separator').disabled).toBe(false);
    expect(note?.getAttribute('role')).toBe('status');
    expect(note?.textContent).toContain(`up to ${MENU_LIMITS.maxGroups} groups`);
    expect(buttonByText(target, 'Add group').getAttribute('aria-describedby')).toBe('menu-limits-note');
    expect(buttonByText(target, 'Add separator').hasAttribute('aria-describedby')).toBe(false);
  });

  it('resets after a confirmation, and only when something is stored', async () => {
    buttonByText(target, 'Reset to default').click();
    flushSync();
    buttonByText(dialog(), 'Cancel').click();

    await settle();

    expect(kit.mgmtClient.deleteMenu).not.toHaveBeenCalled();

    buttonByText(target, 'Reset to default').click();
    flushSync();
    buttonByText(dialog(), 'Reset to default').click();

    await settle();
    flushSync();

    expect(kit.mgmtClient.deleteMenu).toHaveBeenCalledTimes(1);
    expect(labels()).not.toContain('Network');
    expect(buttonByText(target, 'Reset to default').disabled).toBe(true);
    // The button that opened the dialog is disabled now, so focus must not fall back to the page.
    expect(document.activeElement).toBe(list());
  });

  it.each([
    ['one row up', 1],
    ['several rows up', 3],
  ])(
    'drags the group made after a reset %s, with the pointer coming from its handle, also when the page works out its rows again meanwhile',
    async (_name, rowsUp) => {
      buttonByText(target, 'Reset to default').click();
      flushSync();
      buttonByText(dialog(), 'Reset to default').click();

      await settle();
      flushSync();

      buttonByText(target, 'Add group').click();
      flushSync();
      typeTitle('Cloud');
      buttonByText(dialog(), 'Save').click();

      await settle();
      // The write to the device is over too.
      await kit.menu.flush();
      flushSync();

      const id = kit.menu.layout?.items.find((entry) => entry.kind === 'group')?.id ?? '';
      const handle = control(id, 'handle') as HTMLElement;
      const rows = [...layoutReorderList(list() as HTMLElement).values()];
      const before = labels();
      const own = rows.at(-1) as DOMRect;
      // Up by `rowsUp` rows: the pointer ends in the upper half of that row.
      const goal = (rows.at(-1 - rowsUp) as DOMRect).top + 2;
      const move = (clientY: number): void => {
        handle.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 20, clientY}));
        flushSync();
      };

      handle.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 20, clientY: own.top + 10}));
      flushSync();

      // A real mouse sends many moves.
      for (let step = 1; step <= 6; step += 1) {
        move(own.top + 10 + (goal - own.top - 10) * step / 6);
      }

      // The icon library is read again (a return to the tab, a retry): the rows are the same, the drag goes on.
      await kit.menu.loadIcons();
      flushSync();

      expect(document.querySelector('.mndw-reorder-line:not([hidden])')).not.toBeNull();

      handle.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 20, clientY: goal}));
      flushSync();

      expect(labels().indexOf('Cloud')).toBe(before.indexOf('Cloud') - rowsUp);
    },
  );

  it('puts focus on the list and announces the reset before the device has answered, and undoes it meanwhile', async () => {
    let answer: () => void = () => {};

    kit.mgmtClient.deleteMenu.mockReturnValue(new Promise<void>((resolve) => (answer = resolve)));

    buttonByText(target, 'Reset to default').click();
    flushSync();
    buttonByText(dialog(), 'Reset to default').click();

    await settle();
    flushSync();

    // The request is still open.
    expect(kit.mgmtClient.deleteMenu).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(list());
    expect(announcement()).toBe('Menu reset to default');

    pressKey('z', {ctrlKey: true});

    expect(labels()).toContain('Network');
    expect(announcement()).toBe('Undone: Menu reset to default');

    answer();
  });

  describe('undo and redo keys', () => {
    beforeEach(() => {
      control('host:dashboard', 'down')?.click();
      flushSync();
    });

    it('undo with Ctrl+Z and Cmd+Z, redo with Shift, and say what was taken back', () => {
      const undo = pressKey('z', {ctrlKey: true});

      expect(undo.defaultPrevented).toBe(true);
      expect(labels().slice(0, 2)).toEqual(['Dashboard', 'Entware']);
      expect(announcement()).toBe('Undone: Dashboard moved to position 2 of 3');

      const redo = pressKey('Z', {metaKey: true, shiftKey: true});

      expect(redo.defaultPrevented).toBe(true);
      expect(labels().slice(0, 2)).toEqual(['Entware', 'Dashboard']);
      expect(announcement()).toBe('Redone: Dashboard moved to position 2 of 3');
    });

    it('takes the physical Z key when the layout is Russian, and not a Latin key from another layout', () => {
      expect(pressKey('я', {code: 'KeyZ', ctrlKey: true}).defaultPrevented).toBe(true);
      expect(labels().slice(0, 2)).toEqual(['Dashboard', 'Entware']);

      // Dvorak puts another letter on the code KeyZ: «;»; its Z key is the one that says "z".
      expect(pressKey('y', {code: 'KeyZ', ctrlKey: true}).defaultPrevented).toBe(false);
    });

    it('puts focus on the row that was moved back', async () => {
      pressKey('z', {ctrlKey: true});

      await settle();

      expect(document.activeElement).toBe(control('host:dashboard', 'handle'));
    });

    it('lets the key through when there is nothing to undo or redo', () => {
      pressKey('z', {ctrlKey: true});

      expect(pressKey('z', {ctrlKey: true}).defaultPrevented).toBe(false);
      expect(pressKey('z', {ctrlKey: true, shiftKey: true, altKey: true}).defaultPrevented).toBe(false);
    });

    it('leaves a text field its own undo', () => {
      const textField = document.createElement('input');

      target.appendChild(textField);

      expect(pressKey('z', {ctrlKey: true}, textField).defaultPrevented).toBe(false);
      expect(labels().slice(0, 2)).toEqual(['Entware', 'Dashboard']);
    });

    it('does nothing while a dialog is open', () => {
      buttonByText(target, 'Add group').click();
      flushSync();

      expect(pressKey('z', {ctrlKey: true}).defaultPrevented).toBe(false);
      expect(labels().slice(0, 2)).toEqual(['Entware', 'Dashboard']);
    });
  });
});

describe('MenuSettings icon library', () => {
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0"/></svg>';
  const ROUTER: UploadedMenuIcon = {id: '409e07ee29bf', name: 'router', svg: SVG};
  const NAS: UploadedMenuIcon = {id: '0123456789ab', name: '<b>nas</b>', svg: SVG};
  const WITH_UPLOAD: MenuLayoutV1 = {
    version: 1,
    items: [
      {kind: 'item', id: 'host:dashboard'},
      {kind: 'group', id: 'g-net', title: 'Network', icon: 'upload:409e07ee29bf', items: []},
      {kind: 'group', id: 'g-nas', title: 'Storage', icon: 'upload:409e07ee29bf', items: []},
    ],
  };

  const library = (): HTMLElement => target.querySelector('.icon-library') as HTMLElement;
  const names = (): string[] =>
    [...library().querySelectorAll('.icon-library__name')].map((name) => name.textContent ?? '');
  const uploadError = (): string =>
    library().querySelector('.icon-upload mndw-status-notice')?.textContent?.trim() ?? '';
  const svgFile = (content: string, name = 'router.svg'): File => new File([content], name, {type: 'image/svg+xml'});

  const reopen = async (stored: MenuLayoutV1 | null, icons: UploadedMenuIcon[]): Promise<void> => {
    void unmount(instance);
    document.body.innerHTML = '';

    await open(stored, icons);
  };

  it('lists the icons by name as text and draws each as a mask, never as markup', async () => {
    await reopen(WITH_UPLOAD, [ROUTER, NAS]);

    expect(library().querySelector('h3')?.textContent).toBe('Your icons (2 of 16)');
    expect(names()).toEqual(['router', '<b>nas</b>']);
    expect(library().querySelector('b')).toBeNull();
    expect(target.querySelector('svg')).toBeNull();

    const mask = library().querySelector<HTMLElement>('.menu-icon')?.style.getPropertyValue('mask-image') ?? '';

    expect(mask).toContain('data:image/svg+xml;base64,');
    // The group rows draw the same icon.
    expect(target.querySelector('[data-row-id="g-net"] .menu-icon')).not.toBeNull();
  });

  it('shows an empty library with what a file may be', () => {
    const empty = library().querySelector<HTMLElement & {heading: string; text: string}>('mndw-empty-state');

    expect(empty?.heading).toBe('No icons yet.');
    expect(empty?.text).toBe('SVG, up to 8 KB. Drawn in the menu text color.');
  });

  it('adds an uploaded icon to the list', async () => {
    kit.mgmtClient.uploadMenuIcon.mockResolvedValue({icon: ROUTER, created: true});

    await pickIconFile(library(), svgFile(SVG));

    expect(kit.mgmtClient.uploadMenuIcon).toHaveBeenCalledWith('router', SVG);
    expect(names()).toEqual(['router']);
    expect(uploadError()).toBe('');
  });

  it.each([
    [
      'the host check',
      svgFile('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      false,
      'The icon has no viewBox attribute, so it cannot be scaled.',
    ],
    [
      'the host check, a generic reason',
      svgFile('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script/></svg>'),
      false,
      'The file has parts an icon cannot use. Save it as plain SVG (for example, run it through SVGO) and try again.',
    ],
    [
      'the name rule',
      svgFile(SVG, `${'n'.repeat(65)}.svg`),
      false,
      'The file name is too long for an icon name: up to 64 characters. Rename the file and try again.',
    ],
    ['the file type', new File([SVG], 'router.png', {type: 'image/png'}), false, 'Choose an SVG file.'],
    ['the device', svgFile(SVG), true, 'The device did not accept the icon: not-xml: bad'],
  ])('says why %s refused a file', async (_by, file, asksDevice, message) => {
    kit.mgmtClient.uploadMenuIcon.mockRejectedValue(new HostApiError('not-xml: bad', 'BAD_REQUEST', undefined, 400));

    await pickIconFile(library(), file);

    expect(uploadError()).toBe(message);
    expect(kit.mgmtClient.uploadMenuIcon).toHaveBeenCalledTimes(asksDevice ? 1 : 0);
    expect(names()).toEqual([]);
  });

  it.each([
    ['a failed request', new TypeError('Failed to fetch')],
    ['a timeout', new DOMException('The operation timed out.', 'TimeoutError')],
  ])('says the device could not be reached after %s, not that it refused the icon', async (_by, error) => {
    kit.mgmtClient.uploadMenuIcon.mockRejectedValue(error);

    await pickIconFile(library(), svgFile(SVG));

    expect(uploadError()).toBe('Could not reach the device. Check the connection and try again.');
    expect(names()).toEqual([]);
  });

  it('disables the upload of a full library and says why', async () => {
    const icons = Array.from({length: 16}, (_, index) => ({...ROUTER, id: index.toString(16).padStart(12, '0')}));

    await reopen(LAYOUT, icons);

    const upload = buttonByText(library(), 'Upload icon');
    const note = upload.getAttribute('aria-describedby');

    expect(upload.disabled).toBe(true);
    expect(note).not.toBeNull();
    expect(target.querySelector(`[id="${note ?? ''}"]`)?.textContent?.trim()).toBe(
      'The library is full: delete an icon first.',
    );
  });

  it('asks first, naming the groups that lose the icon, then deletes it and draws them without one', async () => {
    await reopen(WITH_UPLOAD, [ROUTER, NAS]);

    const deleteButton = (): Control => library().querySelector('[data-icon-delete="409e07ee29bf"]') as Control;

    expect(deleteButton().getAttribute('aria-label')).toBe('Delete icon router');

    deleteButton().click();
    flushSync();

    const layer = kit.services.overlayRuntime.store.layers.find((candidate) => candidate.state !== 'closed');

    expect(layer?.shell?.title).toBe('Delete the icon “router”?');
    expect(layer?.shell?.description).toBe('Groups that use it will have no icon: Network, Storage.');

    buttonByText(dialog(), 'Cancel').click();
    await settle();

    expect(kit.mgmtClient.deleteMenuIcon).not.toHaveBeenCalled();

    deleteButton().click();
    flushSync();
    buttonByText(dialog(), 'Delete').click();
    await settle();
    flushSync();

    expect(kit.mgmtClient.deleteMenuIcon).toHaveBeenCalledWith('409e07ee29bf');
    expect(names()).toEqual(['<b>nas</b>']);
    expect(target.querySelector('[data-row-id="g-net"] .menu-icon--mask')).toBeNull();
    expect(target.querySelector('[data-row-id="g-net"] .menu-row--group .menu-row__main > .menu-icon')).not.toBeNull();
    expect(kit.menu.layout?.items[1]).toEqual({kind: 'group', id: 'g-net', title: 'Network', items: []});
    // The button that was pressed is gone: focus goes to the delete button now in its place.
    expect(document.activeElement).toBe(library().querySelector('[data-icon-delete="0123456789ab"]'));
  });

  it('offers no delete until the menu is read, since it cannot tell which groups use the icon', async () => {
    void unmount(instance);
    document.body.innerHTML = '';
    kit = createMenuKit({stored: WITH_UPLOAD, icons: [ROUTER]});

    kit.mgmtClient.getMenu.mockRejectedValue(new Error('offline'));
    await kit.menu.load();
    await kit.menu.loadIcons();

    ({instance, target} = kit.mountSettings());

    await settle();
    flushSync();

    const deleteButton = (): Control => library().querySelector('[data-icon-delete]') as Control;

    expect(kit.menu.loadState).toBe('failed');
    expect(deleteButton().disabled).toBe(true);
    expect(buttonByText(library(), 'Upload icon').disabled).toBe(false);

    kit.mgmtClient.getMenu.mockResolvedValue(WITH_UPLOAD);
    buttonByText(target, 'Retry').click();
    await settle();
    flushSync();

    expect(deleteButton().disabled).toBe(false);
  });

  it('says when no group uses the icon, and when the device could not delete it', async () => {
    await reopen(LAYOUT, [ROUTER]);

    kit.mgmtClient.deleteMenuIcon.mockRejectedValue(new HostApiError('fail', 'INTERNAL', undefined, 500));
    (library().querySelector('[data-icon-delete]') as HTMLElement).click();
    flushSync();

    expect(kit.services.overlayRuntime.store.layers.at(-1)?.shell?.description).toBe('No group uses it.');

    buttonByText(dialog(), 'Delete').click();
    await settle();
    flushSync();

    expect(names()).toEqual(['router']);
    expect(library().querySelector(':scope > mndw-status-notice')?.textContent?.trim()).toBe(
      'Could not delete the icon on the device.',
    );
  });

  it('says the library could not be read while the menu was, and offers to read it again', async () => {
    void unmount(instance);
    document.body.innerHTML = '';
    kit = createMenuKit({stored: LAYOUT});

    kit.mgmtClient.getMenuIcons.mockRejectedValue(new Error('offline'));
    await kit.menu.load();
    await kit.menu.loadIcons();

    ({instance, target} = kit.mountSettings());

    await settle();
    flushSync();

    expect(library().querySelector('mndw-status-notice')?.textContent).toContain(
      'Could not load your icons from the device.',
    );
    expect(target.textContent).not.toContain('Could not load the menu from the device.');

    kit.mgmtClient.getMenuIcons.mockResolvedValue([ROUTER]);
    buttonByText(library(), 'Retry').click();
    await settle();
    flushSync();

    expect(names()).toEqual(['router']);
  });
});
