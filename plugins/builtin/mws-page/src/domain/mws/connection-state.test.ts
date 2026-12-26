import {describe, expect, it} from 'vitest';
import {
  type ConnectionStateInput,
  REBOOT_SETTLE_MS,
  REBOOT_WAIT_LIMIT_MS,
  RECONNECT_LABEL_MS,
  deriveConnectionState,
} from './connection-state';

const NOW = 10_000_000;

function input(overrides: Partial<ConnectionStateInput> = {}): ConnectionStateInput {
  return {
    isController: false,
    isOnline: true,
    sessionLive: true,
    extraFeaturesActive: true,
    rebootAcceptedAt: null,
    sessionlessSince: null,
    ...overrides,
  };
}

describe('deriveConnectionState', () => {
  it('has no state for a node with a live session and no reboot', () => {
    expect(deriveConnectionState(input(), NOW)).toBeUndefined();
  });

  describe('rebooting', () => {
    it('starts at the accepted reboot, also while the old session still looks live', () => {
      expect(deriveConnectionState(input({rebootAcceptedAt: NOW, sessionLive: true}), NOW)).toBe('rebooting');
      expect(deriveConnectionState(input({rebootAcceptedAt: NOW - REBOOT_SETTLE_MS + 1, sessionLive: true}), NOW))
        .toBe('rebooting');
    });

    it('lasts while the node is offline or has no live session', () => {
      const rebootAcceptedAt = NOW - 2 * REBOOT_SETTLE_MS;

      expect(deriveConnectionState(input({rebootAcceptedAt, isOnline: false, sessionLive: false}), NOW))
        .toBe('rebooting');
      expect(deriveConnectionState(input({rebootAcceptedAt, sessionLive: undefined}), NOW)).toBe('rebooting');
    });

    it('ends when the session is live again after the settle time', () => {
      expect(deriveConnectionState(input({rebootAcceptedAt: NOW - REBOOT_SETTLE_MS, sessionLive: true}), NOW))
        .toBeUndefined();
    });

    it('ends after the wait limit even when the session never came back', () => {
      const lastMoment = NOW - REBOOT_WAIT_LIMIT_MS + 1;

      expect(deriveConnectionState(input({rebootAcceptedAt: lastMoment, sessionLive: false}), NOW)).toBe('rebooting');
      expect(deriveConnectionState(input({rebootAcceptedAt: NOW - REBOOT_WAIT_LIMIT_MS, sessionLive: false}), NOW))
        .toBeUndefined();
    });

    it('wins over reconnecting', () => {
      const state = deriveConnectionState(
        input({sessionLive: false, rebootAcceptedAt: NOW - 1000, sessionlessSince: NOW - 1000}),
        NOW,
      );

      expect(state).toBe('rebooting');
    });
  });

  describe('reconnecting', () => {
    it('applies to an online node without a session for at most the label limit', () => {
      const base = {sessionLive: false};

      expect(deriveConnectionState(input({...base, sessionlessSince: NOW - RECONNECT_LABEL_MS + 1}), NOW))
        .toBe('reconnecting');
      expect(deriveConnectionState(input({...base, sessionlessSince: NOW - RECONNECT_LABEL_MS}), NOW))
        .toBeUndefined();
    });

    it('needs an online node, a known missing session and a first sighting', () => {
      const since = NOW - 1000;

      expect(deriveConnectionState(input({sessionLive: false, isOnline: false, sessionlessSince: since}), NOW))
        .toBeUndefined();
      expect(deriveConnectionState(input({sessionLive: undefined, sessionlessSince: since}), NOW)).toBeUndefined();
      expect(deriveConnectionState(input({sessionLive: true, sessionlessSince: since}), NOW)).toBeUndefined();
      expect(deriveConnectionState(input({sessionLive: false, sessionlessSince: null}), NOW)).toBeUndefined();
    });
  });

  it('has no state for the controller or while extra features are not active', () => {
    const reboot = {rebootAcceptedAt: NOW, sessionLive: false, sessionlessSince: NOW};

    expect(deriveConnectionState(input({...reboot, isController: true}), NOW)).toBeUndefined();
    expect(deriveConnectionState(input({...reboot, extraFeaturesActive: false}), NOW)).toBeUndefined();
  });
});
