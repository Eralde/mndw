// @vitest-environment happy-dom
import {MndwSpinner, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, tick, unmount} from 'svelte';

import {createTestLocaleController} from '../../../testing/test-locale.js';
import UpdateAllDialog from './UpdateAllDialog.svelte';
import type {UpdateAllPlan, UpdateAllRow, UpdateAllSummary} from './update-all.js';

const {context, setLocale} = createTestLocaleController();

const row = (name: string, label: string, to = '1.1.0'): UpdateAllRow => ({name, label, from: '1.0.0', to});
const plan: UpdateAllPlan = {
  plain: [row('a', 'Alpha'), row('b', 'Bravo', '2.0.0')],
  review: [row('c', 'Charlie')],
};

function mountDialog(
  over: Partial<{plan: UpdateAllPlan; start: (onProgress: (row: UpdateAllRow) => void) => Promise<UpdateAllSummary>}> =
    {},
): {
  target: HTMLElement;
  close: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  onSummaryShown: ReturnType<typeof vi.fn>;
  component: ReturnType<typeof mount>;
} {
  const target = document.createElement('div');
  const close = vi.fn();
  const start = vi.fn(over.start ?? (() => Promise.resolve({updated: 0, review: [], failed: [], notStarted: 0})));
  const onSummaryShown = vi.fn();

  document.body.appendChild(target);

  const component = mount(
    UpdateAllDialog,
    {target, context, props: {plan: over.plan ?? plan, start, onSummaryShown, close}},
  );

  flushSync();

  return {target, close, start, onSummaryShown, component};
}

/** The text of the dialog's nodes in the order a person reads them: each paragraph, list item and button. */
function readingOrder(target: HTMLElement): string[] {
  return Array.from(target.querySelectorAll('p, li, mndw-button, mndw-spinner'))
    .map((node) => (node instanceof MndwSpinner ? node.label : node.textContent ?? '').replace(/\s+/g, ' ').trim());
}

const click = (target: HTMLElement, selector: string): void => {
  target.querySelector<HTMLElement>(selector)?.click();
};

describe('UpdateAllDialog', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(async () => {
    document.body.innerHTML = '';

    await setLocale('en');
  });

  it('reads: the group that updates, its rows, the group to review, its rows, then the buttons', () => {
    const {target, component} = mountDialog();

    expect(readingOrder(target)).toEqual([
      'These plugins update after this one confirmation:',
      'Alpha: 1.0.0 → 1.1.0',
      'Bravo: 1.0.0 → 2.0.0',
      'These updates need a review. Update them one at a time from the list:',
      'Charlie: 1.0.0 → 1.1.0',
      'Cancel',
      'Update 2',
    ]);

    void unmount(component);
  });

  it('says the same in Russian, with the count in the confirm button', async () => {
    await setLocale('ru');

    const {target, component} = mountDialog();

    expect(readingOrder(target)).toEqual([
      'Эти плагины обновятся после одного подтверждения:',
      'Alpha: 1.0.0 → 1.1.0',
      'Bravo: 1.0.0 → 2.0.0',
      'Эти обновления нужно проверить. Обновите их по одному из списка:',
      'Charlie: 1.0.0 → 1.1.0',
      'Отмена',
      'Обновить (2)',
    ]);

    void unmount(component);
  });

  it.each<[string, string[]]>([
    ['en', [
      'Charlie: 1.0.0 → 1.1.0',
      'Delta: 1.0.0 → 1.1.0 — the author changed',
      'Echo: 1.0.0 → 1.1.0 — adds capabilities, changes backend settings',
      'Foxtrot: 1.0.0 → 1.1.0 — adds capabilities, changes backend settings, the author changed',
      'Golf: 1.0.0 → 1.1.0 — adds capabilities, the repository key changed',
    ]],
    ['ru', [
      'Charlie: 1.0.0 → 1.1.0',
      'Delta: 1.0.0 → 1.1.0 — сменился автор',
      'Echo: 1.0.0 → 1.1.0 — добавляет возможности, меняет настройки бэкенда',
      'Foxtrot: 1.0.0 → 1.1.0 — добавляет возможности, меняет настройки бэкенда, сменился автор',
      'Golf: 1.0.0 → 1.1.0 — добавляет возможности, сменился ключ репозитория',
    ]],
  ])(
    'puts the reasons after the name in %s, as a list of the language, in the row\'s own item',
    async (locale, rows) => {
      await setLocale(locale);

      const reviewRow = (label: string, reasons?: UpdateAllRow['reasons']): UpdateAllRow => ({
        ...row(label.toLowerCase(), label),
        ...(reasons === undefined ? {} : {reasons}),
      });
      const {target, component} = mountDialog({
        plan: {
          plain: [],
          review: [
            reviewRow('Charlie'),
            reviewRow('Delta', ['author']),
            reviewRow('Echo', ['capabilities', 'backend']),
            reviewRow('Foxtrot', ['capabilities', 'backend', 'author']),
            reviewRow('Golf', ['capabilities', 'source']),
          ],
        },
      });

      const items = Array.from(target.querySelectorAll('.mndw-update-all__rows--review > li'))
        .map((item) => item.textContent?.replace(/\s+/g, ' ').trim());

      expect(items).toEqual(rows);

      void unmount(component);
    },
  );

  it('omits the review group when nothing needs a review', () => {
    const {target, component} = mountDialog({plan: {plain: plan.plain, review: []}});

    expect(target.textContent).not.toContain('need a review');
    expect(target.querySelector('.mndw-update-all__rows--review')).toBeNull();

    void unmount(component);
  });

  it('starts nothing before the confirm click, and Cancel closes without starting', () => {
    const {target, start, close, component} = mountDialog();

    expect(start).not.toHaveBeenCalled();

    click(target, '.mndw-update-all__cancel');

    expect(close).toHaveBeenCalledExactlyOnceWith('close');
    expect(start).not.toHaveBeenCalled();

    void unmount(component);
  });

  it('asks for the first focus on the first paragraph, not on a button below the list', () => {
    const {target, component} = mountDialog();
    const first = target.querySelector<HTMLElement>('[data-overlay-initial-focus]');

    expect(first).toBe(target.querySelector('p'));
    expect(first?.getAttribute('tabindex')).toBe('-1');
    expect(target.querySelector('button, mndw-button[data-overlay-initial-focus]')).toBeNull();

    void unmount(component);
  });

  it('announces each plugin as it runs, keeps the focus in the dialog, then reads the summary in order', async () => {
    let progress: (row: UpdateAllRow) => void = () => undefined;
    let finish: (summary: UpdateAllSummary) => void = () => undefined;
    const {target, onSummaryShown, component} = mountDialog({
      start: (onProgress) => {
        progress = onProgress;

        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });

    click(target, '.mndw-update-all__confirm');
    progress(plan.plain[0]);
    await tick();
    flushSync();

    const status = target.querySelector<HTMLElement>('[role="status"]');

    expect(readingOrder(target)).toEqual(['Updating “Alpha”…']);
    expect(document.activeElement).toBe(status);
    expect(target.querySelector('.mndw-update-all__confirm')).toBeNull();

    progress(plan.plain[1]);
    flushSync();

    expect(readingOrder(target)).toEqual(['Updating “Bravo”…']);
    // The same live region carries progress and summary, so a screen reader hears both.
    expect(target.querySelector('[role="status"]')).toBe(status);

    finish({
      updated: 1,
      review: [plan.review[0]],
      failed: [{row: plan.plain[1], error: 'No space left'}],
      notStarted: 2,
    });
    await vi.waitFor(() => expect(onSummaryShown).toHaveBeenCalledOnce());
    flushSync();

    expect(readingOrder(target)).toEqual([
      'Updated 1 plugin.',
      '“Charlie” needs a review after all. Open it in the list.',
      'Could not update “Bravo”: No space left',
      '2 plugins were not started.',
      'Close',
    ]);
    expect(target.querySelector('[role="status"]')).toBe(status);
    expect(target.querySelector('[role="alert"]')?.textContent).toContain('No space left');
    expect(target.querySelector('[role="alert"]')?.textContent).toContain('2 plugins were not started.');
    expect(target.querySelector('[role="status"]')?.textContent).not.toContain('No space left');
    expect(document.activeElement).toBe(target.querySelector('.mndw-update-all__close'));

    void unmount(component);
  });
});
