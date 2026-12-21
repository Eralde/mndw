import {signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PluginRciManager} from '@mndw/sdk';
import {type TestPluginContext, createTestPluginContext} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {MWSD_BACKEND, RCI_MANAGER} from '../tokens';
import {fakeBackend} from '../test-support/fake-backend';
import {type ExtraFeaturesAvailability, MwsDataService} from './mws-data.service';
import {type MwsWriteResult, MwsWriteService} from './mws-write.service';

describe('MwsWriteService', () => {
  let queue: ReturnType<typeof vi.fn>;
  let rci: PluginRciManager;
  let pluginContext: TestPluginContext | undefined;

  beforeEach(() => {
    TestBed.resetTestingModule();
    queue = vi.fn();
    pluginContext = createTestPluginContext({device: {rci: {queue: queue as never}}});
    rci = pluginContext.context.device.rci;
    TestBed.configureTestingModule({providers: [
      {provide: RCI_MANAGER, useValue: rci},
    ]});
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    pluginContext?.unmount();
    pluginContext = undefined;
  });

  it('calls the declared write route with typed set-power parameters', async () => {
    const call = vi.fn().mockResolvedValue({
      ok: false,
      steps: [{step: 'set-power', ok: true, status: []}, {step: 'save', ok: false, status: []}],
    });
    const backend = fakeBackend(call);

    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: backend},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
    ]});

    const result = await TestBed.inject(MwsWriteService).setPower('cid-1', 'WifiMaster0', 75, true);

    expect(call).toHaveBeenCalledWith('write', {
      as: 'json',
      body: {
        operation: 'wifi.set-power',
        nodeId: 'cid-1',
        params: {interface: 'WifiMaster0', power: 75, persist: true},
      },
    });
    expect(result.ok).toBe(false);
    expect(result.steps[1]?.step).toBe('save');
  });

  it.each(
    [
      'checking',
      'starting',
      'unavailable',
      'limited',
      'blocked',
      'incompatible',
    ] as const,
  )('rejects %s availability before dispatch', async (availability) => {
    const call = vi.fn();
    const backend = fakeBackend(call);

    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: backend},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal(availability)}},
    ]});

    await expect(TestBed.inject(MwsWriteService).setPower('cid-1', 'WifiMaster0', 75, true))
      .rejects.toThrow('mws-page extra features are unavailable');
    expect(call).not.toHaveBeenCalled();
  });

  it('allows a dispatched write to settle after availability changes', async () => {
    const availability = signal<ExtraFeaturesAvailability>('active');
    let resolveResponse = (_response: MwsWriteResult): void => {};
    const pending = new Promise<MwsWriteResult>((resolve) => {
      resolveResponse = resolve;
    });
    const callMock = vi.fn(() => pending);
    const backend = fakeBackend(callMock);

    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: backend},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: availability}},
    ]});

    const call = TestBed.inject(MwsWriteService).setPower('cid-1', 'WifiMaster0', 75, true);

    availability.set('limited');
    resolveResponse({ok: true, steps: []});

    await expect(call).resolves.toEqual({ok: true, steps: []});
  });

  it('sends direct-RCI configuration writes without using the backend', async () => {
    queue.mockReturnValue(of([
      {status: [{status: 'message', code: '1', ident: 'KnownHosts', message: 'updated'}]},
      {status: [{status: 'message', code: '2', ident: 'StartupConfig', message: 'saved'}]},
    ]));

    const call = vi.fn();
    const backend = fakeBackend(call);

    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: backend},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
    ]});

    const result = await TestBed.inject(MwsWriteService).setName('02:7D:4A:91:C3:21', 'Extender');

    expect(result.ok).toBe(true);
    expect(queue).toHaveBeenCalledWith([
      {path: 'known.host', data: {mac: '02:7d:4a:91:c3:21', name: 'Extender'}},
      {path: 'system.configuration.save'},
    ], undefined);
    expect(call).not.toHaveBeenCalled();
  });

  it('normalizes a direct-RCI device error into a failed write result', async () => {
    queue.mockReturnValue(of([
      {status: [{status: 'error', code: '4', ident: 'KnownHosts', message: 'name rejected'}]},
      {status: [{status: 'message', code: '2', ident: 'StartupConfig', message: 'saved'}]},
    ]));

    const call = vi.fn();
    const backend = fakeBackend(call);

    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: backend},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
    ]});

    const result = await TestBed.inject(MwsWriteService).setStaticIP('02:7d:4a:91:c3:21', '192.168.1.100');

    expect(result.ok).toBe(false);
    expect(result.steps[0]?.status[0]?.message).toBe('name rejected');
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'name only',
      mac: '02:7D:4A:91:C3:43',
      changes: {name: 'Phone Home'},
      expected: [{path: 'known.host', data: {mac: '02:7d:4a:91:c3:43', name: 'Phone Home'}}],
    },
    {
      label: 'IP only',
      mac: '02:7d:4a:91:c3:43',
      changes: {staticIp: '192.168.1.40'},
      expected: [{path: 'ip.dhcp.host', data: {mac: '02:7d:4a:91:c3:43', ip: '192.168.1.40'}}],
    },
    {
      label: 'name and IP',
      mac: '02:7d:4a:91:c3:43',
      changes: {name: 'Phone Home', staticIp: '192.168.1.40'},
      expected: [
        {path: 'known.host', data: {mac: '02:7d:4a:91:c3:43', name: 'Phone Home'}},
        {path: 'ip.dhcp.host', data: {mac: '02:7d:4a:91:c3:43', ip: '192.168.1.40'}},
      ],
    },
    {
      label: 'clearing the IP',
      mac: '02:7d:4a:91:c3:43',
      changes: {staticIp: null},
      expected: [{path: 'ip.dhcp.host', data: {mac: '02:7d:4a:91:c3:43', no: true}}],
    },
    {
      label: 'clearing the name',
      mac: '02:7d:4a:91:c3:43',
      changes: {name: null},
      expected: [{path: 'known.host', data: {mac: '02:7d:4a:91:c3:43', no: true}}],
    },
  ])('sends exactly the $label client settings queries with one save', async ({changes, expected, mac}) => {
    const success = {status: [{status: 'message', code: '1', ident: 'Settings', message: 'updated'}]};

    queue.mockReturnValue(of([...expected.map(() => success), success]));

    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: null},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
    ]});

    await TestBed.inject(MwsWriteService).setClientSettings(mac, changes);

    expect(queue).toHaveBeenCalledWith([
      ...expected,
      {path: 'system.configuration.save'},
    ], undefined);
  });

  it('rejects invalid client names and IPv4 syntax before dispatch', async () => {
    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: null},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
    ]});

    const service = TestBed.inject(MwsWriteService);

    await expect(service.setClientSettings('02:7d:4a:91:c3:43', {name: 'x'.repeat(65)})).rejects.toThrow();
    await expect(service.setClientSettings('02:7d:4a:91:c3:43', {staticIp: '999.999.999.999'})).rejects.toThrow();
    expect(queue).not.toHaveBeenCalled();
  });

  it('sends port and automatic-update settings through direct RCI', async () => {
    queue.mockReturnValue(of([
      {
        mws: {
          member: {
            port: {
              access: {
                status: [{
                  status: 'message',
                  code: '5376052',
                  ident: 'Mws::Controller::Manager',
                  message: 'attached',
                }],
              },
            },
          },
        },
      },
      {
        system: {
          configuration: {
            save: {
              status: [{
                status: 'message',
                code: '8912996',
                ident: 'Core::System::StartupConfig',
                message: 'saving',
              }],
            },
          },
        },
      },
    ]));
    TestBed.configureTestingModule({providers: [
      MwsWriteService,
      {provide: MWSD_BACKEND, useValue: null},
      {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
    ]});

    const service = TestBed.inject(MwsWriteService);

    const portResult = await service.setPortRole('02:7d:4a:91:c3:21', '3', 'primary', {segment: 'Bridge1'});

    expect(portResult.ok).toBe(true);
    expect(queue).toHaveBeenLastCalledWith([
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '3', access: {interface: 'Bridge1'}}}},
      {path: 'system.configuration.save'},
    ], undefined);

    await service.setAutoUpdateSchedule(null);
    expect(queue).toHaveBeenLastCalledWith([
      {path: 'components.auto-update', data: {schedule: {no: true}}},
      {path: 'system.configuration.save'},
    ], undefined);
  });
});
