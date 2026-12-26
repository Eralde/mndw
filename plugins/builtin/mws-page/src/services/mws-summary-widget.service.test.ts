import {TestBed} from '@angular/core/testing';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MwsApiService, type MwsMemberResult} from '../api/mws-api.service';
import {normalizeDeviceHosts, normalizeMembers} from '../api/normalize';
import type {DeviceHostRecord} from '../api/rci.types';
import {loadFixture} from '../fixtures/load';
import {
  MWS_WIDGET_HAS_COMPONENT,
  MWS_WIDGET_POLL_INTERVAL_MS,
  MwsSummaryWidgetService,
} from './mws-summary-widget.service';

const members = normalizeMembers(loadFixture('show-mws-member.json'));
const clients = normalizeDeviceHosts(loadFixture('show-device-list.json'));

function goodApi(): {
  readonly showMwsMember: ReturnType<typeof vi.fn>;
  readonly showDeviceList: ReturnType<typeof vi.fn>;
} {
  return {
    showMwsMember: vi.fn(() => of<MwsMemberResult>({kind: 'ok', members})),
    showDeviceList: vi.fn(() => of<DeviceHostRecord[]>(clients)),
  };
}

describe('MwsSummaryWidgetService', () => {
  let hiddenDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();

    hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();

    if (hiddenDescriptor !== undefined) {
      Object.defineProperty(document, 'hidden', hiddenDescriptor);
    } else {
      Reflect.deleteProperty(document, 'hidden');
    }
  });

  it('polls the two normalized RCI sources every fifteen seconds and refreshes when visible', async () => {
    const api = goodApi();

    TestBed.configureTestingModule({
      providers: [
        MwsSummaryWidgetService,
        {provide: MwsApiService, useValue: api as unknown as MwsApiService},
        {provide: MWS_WIDGET_HAS_COMPONENT, useValue: true},
      ],
    });

    const service = TestBed.inject(MwsSummaryWidgetService);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.showMwsMember).toHaveBeenCalledOnce();
    expect(api.showDeviceList).toHaveBeenCalledOnce();

    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    await vi.advanceTimersByTimeAsync(MWS_WIDGET_POLL_INTERVAL_MS * 3);
    expect(api.showMwsMember).toHaveBeenCalledOnce();

    Object.defineProperty(document, 'hidden', {configurable: true, value: false});
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.showMwsMember).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(MWS_WIDGET_POLL_INTERVAL_MS);
    expect(api.showMwsMember).toHaveBeenCalledTimes(3);
  });

  it('does not request RCI when the controller has no MWS component', async () => {
    const api = goodApi();

    TestBed.configureTestingModule({
      providers: [
        MwsSummaryWidgetService,
        {provide: MwsApiService, useValue: api as unknown as MwsApiService},
        {provide: MWS_WIDGET_HAS_COMPONENT, useValue: false},
      ],
    });

    const service = TestBed.inject(MwsSummaryWidgetService);

    service.start();
    await vi.advanceTimersByTimeAsync(MWS_WIDGET_POLL_INTERVAL_MS * 2);

    expect(service.state()).toEqual({kind: 'empty'});
    expect(api.showMwsMember).not.toHaveBeenCalled();
    expect(api.showDeviceList).not.toHaveBeenCalled();
  });
});
