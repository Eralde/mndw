import type {NodeAlert, NodeAlertKind} from './node-alerts';

type Translate = (key: string, values?: Record<string, unknown>) => string;

/** One short text of our own per alert kind, for the table cell. */
export const alertShortKey = (kind: NodeAlertKind): string => `alerts.short.${kind}`;

/**
 * The full text of an alert, for the drawer. A device error shows the device's own message as is (device language);
 * without a message it shows a generic text. Every other kind has its own text.
 */
export const alertDetailText = (alert: NodeAlert, t: Translate): string => {
  if (alert.kind !== 'device-error') {
    return t(`alerts.${alert.kind}`);
  }

  const message = alert.message?.trim() ?? '';

  return message === '' ? t('alerts.device-error-generic') : message;
};

/**
 * The table cell: the first alert's short text, and `+N` when there are more. `otherEntries` counts what else the cell
 * stands for (the connection hints), so they show in the `+N` too.
 */
export const alertCellText = (alerts: readonly NodeAlert[], t: Translate, otherEntries = 0): string => {
  const first = alerts[0];

  if (first === undefined) {
    return '';
  }

  const text = t(alertShortKey(first.kind));

  const more = alerts.length - 1 + otherEntries;

  return more === 0 ? text : `${text} ${t('alerts.more', {count: more})}`;
};
