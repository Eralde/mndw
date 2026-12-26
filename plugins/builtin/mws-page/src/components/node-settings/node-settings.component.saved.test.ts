import '@angular/compiler';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {type NodeEditState, NodeSettingsStore} from '../../services/node-settings.store';
import {TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import settingsTemplate from './node-settings.component.html?raw';
import settingsStyles from './node-settings.component.scss?raw';
import {NodeSettingsComponent} from './node-settings.component';

const okResult = (): MwsWriteResult => ({ok: true, steps: []});
const failedResult = (): MwsWriteResult => ({
  ok: false,
  steps: [{step: 'set-name', ok: false, status: [{status: 'error', code: '1', ident: 'Known', message: 'Rejected'}]}],
});

const node: MwsNode = {
  id: 'node-1',
  cid: 'cid-1',
  name: 'My Extender',
  model: 'Buddy 6',
  ip: '192.168.1.20',
  mac: '02:7d:4a:91:c3:21',
  isController: false,
  isOnline: true,
  fw: '5.2',
  fwAvailable: null,
  system: null,
  backhaul: null,
  parent: null,
  children: [],
  clients: [],
  dualBand: false,
  hwId: 'KN-3411',
  ports: [],
  fwUpdateAvailable: false,
  fwUpdateSandboxes: [{version: '5.3', name: 'stable'}],
  wirelessBands: ['2.4'],
  deviceErrors: [],
  deleted: false,
  capabilities: {},
  hasModem: false,
};

const state: NodeEditState = {staticIpEnabled: false, staticIp: null, updateChannel: null, portRoles: []};

describe('NodeSettingsComponent saved output', () => {
  let setName: ReturnType<typeof vi.fn>;
  let setUpdateChannel: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    setName = vi.fn(() => Promise.resolve(okResult()));
    setUpdateChannel = vi.fn(() => Promise.resolve(okResult()));

    await resolveComponentResources((url: string) => {
      if (url.endsWith('node-settings.component.html')) {
        return Promise.resolve(settingsTemplate);
      }

      if (url.endsWith('node-settings.component.scss')) {
        return Promise.resolve(settingsStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [NodeSettingsComponent],
      providers: [
        NodeSettingsStore,
        {provide: MwsWriteService, useValue: {setName, setUpdateChannel}},
        {provide: TRANSLATOR, useValue: createTestI18n(enCatalog)},
      ],
    }).compileComponents();
  });

  afterEach(() => TestBed.resetTestingModule());

  function render(): ReturnType<typeof TestBed.createComponent<NodeSettingsComponent>> {
    TestBed.inject(NodeSettingsStore).initialize(node.name, state, [{id: 'Bridge0', label: 'LAN'}]);

    const fixture = TestBed.createComponent(NodeSettingsComponent);

    fixture.componentRef.setInput('node', node);
    fixture.detectChanges();

    return fixture;
  }

  function type(fixture: ReturnType<typeof render>, field: string, value: string, event: string): void {
    const control = fixture.nativeElement.querySelector(`[data-field="${field}"]`) as HTMLElement & {value: string};

    control.value = value;

    control.dispatchEvent(new Event(event, {bubbles: true}));
    fixture.detectChanges();
  }

  async function save(fixture: ReturnType<typeof render>): Promise<void> {
    fixture.componentInstance.saveChanges();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  it('tells that settings were written after a successful save', async () => {
    const saved = vi.fn();
    const fixture = render();

    fixture.componentInstance.saved.subscribe(saved);
    type(fixture, 'name', 'Renamed', 'input');
    await save(fixture);

    expect(setName).toHaveBeenCalledOnce();
    expect(saved).toHaveBeenCalledOnce();
  });

  it('tells it once when two fields were saved together', async () => {
    const saved = vi.fn();
    const fixture = render();

    fixture.componentInstance.saved.subscribe(saved);
    type(fixture, 'name', 'Renamed', 'input');
    type(fixture, 'update-channel', 'stable', 'change');
    await save(fixture);

    expect(setName).toHaveBeenCalledOnce();
    expect(setUpdateChannel).toHaveBeenCalledOnce();
    expect(saved).toHaveBeenCalledOnce();
  });

  it('tells it when only some of the fields were saved', async () => {
    const saved = vi.fn();

    setName.mockResolvedValue(failedResult());

    const fixture = render();

    fixture.componentInstance.saved.subscribe(saved);
    type(fixture, 'name', 'Renamed', 'input');
    type(fixture, 'update-channel', 'stable', 'change');
    await save(fixture);

    expect(saved).toHaveBeenCalledOnce();
  });

  it('tells it when the command applied but the flash save failed', async () => {
    const saved = vi.fn();

    setName.mockResolvedValue({
      ok: false,
      steps: [
        {step: 'set-name', ok: true, status: []},
        {step: 'save', ok: false, status: [{status: 'error', code: '1', ident: 'Save', message: 'Commit rejected'}]},
      ],
    });

    const fixture = render();

    fixture.componentInstance.saved.subscribe(saved);
    type(fixture, 'name', 'Renamed', 'input');
    await save(fixture);

    expect(saved).toHaveBeenCalledOnce();
  });

  it('stays quiet when every save failed', async () => {
    const saved = vi.fn();

    setName.mockResolvedValue(failedResult());

    const fixture = render();

    fixture.componentInstance.saved.subscribe(saved);
    type(fixture, 'name', 'Renamed', 'input');
    await save(fixture);

    expect(saved).not.toHaveBeenCalled();
  });

  it('stays quiet when nothing changed', async () => {
    const saved = vi.fn();
    const fixture = render();

    fixture.componentInstance.saved.subscribe(saved);
    await save(fixture);

    expect(setName).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
  });
});
