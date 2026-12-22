import {
  type InterfaceApplyResult,
  InterfaceWriteError,
  type OverlayService,
  type RciQuery,
  type Translator,
} from '@mndw/sdk';
import type {InterfaceEntityType} from '@rci-tools/interfaces';
import type {WanConnection} from './connections';
import type {WidgetSettings} from './settings';
import {TOGGLE_TARGET} from './toggle-target';

/** What the card does after a switch attempt. */
export type ToggleResult =
  /** The confirmation was declined: nothing was sent. */
  | {readonly kind: 'cancelled'}
  /** The connection is not in the current collection any more: nothing was sent. */
  | {readonly kind: 'gone'}
  /** The device applied the change and the new state was read; the collection already shows it. */
  | {readonly kind: 'written'}
  /** The saved value already equals the wanted one; nothing was sent. */
  | {readonly kind: 'unchanged'}
  /** The device applied and saved the change, but reading the state again failed: say so, then read again. */
  | {readonly kind: 'saved-not-reread'}
  /** The device refused the change; `message` is its own text, if it gave one. */
  | {readonly kind: 'rejected'; readonly message: string | null}
  /** The answer is not known (no reply, a cut connection): read again, assume nothing. */
  | {readonly kind: 'unknown'};

/** The notice a card shows under its heading after a failed switch. */
export interface ToggleNotice {
  readonly kind: 'rejected' | 'unknown';
  /** The device's own text for a refused change. */
  readonly message: string | null;
}

export interface ToggleDeps {
  /** The entity of this connection in the collection as it is now, null when it is gone. */
  currentEntity(connectionId: string): InterfaceEntityType | null;
  apply(queries: readonly RciQuery[]): Promise<InterfaceApplyResult>;
  confirm(connection: WanConnection, next: boolean): Promise<boolean>;
}

/** Confirms a request to turn a connection off when the instance setting asks for it. */
export const confirmToggle = (
  next: boolean,
  settings: WidgetSettings,
  overlay: OverlayService,
  translator: Translator,
  name: string,
): Promise<boolean> => {
  if (next || !settings.askBeforeTurningOff) {
    return Promise.resolve(true);
  }

  return overlay.confirm({
    title: translator.t('toggle.confirm-title'),
    message: translator.t('toggle.confirm-message', {name}),
    confirmLabel: translator.t('toggle.confirm-off'),
    danger: true,
  });
};

// The device's own text for a refused write, if it gave any.
export const deviceMessage = (error: InterfaceWriteError): string | null => {
  for (const failure of error.errors) {
    for (const rciError of Object.values(failure.errors)) {
      if (rciError.message.trim() !== '') {
        return rciError.message;
      }
    }
  }

  return null;
};

/** The entities whose `up` flag the switch of a connection writes. */
export const toggleTargets = (
  connection: WanConnection,
  entity: InterfaceEntityType,
): readonly InterfaceEntityType[] => {
  return TOGGLE_TARGET[connection.kind] === 'self' ? [entity] : [];
};

export const toggleConnection = async (
  connection: WanConnection,
  next: boolean,
  deps: ToggleDeps,
): Promise<ToggleResult> => {
  if (!(await deps.confirm(connection, next))) {
    return {kind: 'cancelled'};
  }

  // Taken after the confirmation, so the write is built against the collection of this moment.
  const entity = deps.currentEntity(connection.id);

  if (entity === null) {
    return {kind: 'gone'};
  }

  const queries = toggleTargets(connection, entity).flatMap((target) => target.up.writeConfig(next));

  try {
    const result = await deps.apply(queries);

    switch (result.kind) {
      case 'written':
        return {kind: 'written'};
      case 'unchanged':
        return {kind: 'unchanged'};
      case 'written-not-reread':
        return {kind: 'saved-not-reread'};
    }
  } catch (error) {
    if (error instanceof InterfaceWriteError) {
      return {kind: 'rejected', message: deviceMessage(error)};
    }

    return {kind: 'unknown'};
  }
};
