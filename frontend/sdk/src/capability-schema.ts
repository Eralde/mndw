import {z} from 'zod';
import {
  DEVICE_CONDITION_CAPABILITIES,
  EVENT_CAPABILITY_PATTERN,
  EXEC_CAPABILITY_PATTERN,
  PERSISTENT_RCI_CAPABILITIES,
} from './capabilities.js';

// Zod schemas stay out of `capabilities.ts`: the SDK root re-exports that module, and a plugin bundle must not
// pull in Zod. Only host-side code reaches this file, through `@mndw/sdk-internal`.

export const eventCapabilitySchema = z.string().regex(EVENT_CAPABILITY_PATTERN);

export const execCapabilitySchema = z.string().regex(EXEC_CAPABILITY_PATTERN);

export const persistentRciCapabilitySchema = z.enum(PERSISTENT_RCI_CAPABILITIES);

export const deviceConditionCapabilitySchema = z.enum(DEVICE_CONDITION_CAPABILITIES)
  .describe(
    'Device condition, never granted. Requires a service backend. "mws-controller": the plugin runs only on a router whose firmware has the MWS component.',
  );

/**
 * Every capability a manifest may declare: a grantable RCI capability, a device condition, or an `events:` or `exec:`
 * declaration.
 */
export const pluginCapabilitySchema = z.union([
  persistentRciCapabilitySchema,
  deviceConditionCapabilitySchema,
  eventCapabilitySchema,
  execCapabilitySchema,
]);
