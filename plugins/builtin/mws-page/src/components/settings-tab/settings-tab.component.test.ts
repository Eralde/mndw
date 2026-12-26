import '@angular/compiler';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {MwsApiService, type SystemSettings} from '../../api/mws-api.service';
import {TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import tabTemplate from './settings-tab.component.html?raw';
import tabStyles from './settings-tab.component.scss?raw';
import {SettingsTabComponent} from './settings-tab.component';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';

const settings: SystemSettings = {
  backhaulEnabled: true,
  autoApShutdownEnabled: false,
  autoUpdateEnabled: true,
  autoUpdateSchedule: 'night',
  schedules: {
    night: {
      description: 'Nightly',
      action: [{action: 'start', min: '00', hour: '01', dow: '*'}, {action: 'stop', min: '00', hour: '05', dow: '*'}],
    },
    weekend: {description: 'Nightly', action: []},
  },
};

const ok = (): MwsWriteResult => ({ok: true, steps: []});

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (element === null) {
    throw new Error(`missing element: ${selector}`);
  }

  return element;
}

async function settle(fixture: ComponentFixture<SettingsTabComponent>): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  fixture.detectChanges();
}

describe('SettingsTabComponent', () => {
  let api: {showSystemSettings: ReturnType<typeof vi.fn>};
  let write: {
    setBackhaul: ReturnType<typeof vi.fn>;
    setAutoApShutdown: ReturnType<typeof vi.fn>;
    setAutoUpdate: ReturnType<typeof vi.fn>;
    setAutoUpdateSchedule: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    TestBed.resetTestingModule();

    api = {showSystemSettings: vi.fn(() => of(settings))};
    write = {
      setBackhaul: vi.fn(() => Promise.resolve(ok())),
      setAutoApShutdown: vi.fn(() => Promise.resolve(ok())),
      setAutoUpdate: vi.fn(() => Promise.resolve(ok())),
      setAutoUpdateSchedule: vi.fn(() => Promise.resolve(ok())),
    };

    await resolveComponentResources((url: string) => {
      if (url.endsWith('settings-tab.component.html')) {
        return Promise.resolve(tabTemplate);
      }

      if (url.endsWith('settings-tab.component.scss')) {
        return Promise.resolve(tabStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [SettingsTabComponent],
      providers: [
        {provide: MwsApiService, useValue: api},
        {provide: MwsWriteService, useValue: write},
        {provide: TRANSLATOR, useValue: createTestI18n(enCatalog)},
      ],
    }).compileComponents();
  });

  afterEach(() => TestBed.resetTestingModule());

  it('loads toggles and preserves duplicate-description schedule IDs', async () => {
    const fixture = TestBed.createComponent(SettingsTabComponent);

    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(api.showSystemSettings).toHaveBeenCalledOnce();

    const backhaulSwitch = requiredElement<HTMLElement & {checked: boolean}>(
      fixture.nativeElement,
      'mndw-switch[data-field="backhaul"]',
    );

    expect(backhaulSwitch.checked).toBe(true);

    for (
      const [field, titleId, descriptionId] of [
        ['backhaul', 'setting-backhaul-title', 'setting-backhaul-description'],
        ['auto-ap-shutdown', 'setting-auto-ap-shutdown-title', 'setting-auto-ap-shutdown-description'],
        ['auto-update', 'setting-auto-update-title', 'setting-auto-update-description'],
      ]
    ) {
      const control = requiredElement<HTMLElement>(fixture.nativeElement, `mndw-switch[data-field="${field}"]`);
      const title = requiredElement<HTMLElement>(fixture.nativeElement, `#${titleId}`);
      const description = requiredElement<HTMLElement>(fixture.nativeElement, `#${descriptionId}`);

      expect(control.getAttribute('aria-label')).toBe(title.textContent?.trim());
      expect(title.tagName.toLowerCase()).toBe('h2');
      expect(title.textContent?.trim()).not.toBe('');
      expect(control.getAttribute('aria-describedby')).toBe(descriptionId);
      expect(description.textContent?.trim()).not.toBe('');
    }

    expect(fixture.nativeElement.querySelector('mndw-field[data-field="schedule-field"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('mndw-field:not([data-field="schedule-field"]) mndw-switch')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('[data-field="auto-update-schedule"] mndw-option')).toHaveLength(3);

    const scheduleField = requiredElement<HTMLElement & {hint: string}>(
      fixture.nativeElement,
      'mndw-field[data-field="schedule-field"]',
    );

    expect(scheduleField.hint).toBe('Start at 01:00 (every day), Stop at 05:00 (every day)');
    expect(scheduleField.textContent).toContain('Schedule');
  });

  it('keeps the schedule disabled when automatic updates are off', async () => {
    api.showSystemSettings.mockReturnValue(of({...settings, autoUpdateEnabled: false}));

    const fixture = TestBed.createComponent(SettingsTabComponent);

    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const schedule = requiredElement<HTMLElement & {disabled: boolean}>(
      fixture.nativeElement,
      'mndw-select[data-field="auto-update-schedule"]',
    );

    expect(schedule.disabled).toBe(true);
  });

  it('writes toggles and Always on clears schedule', async () => {
    const fixture = TestBed.createComponent(SettingsTabComponent);

    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const backhaul = requiredElement<HTMLElement & {checked: boolean}>(
      fixture.nativeElement,
      'mndw-switch[data-field="backhaul"]',
    );

    backhaul.checked = false;

    backhaul.dispatchEvent(new Event('change', {bubbles: true}));

    const schedule = requiredElement<HTMLElement & {value: string}>(
      fixture.nativeElement,
      'mndw-select[data-field="auto-update-schedule"]',
    );

    schedule.value = '';

    schedule.dispatchEvent(new Event('change', {bubbles: true}));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(write.setBackhaul).toHaveBeenCalledWith(false);
    expect(write.setAutoUpdateSchedule).toHaveBeenCalledWith(null);
    expect(fixture.nativeElement.querySelector('[data-save-success]')).not.toBeNull();
  });

  it('shows a failed save', async () => {
    write.setAutoUpdate.mockRejectedValue(new Error('rejected'));

    const fixture = TestBed.createComponent(SettingsTabComponent);

    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const autoUpdate = requiredElement<HTMLElement & {checked: boolean}>(
      fixture.nativeElement,
      'mndw-switch[data-field="auto-update"]',
    );

    autoUpdate.checked = false;

    autoUpdate.dispatchEvent(new Event('change', {bubbles: true}));
    await Promise.resolve();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-save-error]')?.textContent).toContain('rejected');
  });

  it('rolls a rejected backhaul click back to the checked model value', async () => {
    write.setBackhaul.mockRejectedValue(new Error('backhaul rejected'));

    const fixture = TestBed.createComponent(SettingsTabComponent);

    fixture.detectChanges();
    await settle(fixture);

    const backhaul = requiredElement<HTMLElement & {checked: boolean}>(
      fixture.nativeElement,
      'mndw-switch[data-field="backhaul"]',
    );

    expect(backhaul.checked).toBe(true);

    backhaul.click();
    await settle(fixture);

    expect(write.setBackhaul).toHaveBeenCalledWith(false);
    expect(backhaul.checked).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-save-error]')?.textContent).toContain('backhaul rejected');
  });

  it('rolls an ok:false auto-update click back and shows the write error', async () => {
    write.setAutoUpdate.mockResolvedValue(
      {
        ok: false,
        steps: [{
          step: 'set-auto-update',
          ok: false,
          status: [{status: 'error', code: '1', ident: 'auto-update', message: 'router rejected'}],
        }],
      } satisfies MwsWriteResult,
    );

    const fixture = TestBed.createComponent(SettingsTabComponent);

    fixture.detectChanges();
    await settle(fixture);

    const autoUpdate = requiredElement<HTMLElement & {checked: boolean}>(
      fixture.nativeElement,
      'mndw-switch[data-field="auto-update"]',
    );

    expect(autoUpdate.checked).toBe(true);

    autoUpdate.click();
    await settle(fixture);

    expect(write.setAutoUpdate).toHaveBeenCalledWith(false);
    expect(autoUpdate.checked).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-save-error]')?.textContent).toContain('router rejected');
  });

  it('keeps a successful auto AP shutdown click toggled', async () => {
    const fixture = TestBed.createComponent(SettingsTabComponent);

    fixture.detectChanges();
    await settle(fixture);

    const autoApShutdown = requiredElement<HTMLElement & {checked: boolean}>(
      fixture.nativeElement,
      'mndw-switch[data-field="auto-ap-shutdown"]',
    );

    expect(autoApShutdown.checked).toBe(false);

    autoApShutdown.click();
    await settle(fixture);

    expect(write.setAutoApShutdown).toHaveBeenCalledWith(true);
    expect(autoApShutdown.checked).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-save-success]')?.textContent).toContain('Settings saved');
  });

  it('restores the schedule select value after a rejected change', async () => {
    write.setAutoUpdateSchedule.mockRejectedValue(new Error('schedule rejected'));

    const fixture = TestBed.createComponent(SettingsTabComponent);
    const host = fixture.nativeElement as HTMLElement;

    document.body.appendChild(host);
    fixture.detectChanges();
    await settle(fixture);

    const schedule = requiredElement<
      HTMLElement & {value: string; shadowRoot: ShadowRoot; updateComplete: Promise<unknown>}
    >(
      fixture.nativeElement,
      'mndw-select[data-field="auto-update-schedule"]',
    );

    expect(schedule.value).toBe('night');

    requiredElement<HTMLElement>(schedule.shadowRoot, '[part="trigger"]').click();
    await schedule.updateComplete;

    const panel = requiredElement<HTMLElement & {renderRoot: ShadowRoot; updateComplete: Promise<unknown>}>(
      document,
      'mndw-select-panel',
    );

    await panel.updateComplete;

    const weekendOption = panel.renderRoot.querySelectorAll<HTMLElement>('[part="option"]')[2];

    weekendOption?.click();
    await settle(fixture);

    expect(write.setAutoUpdateSchedule).toHaveBeenCalledWith('weekend');
    expect(schedule.value).toBe('night');
    expect(fixture.nativeElement.querySelector('[data-save-error]')?.textContent).toContain('schedule rejected');

    host.remove();
  });
});
