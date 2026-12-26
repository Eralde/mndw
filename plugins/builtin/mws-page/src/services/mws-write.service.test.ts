import {signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PluginRciManager} from '@mndw/sdk';
import {type TestPluginContext, createTestPluginContext} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {MWSD_BACKEND, RCI_MANAGER} from '../tokens';
import type {MwsNode} from '../domain/mws/mws.types';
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

    expect(call).toHaveBeenCalledWith(
      'write',
      {
        as: 'json',
        body: {
          operation: 'wifi.set-power',
          nodeId: 'cid-1',
          params: {interface: 'WifiMaster0', power: 75, persist: true},
        },
      },
    );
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
    expect(queue).toHaveBeenCalledWith(
      [
        {path: 'known.host', data: {mac: '02:7d:4a:91:c3:21', name: 'Extender'}},
        {path: 'system.configuration.save'},
      ],
      undefined,
    );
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

    expect(queue).toHaveBeenCalledWith(
      [
        ...expected,
        {path: 'system.configuration.save'},
      ],
      undefined,
    );
  });

  describe('client Wi-Fi limits', () => {
    const mac = '02:7D:4A:91:C3:43';
    const A = '11111111-aaaa-4bbb-8ccc-00000000000a';
    const B = '11111111-aaaa-4bbb-8ccc-00000000000b';
    const C = '11111111-aaaa-4bbb-8ccc-00000000000c';
    const success = {status: [{status: 'message', code: '1', ident: 'Settings', message: 'updated'}]};

    function createService(): MwsWriteService {
      TestBed.configureTestingModule({providers: [
        MwsWriteService,
        {provide: MWSD_BACKEND, useValue: null},
        {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
      ]});

      return TestBed.inject(MwsWriteService);
    }

    it('puts name, IP, zone and band writes in one batch before one save, with a step name for each', async () => {
      queue.mockReturnValue(of(Array.from({length: 7}, () => success)));

      const result = await createService().setClientSettings(
        mac,
        {
          name: 'Phone',
          staticIp: '192.168.1.40',
          zone: {stored: [A], chosen: [B, C], nodes: [A, B, C]},
          bands: [
            {segment: 'Bridge0', previous: 'both', next: '0'},
            {segment: 'Bridge1', previous: '1', next: '1'},
          ],
        },
      );

      expect(queue.mock.calls[0]?.[0]).toEqual([
        {path: 'known.host', data: {mac: '02:7d:4a:91:c3:43', name: 'Phone'}},
        {path: 'ip.dhcp.host', data: {mac: '02:7d:4a:91:c3:43', ip: '192.168.1.40'}},
        {path: 'mws.zone', data: {cid: B, mac: '02:7d:4a:91:c3:43'}},
        {path: 'mws.zone', data: {cid: C, mac: '02:7d:4a:91:c3:43'}},
        {path: 'mws.zone', data: {cid: A, mac: '02:7d:4a:91:c3:43', no: true}},
        {path: 'interface', data: {name: 'Bridge0', mac: {band: {mac: '02:7d:4a:91:c3:43', band: '0'}}}},
        {path: 'system.configuration.save'},
      ]);
      expect(result.steps.map((step) => step.step)).toEqual([
        'set-name',
        'set-static-ip',
        `zone-add-${B}`,
        `zone-add-${C}`,
        `zone-delete-${A}`,
        'band-Bridge0',
        'save',
      ]);
      expect(result.ok).toBe(true);
    });

    it('sends nothing when the limits equal what is stored', async () => {
      const result = await createService().setClientSettings(
        mac,
        {
          registered: true,
          zone: {stored: [A, B], chosen: [B, A], nodes: [A, B, C]},
          bands: [{segment: 'Bridge0', previous: 'both', next: 'both'}],
        },
      );

      expect(result).toEqual({ok: true, steps: []});
      expect(queue).not.toHaveBeenCalled();
    });

    it('names the failed zone step and keeps the other steps', async () => {
      queue.mockReturnValue(of([
        {status: [{status: 'error', code: '1', ident: 'Mws', message: 'no such zone'}]},
        success,
        success,
      ]));

      const result = await createService().setClientSettings(
        mac,
        {
          registered: true,
          zone: {stored: [A, B], chosen: [A], nodes: [A, B, C]},
        },
      );

      expect(result.ok).toBe(false);
      expect(result.steps.map((step) => [step.step, step.ok])).toEqual([[`zone-delete-${B}`, false], ['save', true]]);
    });

    it.each([
      {label: 'a client with no name', changes: {registered: false}},
      {label: 'a client whose name this save clears', changes: {name: null, registered: true}},
      {label: 'an unknown registration state', changes: {}},
    ])('refuses Wi-Fi limits for $label before sending', async ({changes}) => {
      const service = createService();

      await expect(service.setClientSettings(mac, {...changes, zone: {stored: [], chosen: [A], nodes: [A, B]}}))
        .rejects.toThrow('registered');
      await expect(service.setClientSettings(
        mac,
        {
          ...changes,
          bands: [{segment: 'Bridge0', previous: 'both', next: '0'}],
        },
      )).rejects.toThrow('registered');
      expect(queue).not.toHaveBeenCalled();
    });

    it('accepts limits together with a first name, and rejects an empty node choice before sending', async () => {
      queue.mockReturnValue(of([success, success, success]));

      const service = createService();

      await service.setClientSettings(mac, {name: 'Phone', zone: {stored: [], chosen: [A], nodes: [A, B]}});

      expect(queue.mock.calls[0]?.[0]).toHaveLength(3);

      queue.mockClear();

      await expect(service.setClientSettings(mac, {registered: true, zone: {stored: [A], chosen: [], nodes: [A, B]}}))
        .rejects.toThrow('choose at least one node');
      expect(queue).not.toHaveBeenCalled();
    });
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
    expect(queue).toHaveBeenLastCalledWith(
      [
        {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '3', access: {interface: 'Bridge1'}}}},
        {path: 'system.configuration.save'},
      ],
      undefined,
    );

    await service.setAutoUpdateSchedule(null);
    expect(queue).toHaveBeenLastCalledWith(
      [
        {path: 'components.auto-update', data: {schedule: {no: true}}},
        {path: 'system.configuration.save'},
      ],
      undefined,
    );
  });

  describe('setNetworkBands', () => {
    const mac = '50:FF:20:B5:8E:09';
    const message = (code: string, text: string): unknown => {
      return {status: [{status: 'message', code, ident: 'Mws::Controller::Manager', message: text}]};
    };
    const provide = (): void => {
      TestBed.configureTestingModule({providers: [
        MwsWriteService,
        {provide: MWSD_BACKEND, useValue: null},
        {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
      ]});
    };

    it('sends clear, one disable per band and save, and reads the device message codes as success', async () => {
      queue.mockReturnValue(of([
        message('5440588', '"50:ff:20:b5:8e:09": WLAN "DEFAULT__" configuration is reset to defaults.'),
        message('5440488', '"50:ff:20:b5:8e:09": WLAN "DEFAULT__" band "0" is disabled.'),
        message('8912996', 'saving'),
      ]));
      provide();

      const result = await TestBed.inject(MwsWriteService).setNetworkBands(mac, 'DEFAULT__', [], ['0'], ['0', '1']);

      expect(queue).toHaveBeenCalledWith(
        [
          {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', no: true}},
          {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', band: '0'}},
          {path: 'system.configuration.save'},
        ],
        undefined,
      );
      expect(result.ok).toBe(true);
      expect(result.steps.map((step) => step.step)).toEqual(['clear-network-bands', 'disable-band-0', 'save']);
      expect(result.steps.map((step) => step.status[0]?.code)).toEqual(['5440588', '5440488', '8912996']);
    });

    it('sends only clear and save when every band is switched back on', async () => {
      queue.mockReturnValue(of([message('5440588', 'reset'), message('8912996', 'saving')]));
      provide();

      const result = await TestBed.inject(MwsWriteService).setNetworkBands(mac, 'Guest', ['0', '1'], [], ['0', '1']);

      expect(result.steps.map((step) => step.step)).toEqual(['clear-network-bands', 'save']);
    });

    it('names the steps after the sorted band list and still switches a network on with a stale previous band', async () => {
      queue.mockReturnValue(of([
        message('5440588', 'reset'),
        message('5440488', 'band 0'),
        message('5440488', 'band 1'),
        message('8912996', 'saving'),
      ]));
      provide();

      const service = TestBed.inject(MwsWriteService);
      const result = await service.setNetworkBands(mac, 'Guest', [], ['1', '0'], ['0', '1']);

      expect(result.steps.map((step) => step.step))
        .toEqual(['clear-network-bands', 'disable-band-0', 'disable-band-1', 'save']);

      queue.mockReturnValue(of([message('5440588', 'reset'), message('8912996', 'saving')]));

      const back = await service.setNetworkBands(mac, 'Guest', ['3'], [], ['0', '1']);

      expect(back.ok).toBe(true);
      expect(back.steps.map((step) => step.step)).toEqual(['clear-network-bands', 'save']);
    });

    it('skips the device when the disabled set did not change', async () => {
      provide();

      await expect(TestBed.inject(MwsWriteService).setNetworkBands(mac, 'Guest', ['1'], ['1'], ['0', '1']))
        .resolves.toEqual({ok: true, steps: []});
      expect(queue).not.toHaveBeenCalled();
    });

    it('rejects an invalid network or band before dispatch', async () => {
      provide();

      const service = TestBed.inject(MwsWriteService);

      await expect(service.setNetworkBands(mac, 'bad id', [], ['0'], ['0'])).rejects.toThrow('invalid wlan');
      await expect(service.setNetworkBands(mac, 'Guest', [], ['5'], ['0'])).rejects.toThrow('invalid band');
      expect(queue).not.toHaveBeenCalled();
    });

    it('marks the failed step and keeps the others when one band command fails', async () => {
      queue.mockReturnValue(of([
        message('5440588', 'reset'),
        {status: [{status: 'error', code: '1', ident: 'Mws', message: 'band rejected'}]},
        message('8912996', 'saving'),
      ]));
      provide();

      const result = await TestBed.inject(MwsWriteService).setNetworkBands(mac, 'Guest', [], ['0'], ['0', '1']);

      expect(result.ok).toBe(false);
      expect(result.steps.map((step) => step.ok)).toEqual([true, false, true]);
    });
  });

  describe('removeExtender', () => {
    const extender = {isController: false, deleted: false, mac: '50:ff:20:b5:8e:09'} satisfies Pick<
      MwsNode,
      'isController' | 'deleted' | 'mac'
    >;
    const message = (code: string, text: string): unknown => {
      return {status: [{status: 'message', code, ident: 'Mws', message: text}]};
    };
    const provide = (): void => {
      TestBed.configureTestingModule({providers: [
        MwsWriteService,
        {provide: MWSD_BACKEND, useValue: null},
        {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
      ]});
    };

    it('sends the member removal and the save in one batch and names the steps', async () => {
      queue.mockReturnValue(of([message('1', 'removed'), message('2', 'saving')]));
      provide();

      const result = await TestBed.inject(MwsWriteService).removeExtender(extender);

      expect(queue).toHaveBeenCalledWith(
        [
          {path: 'mws.member', data: {member: '50:ff:20:b5:8e:09', no: true}},
          {path: 'system.configuration.save'},
        ],
        undefined,
      );
      expect(result.ok).toBe(true);
      expect(result.steps.map((step) => step.step)).toEqual(['remove-member', 'save']);
    });

    it('names the clean-up steps and keeps a failed one visible', async () => {
      queue.mockReturnValue(of([
        message('1', 'removed'),
        {status: [{status: 'error', code: '3', ident: 'KnownHosts', message: 'no such host'}]},
        message('4', 'released'),
        message('2', 'saving'),
      ]));
      provide();

      const result = await TestBed.inject(MwsWriteService).removeExtender(
        extender,
        {forgetName: true, hasFixedIp: true},
      );

      expect(result.steps.map((step) => step.step)).toEqual(['remove-member', 'forget-name', 'release-ip', 'save']);
      expect(result.steps.map((step) => step.ok)).toEqual([true, false, true, true]);
      expect(result.ok).toBe(false);
    });

    it('refuses the controller, a node being removed and a node with no MAC before sending', async () => {
      provide();

      const service = TestBed.inject(MwsWriteService);

      await expect(service.removeExtender({...extender, isController: true})).rejects.toThrow('controller');
      await expect(service.removeExtender({...extender, deleted: true})).rejects.toThrow('already being removed');
      await expect(service.removeExtender({...extender, mac: ''})).rejects.toThrow('no MAC');
      expect(queue).not.toHaveBeenCalled();
    });
  });

  describe('rebootNode', () => {
    const refuse = (status: number, body: unknown): Response => {
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {status});
    };
    const provide = (
      reply: Response | object,
      availability: ExtraFeaturesAvailability = 'active',
    ): ReturnType<typeof vi.fn> => {
      const call = vi.fn().mockResolvedValue(reply);

      TestBed.configureTestingModule({providers: [
        MwsWriteService,
        {provide: MWSD_BACKEND, useValue: fakeBackend(call)},
        {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal(availability)}},
      ]});

      return call;
    };

    it('posts the system.reboot operation for the node, without params', async () => {
      const call = provide({ok: true, steps: [{step: 'reboot', ok: true, status: []}]});

      const result = await TestBed.inject(MwsWriteService).rebootNode('cid-1');

      expect(call).toHaveBeenCalledWith('write', {as: 'json', body: {operation: 'system.reboot', nodeId: 'cid-1'}});
      expect(result).toEqual({kind: 'started', result: {ok: true, steps: [{step: 'reboot', ok: true, status: []}]}});
    });

    it('reports an error status of the extender as a rejected reboot', async () => {
      provide({ok: false, steps: [{step: 'reboot', ok: false, status: []}]});

      const result = await TestBed.inject(MwsWriteService).rebootNode('cid-1');

      expect(result.kind).toBe('rejected');
    });

    it.each([
      {status: 409, error: 'REBOOT_IN_PROGRESS', expected: {kind: 'in-progress'}},
      {status: 502, error: 'DEVICE_UNCONFIRMED', expected: {kind: 'unconfirmed'}},
      {status: 502, error: 'DEVICE_RESPONSE_INVALID', expected: {kind: 'unconfirmed'}},
      {status: 503, error: 'PERSISTENT_SESSION_UNAVAILABLE', expected: {kind: 'session-unavailable'}},
      {status: 403, error: 'WRITE_NOT_PERMITTED', expected: {kind: 'not-permitted'}},
      {status: 502, error: 'DEVICE_WRITE_FAILED', expected: {kind: 'failed', message: 'device returned HTTP 500'}},
      {status: 400, error: 'OPERATION_REJECTED', expected: {kind: 'failed', message: 'device returned HTTP 500'}},
    ])('maps $status $error to a typed result', async ({status, error, expected}) => {
      provide(refuse(status, {error, message: 'device returned HTTP 500'}));

      await expect(TestBed.inject(MwsWriteService).rebootNode('cid-1')).resolves.toEqual(expected);
    });

    it('maps a refusal whose body is not the mwsd envelope by its status alone', async () => {
      provide(refuse(409, 'busy'));

      await expect(TestBed.inject(MwsWriteService).rebootNode('cid-1')).resolves.toEqual({kind: 'in-progress'});
    });

    it('has no message when a failure body carries none', async () => {
      provide(refuse(500, 'oops'));

      await expect(TestBed.inject(MwsWriteService).rebootNode('cid-1')).resolves.toEqual({
        kind: 'failed',
        message: null,
      });
    });

    it('throws an error that is not an HTTP answer of the backend', async () => {
      const call = vi.fn().mockRejectedValue(new TypeError('network down'));

      TestBed.configureTestingModule({providers: [
        MwsWriteService,
        {provide: MWSD_BACKEND, useValue: fakeBackend(call)},
        {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
      ]});

      await expect(TestBed.inject(MwsWriteService).rebootNode('cid-1')).rejects.toThrow('network down');
    });

    it('refuses before sending when extra features are off or there is no backend', async () => {
      const call = provide({ok: true, steps: []}, 'limited');

      await expect(TestBed.inject(MwsWriteService).rebootNode('cid-1'))
        .rejects.toThrow('mws-page extra features are unavailable');
      expect(call).not.toHaveBeenCalled();
    });

    it('refuses when there is no write backend', async () => {
      TestBed.configureTestingModule({providers: [
        MwsWriteService,
        {provide: MWSD_BACKEND, useValue: null},
        {provide: MwsDataService, useValue: {extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active')}},
      ]});

      await expect(TestBed.inject(MwsWriteService).rebootNode('cid-1'))
        .rejects.toThrow('mws-page write backend is unavailable');
    });
  });
});
