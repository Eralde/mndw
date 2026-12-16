import type {PluginActivationBlocker, PluginListEntry} from './mgmt-list-schema.js';

/** Prerequisites the device itself sets: its mode, its firmware, or facts mndwd has not read yet. */
const DEVICE_CONDITION_PREREQUISITES: ReadonlySet<string> = new Set(['router-mode', 'mws-component', 'device-mode']);

/** A blocker the operator cannot clear from mndw: the device cannot run the plugin (for now). */
export const isDeviceConditionBlocker = (blocker: PluginActivationBlocker): boolean => {
  return blocker.reason === 'prerequisite-unavailable' && blocker.prerequisite !== undefined
    && DEVICE_CONDITION_PREREQUISITES.has(blocker.prerequisite);
};

/** The device-condition blockers of a list entry, in daemon order. */
export const deviceConditionBlockers = (entry: PluginListEntry): PluginActivationBlocker[] => {
  return (entry.activationBlockers ?? []).filter(isDeviceConditionBlocker);
};

/** Whether the daemon may still learn facts that decide whether the plugin can run. */
export const awaitsDeviceFacts = (entries: readonly PluginListEntry[]): boolean => {
  return entries.some((entry) =>
    (entry.activationBlockers ?? []).some((blocker) => {
      return blocker.reason === 'prerequisite-unavailable' && blocker.prerequisite === 'device-mode';
    })
  );
};

/**
 * Whether the host loads the plugin: enabled, approved, and runnable on this device. A plugin the device cannot run
 * (for example the MWS page on an extender) is not loaded, so it sends no request the device cannot answer.
 */
export const isRunnableEntry = (entry: PluginListEntry): boolean => {
  return entry.enabled && entry.approval === 'approved' && deviceConditionBlockers(entry).length === 0;
};
