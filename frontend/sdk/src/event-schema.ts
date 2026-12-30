import {z} from 'zod';
import type {Observable} from 'rxjs';

const ulidSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const nonEmptyString = z.string().min(1);
const integer = z.number().int();
const nonNegativeInteger = integer.nonnegative();

export const MaxEventPayloadBytes = 4 * 1024;

export const eventSourceSchema = z.enum(['hook', 'log', 'internal']);

const eventBranch = <TTopic extends string, TPayload extends z.ZodTypeAny>(
  topic: TTopic,
  source: z.ZodTypeAny | z.infer<typeof eventSourceSchema>,
  payload: TPayload,
) => {
  const sourceSchema = typeof source === 'string' ? z.literal(source) : source;

  return z.object({
    id: ulidSchema,
    ts: integer,
    topic: z.literal(topic),
    source: sourceSchema,
    payload,
  }).strict();
};

const stringPayload = <T extends z.ZodRawShape>(shape: T) => {
  return z.object(shape).strict();
};

// Shared by every source of extender events. `link` is "wifi" or "wired" (kept a free string so a new link kind
// does not break consumers); `name` is the member name when the source knows it; `iface` and `band` only describe a
// Wi-Fi backhaul link.
const mwsExtenderPayload = () => {
  return stringPayload({
    mac: nonEmptyString,
    cid: nonEmptyString.optional(),
    link: nonEmptyString.optional(),
    name: nonEmptyString.optional(),
    iface: nonEmptyString.optional(),
    band: nonEmptyString.optional(),
  });
};

export const eventSchema = z.union([
  eventBranch(
    'wan.connected',
    'hook',
    stringPayload({
      interface: nonEmptyString,
      address: nonEmptyString,
      mask: nonEmptyString,
      gateway: nonEmptyString,
    }),
  ),
  eventBranch(
    'wan.disconnected',
    'hook',
    stringPayload({interface: nonEmptyString}),
  ),
  eventBranch(
    'net.ip_changed',
    'hook',
    z.object({
      interface: nonEmptyString,
      systemName: nonEmptyString,
      address: nonEmptyString,
      mask: nonEmptyString,
      link: nonEmptyString,
      connected: z.boolean(),
    }).strict(),
  ),
  eventBranch(
    'net.dhcp_lease',
    'log',
    stringPayload({
      mac: nonEmptyString,
      ip: nonEmptyString,
      hostname: nonEmptyString,
      action: nonEmptyString,
    }),
  ),
  eventBranch('net.dns_changed', 'log', z.object({resolvers: z.array(nonEmptyString)}).strict()),
  eventBranch(
    'wifi.client_join',
    'log',
    stringPayload({
      mac: nonEmptyString,
      iface: nonEmptyString.optional(),
      band: nonEmptyString.optional(),
      node: nonEmptyString.optional(),
      node_name: nonEmptyString.optional(),
    }),
  ),
  eventBranch(
    'wifi.client_leave',
    'log',
    stringPayload({
      mac: nonEmptyString,
      iface: nonEmptyString.optional(),
      band: nonEmptyString.optional(),
      node: nonEmptyString.optional(),
      node_name: nonEmptyString.optional(),
    }),
  ),
  eventBranch(
    'wifi.client_move',
    'log',
    stringPayload({
      mac: nonEmptyString,
      iface: nonEmptyString.optional(),
      band: nonEmptyString.optional(),
      node: nonEmptyString.optional(),
      node_name: nonEmptyString.optional(),
      from_iface: nonEmptyString.optional(),
      from_band: nonEmptyString.optional(),
      from_node: nonEmptyString.optional(),
      from_node_name: nonEmptyString.optional(),
    }),
  ),
  eventBranch('mws.extender_connected', 'internal', mwsExtenderPayload()),
  eventBranch('mws.extender_disconnected', 'internal', mwsExtenderPayload()),
  eventBranch(
    'mws.session_up',
    'internal',
    stringPayload({
      cid: nonEmptyString,
      mac: nonEmptyString,
      name: nonEmptyString.optional(),
    }),
  ),
  eventBranch(
    'mws.session_down',
    'internal',
    stringPayload({
      cid: nonEmptyString,
      mac: nonEmptyString,
      name: nonEmptyString.optional(),
      reason: nonEmptyString,
    }),
  ),
  eventBranch(
    'mws.extender_added',
    'internal',
    stringPayload({
      cid: nonEmptyString,
      mac: nonEmptyString,
      name: nonEmptyString.optional(),
    }),
  ),
  eventBranch(
    'mws.extender_removed',
    'internal',
    stringPayload({
      cid: nonEmptyString,
      mac: nonEmptyString,
      name: nonEmptyString.optional(),
    }),
  ),
  eventBranch(
    'port.link_up',
    'log',
    z.object({
      iface: nonEmptyString,
      port: nonEmptyString,
      speed: nonNegativeInteger.optional(),
      node: nonEmptyString.optional(),
      node_name: nonEmptyString.optional(),
    }).strict(),
  ),
  eventBranch(
    'port.link_down',
    'log',
    z.object({
      iface: nonEmptyString,
      port: nonEmptyString,
      node: nonEmptyString.optional(),
      node_name: nonEmptyString.optional(),
    }).strict(),
  ),
  eventBranch(
    'firewall.rebuilt',
    'hook',
    stringPayload({
      table_type: nonEmptyString,
      table: nonEmptyString,
    }),
  ),
  eventBranch(
    'usb.attached',
    'hook',
    stringPayload({
      device: nonEmptyString,
      model: nonEmptyString,
      vendor: nonEmptyString,
      port: nonEmptyString,
    }),
  ),
  eventBranch(
    'usb.detached',
    'hook',
    stringPayload({
      device: nonEmptyString,
      port: nonEmptyString,
    }),
  ),
  eventBranch(
    'fs.mounted',
    'hook',
    stringPayload({
      fs_type: nonEmptyString,
      label: nonEmptyString,
      directory: nonEmptyString,
    }),
  ),
  eventBranch(
    'fs.unmounted',
    'hook',
    stringPayload({
      label: nonEmptyString,
      directory: nonEmptyString,
    }),
  ),
  eventBranch('clock.synced', 'hook', z.object({offset_ms: integer.optional()}).strict()),
  eventBranch(
    'schedule.fired',
    'hook',
    z.object({
      name: nonEmptyString,
      action: nonEmptyString,
      elapsed: nonNegativeInteger,
    }).strict(),
  ),
  eventBranch(
    'button.pressed',
    'hook',
    stringPayload({
      button: nonEmptyString,
      gesture: nonEmptyString,
    }),
  ),
  eventBranch(
    'auth.login',
    'log',
    z.object({
      user: nonEmptyString,
      ip: nonEmptyString,
      success: z.boolean(),
    }).strict(),
  ),
  eventBranch('firmware.available', 'log', stringPayload({version: nonEmptyString})),
  eventBranch(
    'plugin.installed',
    'internal',
    stringPayload({
      name: nonEmptyString,
      version: nonEmptyString,
      previous_version: nonEmptyString.optional(),
    }),
  ),
  eventBranch('plugin.removed', 'internal', stringPayload({name: nonEmptyString})),
  eventBranch(
    'plugin.approved',
    'internal',
    stringPayload({
      name: nonEmptyString,
      version: nonEmptyString,
    }),
  ),
  eventBranch('plugin.started', 'internal', stringPayload({name: nonEmptyString})),
  eventBranch(
    'plugin.stopped',
    'internal',
    z.object({
      name: nonEmptyString,
      reason: z.enum(['reconciled', 'removed', 'disabled', 'restarted', 'updated', 'shutdown', 'failed']),
      error: nonEmptyString.describe('what ended the last try').optional(),
    }).strict()
      .superRefine((payload, context) => {
        if (payload.reason === 'failed' && payload.error === undefined) {
          context.addIssue({code: 'custom', message: 'failed plugin stops require an error'});
        }
      }),
  ),
  eventBranch(
    'daemon.started',
    'internal',
    z.object({
      version: nonEmptyString,
      device_uptime_ms: nonNegativeInteger.optional(),
      device_rebooted: z.boolean().optional(),
    }).strict(),
  ),
  eventBranch('daemon.stopping', 'internal', stringPayload({reason: nonEmptyString})),
  eventBranch('daemon.updated', 'internal', stringPayload({version: nonEmptyString})),
  eventBranch(
    'storage.low',
    'internal',
    z.object({
      path: z.literal('/opt'),
      available_bytes: nonNegativeInteger,
      threshold_bytes: nonNegativeInteger,
    }).strict(),
  ),
  eventBranch('telemetry.gathering_changed', 'internal', z.object({enabled: z.boolean()}).strict()),
]).superRefine((event, context) => {
  const encoded = new TextEncoder().encode(JSON.stringify(event.payload));

  if (encoded.length > MaxEventPayloadBytes) {
    context.addIssue({code: 'custom', message: `payload exceeds ${MaxEventPayloadBytes} bytes`});
  }
});

type DeepReadonly<T> = T extends readonly unknown[] ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
  : T extends object ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
  : T;

export type MndwEvent = DeepReadonly<z.infer<typeof eventSchema>>;
export type EventSource = z.infer<typeof eventSourceSchema>;
export type EventTopic = MndwEvent['topic'];

export interface EventSelectOptions {
  /**
   * How many of the newest retained events to deliver to this subscription before its live events, oldest
   * first. 0 (the default) means live events only. The daemon retains a bounded history, so a larger count
   * returns whatever it still holds. After a reconnect the subscription may receive more than n older events,
   * all in order, because the catch-up gives it everything published since the host's cursor.
   */
  readonly replay?: number;
}

export interface PluginEventFacade {
  select$(topics: string | readonly string[], options?: EventSelectOptions): Observable<MndwEvent>;
  readonly resync$: Observable<void>;
}

export function createEventSchemaDocument(schema: z.ZodTypeAny = eventSchema): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {unrepresentable: 'throw'});

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://mndw/unified-event.schema.json',
    title: 'mndw unified event',
    description: 'Generated from frontend/sdk/src/event-schema.ts — do not edit by hand.',
    ...jsonSchema,
    allOf: [
      {
        if: {
          properties: {
            topic: {const: 'plugin.stopped'},
            payload: {
              properties: {reason: {const: 'failed'}},
              required: ['reason'],
            },
          },
          required: ['topic', 'payload'],
        },
        then: {properties: {payload: {required: ['error']}}},
      },
    ],
  };
}
