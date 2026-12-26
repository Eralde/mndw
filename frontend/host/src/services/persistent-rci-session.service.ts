import {persistentFailureCategories} from './rci-session-status-categories.js';
import {CSRF_HEADERS} from './csrf.js';
import {fetchWithDeadline} from './pristine-fetch.js';
import type {SessionGuard} from './session-expiry.js';

export type PersistentStoreState = 'ok' | 'empty' | 'disabled' | 'decrypt-failed';
export type PersistentAuthMode = 'token' | 'none' | 'unknown';
export type PersistentSupport = 'supported' | 'invalid' | 'unsupported' | 'unknown' | 'needs-token';
export type PersistentSessionState = 'offline' | 'establishing' | 'live' | 'dead';
export type PersistentEligibilityReason = 'certificate-invalid' | 'no-auth-token' | 'missing-fqdn';
export type PersistentFailureCategory = (typeof persistentFailureCategories)[number];
export type DeviceModeState = 'router' | 'other' | 'unknown';
export type MwsComponentState = 'present' | 'missing' | 'unknown';

/**
 * Whether the device can be an MWS controller: `show system mode` → `active` is "router" (`mode`), and the firmware
 * has the `mws` component (`show version` → `ndw.components`). `unknown` means mndwd has not read it yet.
 */
export interface PersistentDeviceFacts {
  mode: DeviceModeState;
  active?: string;
  selected?: string;
  mwsComponent: MwsComponentState;
}

export interface PersistentRciCapability {
  store: {state: PersistentStoreState};
  controller: {support: PersistentSupport; auth: PersistentAuthMode; enabled: boolean; lastCheckedAt?: string};
  extenders: Array<{
    identity: string;
    name: string;
    eligible: boolean;
    reason?: PersistentEligibilityReason;
    state?: PersistentSessionState;
    lastError?: PersistentFailureCategory;
    lastHeartbeatAt?: string;
  }>;
  stale: boolean;
  lastEnumerationError?: PersistentFailureCategory;
  lastEnumerationErrorAt?: string;
  /** Absent only from an mndwd without the device-fact store; then nothing is restricted. */
  device?: PersistentDeviceFacts;
}

const DEVICE_MODE_STATES: readonly DeviceModeState[] = ['router', 'other', 'unknown'];
const MWS_COMPONENT_STATES: readonly MwsComponentState[] = ['present', 'missing', 'unknown'];

export interface ControllerTestResult {
  result: 'valid' | 'invalid-token' | 'unsupported-firmware' | 'unreachable';
}

export class PersistentRciSessionError extends Error {
  public readonly code: string;
  public readonly status: number;

  constructor(code: string, status: number) {
    super(code);

    this.name = 'PersistentRciSessionError';
    this.code = code;
    this.status = status;
  }
}

const BASE_URL = '/api/mndw/rci-session';
const sessionStates = ['offline', 'establishing', 'live', 'dead'] as const;
const eligibilityReasons = ['certificate-invalid', 'no-auth-token', 'missing-fqdn'] as const;
const authModes = ['token', 'none', 'unknown'] as const;
const supports = ['supported', 'invalid', 'unsupported', 'unknown', 'needs-token'] as const;
const storeStates = ['ok', 'empty', 'disabled', 'decrypt-failed'] as const;

export class PersistentRciSessionService {
  private readonly sessionGuard: SessionGuard | undefined;
  private readonly onDeviceFactsChanged: (() => void) | undefined;
  private lastDeviceFacts: string | undefined;

  /**
   * `onDeviceFactsChanged` runs when a capability report's device facts differ from the previous report's, the first
   * report included. The daemon may learn them while answering: the plugin list it gave earlier can then be stale.
   */
  constructor(sessionGuard?: SessionGuard, onDeviceFactsChanged?: () => void) {
    this.sessionGuard = sessionGuard;
    this.onDeviceFactsChanged = onDeviceFactsChanged;
  }

  public async getCapability(): Promise<PersistentRciCapability> {
    const payload = await this.read<unknown>(
      await this.request(
        `${BASE_URL}/capability`,
        {
          headers: {...CSRF_HEADERS},
        },
      ),
    );
    const capability = this.parseCapability(payload);

    this.noteDeviceFacts(capability.device);

    return capability;
  }

  public async testController(token: string): Promise<ControllerTestResult> {
    return await this.read<ControllerTestResult>(await this.post('/controller/test', {token}));
  }

  /** Asks the daemon to test the token it already stores. No token is sent or returned. */
  public async recheckController(): Promise<ControllerTestResult> {
    return await this.read<ControllerTestResult>(
      await this.request(
        `${BASE_URL}/controller/recheck`,
        {
          method: 'POST',
          headers: {...CSRF_HEADERS},
        },
      ),
    );
  }

  public async saveController(token: string): Promise<ControllerTestResult> {
    return await this.read<ControllerTestResult>(await this.post('/controller', {token}));
  }

  public async clearController(): Promise<void> {
    await this.read(
      await this.request(
        `${BASE_URL}/controller`,
        {
          method: 'DELETE',
          headers: {...CSRF_HEADERS},
        },
      ),
    );
  }

  public async setEnabled(enabled: boolean): Promise<void> {
    await this.read(
      await this.request(
        `${BASE_URL}/enabled`,
        {
          method: 'PUT',
          headers: {'Content-Type': 'application/json', ...CSRF_HEADERS},
          body: JSON.stringify({enabled}),
        },
      ),
    );
  }

  private noteDeviceFacts(device: PersistentDeviceFacts | undefined): void {
    if (device === undefined) {
      return;
    }

    const facts = JSON.stringify([device.mode, device.active, device.selected, device.mwsComponent]);

    if (facts === this.lastDeviceFacts) {
      return;
    }

    this.lastDeviceFacts = facts;

    this.onDeviceFactsChanged?.();
  }

  private async request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const reportUnauthorized = this.sessionGuard?.();
    const response = await fetchWithDeadline(input, init);

    if (response.status === 401) {
      reportUnauthorized?.();
    }

    return response;
  }

  private async post(path: string, body: unknown): Promise<Response> {
    return await this.request(
      `${BASE_URL}${path}`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json', ...CSRF_HEADERS},
        body: JSON.stringify(body),
      },
    );
  }

  private async read<T = unknown>(response: Response): Promise<T> {
    const text = await response.text();
    let payload: unknown;

    try {
      payload = text === '' ? undefined : JSON.parse(text);
    } catch {
      throw new PersistentRciSessionError('MALFORMED_RESPONSE', response.status);
    }

    if (!response.ok) {
      const code = this.errorCode(payload) ?? `HTTP_${response.status}`;

      throw new PersistentRciSessionError(code, response.status);
    }

    return payload as T;
  }

  private parseCapability(payload: unknown): PersistentRciCapability {
    if (
      !this.isRecord(payload) || !this.isRecord(payload.store) || !this.isRecord(payload.controller)
      || !Array.isArray(payload.extenders) || typeof payload.stale !== 'boolean'
      || !this.isStoreState(payload.store.state) || !this.isSupport(payload.controller.support)
      || !this.isAuthMode(payload.controller.auth) || typeof payload.controller.enabled !== 'boolean'
    ) {
      throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
    }

    const controller: PersistentRciCapability['controller'] = {
      support: payload.controller.support,
      auth: payload.controller.auth,
      enabled: payload.controller.enabled,
    };

    if (payload.controller.lastCheckedAt !== undefined) {
      if (typeof payload.controller.lastCheckedAt !== 'string') {
        throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
      }

      controller.lastCheckedAt = payload.controller.lastCheckedAt;
    }

    const extenders = payload.extenders.map((value) => this.parseExtender(value));
    const result: PersistentRciCapability = {
      store: {state: payload.store.state},
      controller,
      extenders,
      stale: payload.stale,
    };

    if (payload.lastEnumerationError !== undefined) {
      if (!this.isFailureCategory(payload.lastEnumerationError)) {
        throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
      }

      result.lastEnumerationError = payload.lastEnumerationError;
    }

    if (payload.lastEnumerationErrorAt !== undefined) {
      if (typeof payload.lastEnumerationErrorAt !== 'string') {
        throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
      }

      result.lastEnumerationErrorAt = payload.lastEnumerationErrorAt;
    }

    if (payload.device !== undefined) {
      result.device = this.parseDevice(payload.device);
    }

    return result;
  }

  private parseDevice(value: unknown): PersistentDeviceFacts {
    if (
      !this.isRecord(value) || !DEVICE_MODE_STATES.includes(value.mode as DeviceModeState)
      || !MWS_COMPONENT_STATES.includes(value.mwsComponent as MwsComponentState)
      || (value.active !== undefined && typeof value.active !== 'string')
      || (value.selected !== undefined && typeof value.selected !== 'string')
    ) {
      throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
    }

    const device: PersistentDeviceFacts = {
      mode: value.mode as DeviceModeState,
      mwsComponent: value.mwsComponent as MwsComponentState,
    };

    if (typeof value.active === 'string') {
      device.active = value.active;
    }

    if (typeof value.selected === 'string') {
      device.selected = value.selected;
    }

    return device;
  }

  private parseExtender(value: unknown): PersistentRciCapability['extenders'][number] {
    if (
      !this.isRecord(value) || typeof value.identity !== 'string' || typeof value.name !== 'string'
      || typeof value.eligible !== 'boolean'
    ) {
      throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
    }

    if (!value.eligible) {
      if (
        !this.isEligibilityReason(value.reason) || value.state !== undefined || value.lastError !== undefined
        || value.lastHeartbeatAt !== undefined
      ) {
        throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
      }

      return {identity: value.identity, name: value.name, eligible: false, reason: value.reason};
    }

    if (
      value.reason !== undefined || (value.state !== undefined && !this.isSessionState(value.state))
      || (value.lastError !== undefined && !this.isFailureCategory(value.lastError))
      || (value.lastHeartbeatAt !== undefined && typeof value.lastHeartbeatAt !== 'string')
    ) {
      throw new PersistentRciSessionError('MALFORMED_RESPONSE', 200);
    }

    const result: PersistentRciCapability['extenders'][number] = {
      identity: value.identity,
      name: value.name,
      eligible: true,
    };

    if (value.state !== undefined) {
      result.state = value.state;
    }

    if (value.lastError !== undefined) {
      result.lastError = value.lastError;
    }

    if (value.lastHeartbeatAt !== undefined) {
      result.lastHeartbeatAt = value.lastHeartbeatAt;
    }

    return result;
  }

  private errorCode(payload: unknown): string | undefined {
    if (this.isRecord(payload) && this.isRecord(payload.error) && typeof payload.error.code === 'string') {
      return payload.error.code;
    }

    return undefined;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  private isStoreState(value: unknown): value is PersistentStoreState {
    return typeof value === 'string' && (storeStates as readonly string[]).includes(value);
  }

  private isSupport(value: unknown): value is PersistentSupport {
    return typeof value === 'string' && (supports as readonly string[]).includes(value);
  }

  private isAuthMode(value: unknown): value is PersistentAuthMode {
    return typeof value === 'string' && (authModes as readonly string[]).includes(value);
  }

  private isSessionState(value: unknown): value is PersistentSessionState {
    return typeof value === 'string' && (sessionStates as readonly string[]).includes(value);
  }

  private isEligibilityReason(value: unknown): value is PersistentEligibilityReason {
    return typeof value === 'string' && (eligibilityReasons as readonly string[]).includes(value);
  }

  private isFailureCategory(value: unknown): value is PersistentFailureCategory {
    return typeof value === 'string' && (persistentFailureCategories as readonly string[]).includes(value);
  }
}

export function createPersistentRciSessionService(
  sessionGuard?: SessionGuard,
  onDeviceFactsChanged?: () => void,
): PersistentRciSessionService {
  return new PersistentRciSessionService(sessionGuard, onDeviceFactsChanged);
}
