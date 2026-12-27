import type {PluginContext} from './context.js';
import type {PluginClients} from './client-source.js';
import type {PluginPolicies} from './policy-source.js';
import type {PluginMws} from './mws-source.js';

/** Typed models of device settings, built by the host on RCI. `ctx.device.domain`. */
export interface PluginDomain {
  readonly clients: PluginClients;
  readonly mws: PluginMws;
  readonly policies: PluginPolicies;
}

/**
 * Returns a typed device service when the running host provides it. Call once at mount and show an "update mndw"
 * state when this returns `undefined`.
 */
export function domainService<K extends keyof PluginDomain>(
  ctx: PluginContext,
  service: K,
): PluginDomain[K] | undefined {
  const domain = (ctx.device as {readonly domain?: Partial<PluginDomain>}).domain;

  return domain?.[service];
}
