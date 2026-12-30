import {z} from 'zod';
import type {Observable} from 'rxjs';

const ulidSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const nonEmptyString = z.string().min(1);
const integer = z.number().int();
const nonNegativeInteger = integer.nonnegative();
const PLUGIN_NOTICE_TEXT_MAX_CODE_POINTS = 240;
const PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS = 160;
const CLIENT_NAME_MAX_CODE_POINTS = 128;
const pluginNoticeTextPattern = String.raw`^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$`;

const hasPluginNoticeControl = (text: string): boolean => {
  for (const character of text) {
    const codePoint = character.codePointAt(0);

    if (
      codePoint !== undefined && (
        codePoint <= 0x1f
        || (codePoint >= 0x7f && codePoint <= 0x9f)
        || codePoint === 0x2028
        || codePoint === 0x2029
        || (codePoint >= 0x202a && codePoint <= 0x202e)
        || (codePoint >= 0x2066 && codePoint <= 0x2069)
      )
    ) {
      return true;
    }
  }

  return false;
};

const pluginNoticeTextSchema = (maxCodePoints: number): z.ZodType<string> => {
  return z.string().min(1)
    .superRefine((text, context) => {
      if ([...text].length > maxCodePoints) {
        context.addIssue({code: 'custom', message: `text exceeds ${maxCodePoints} Unicode code points`});
      }

      if (hasPluginNoticeControl(text)) {
        context.addIssue({code: 'custom', message: 'text contains a control character or line separator'});
      }
    })
    .meta({minLength: 1, maxLength: maxCodePoints, pattern: pluginNoticeTextPattern});
};

const pluginNoticeTextsSchema = z.record(
  z.string().regex(/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/)
    .max(35),
  pluginNoticeTextSchema(PLUGIN_NOTICE_TEXT_MAX_CODE_POINTS),
);

const jsonPayloadByteLength = (payload: unknown): number => {
  const json = JSON.stringify(payload).replace(
    /[<>&\u2028\u2029]/g,
    (character) => {
      const codePoint = character.codePointAt(0);

      if (codePoint === undefined) {
        return character;
      }

      return `\\u${codePoint.toString(16).padStart(4, '0')}`;
    },
  );

  return new TextEncoder().encode(json).length;
};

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

const extenderLinkFields = {
  mac: nonEmptyString,
  cid: nonEmptyString.optional(),
  link: nonEmptyString.optional(),
  name: nonEmptyString.optional(),
  iface: nonEmptyString.optional(),
  band: nonEmptyString.optional(),
};

export const eventSchema = z.union([
  eventBranch(
    'wan.connected',
    'hook',
    stringPayload({
      interface: nonEmptyString,
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS).optional(),
      address: nonEmptyString,
      mask: nonEmptyString.optional(),
      gateway: nonEmptyString.optional(),
    }),
  ),
  eventBranch(
    'wan.disconnected',
    'hook',
    stringPayload({interface: nonEmptyString.optional(),
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS).optional()}),
  ),
  eventBranch('wan.internet_lost', 'log', z.object({}).passthrough()),
  eventBranch('wan.internet_restored', 'log', z.object({down_ms: nonNegativeInteger.optional()}).passthrough()),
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
      hostname: nonEmptyString.optional(),
      action: nonEmptyString,
    }),
  ),
  eventBranch(
    'net.client_new',
    'internal',
    stringPayload({
      mac: nonEmptyString,
      random_mac: z.boolean(),
      name: pluginNoticeTextSchema(CLIENT_NAME_MAX_CODE_POINTS).optional(),
      ip: nonEmptyString.optional(),
      link: z.enum(['wifi', 'wired']).optional(),
      band: nonEmptyString.optional(),
      node: nonEmptyString.optional(),
    }),
  ),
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
  eventBranch(
    'mws.extender_connected',
    'internal',
    stringPayload({
      ...extenderLinkFields,
      down_ms: nonNegativeInteger.optional(),
      rebooted: z.boolean().optional(),
    }),
  ),
  eventBranch(
    'mws.extender_disconnected',
    'internal',
    stringPayload({
      ...extenderLinkFields,
      reason: z.literal('restart').optional(),
    }),
  ),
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
      model: nonEmptyString.optional(),
      vendor: nonEmptyString.optional(),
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
      fs_type: nonEmptyString.optional(),
      label: nonEmptyString.optional(),
      directory: nonEmptyString,
    }),
  ),
  eventBranch(
    'fs.unmounted',
    'hook',
    stringPayload({
      label: nonEmptyString.optional(),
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
  eventBranch(
    'plugin.installed',
    'internal',
    stringPayload({
      name: nonEmptyString,
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS).optional(),
      version: nonEmptyString,
      previous_version: nonEmptyString.optional(),
    }),
  ),
  eventBranch(
    'plugin.removed',
    'internal',
    stringPayload({
      name: nonEmptyString,
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS).optional(),
    }),
  ),
  eventBranch(
    'plugin.approved',
    'internal',
    stringPayload({
      name: nonEmptyString,
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS).optional(),
      version: nonEmptyString,
    }),
  ),
  eventBranch(
    'plugin.notice',
    'internal',
    stringPayload({
      plugin: nonEmptyString,
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS),
      key: z.string().regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
        .max(64),
      level: z.enum(['info', 'warning', 'error']),
      text: pluginNoticeTextSchema(PLUGIN_NOTICE_TEXT_MAX_CODE_POINTS),
      texts: pluginNoticeTextsSchema.optional(),
    }),
  ),
  eventBranch(
    'plugin.started',
    'internal',
    stringPayload({
      name: nonEmptyString,
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS).optional(),
    }),
  ),
  eventBranch(
    'plugin.stopped',
    'internal',
    z.object({
      name: nonEmptyString,
      label: pluginNoticeTextSchema(PLUGIN_NOTICE_LABEL_MAX_CODE_POINTS).optional(),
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
      total_bytes: nonNegativeInteger.optional(),
    }).strict(),
  ),
  eventBranch(
    'storage.ok',
    'internal',
    z.object({
      path: z.literal('/opt'),
      available_bytes: nonNegativeInteger,
      total_bytes: nonNegativeInteger.optional(),
    }).strict(),
  ),
  eventBranch('telemetry.gathering_changed', 'internal', z.object({enabled: z.boolean()}).strict()),
]).superRefine((event, context) => {
  const encodedBytes = jsonPayloadByteLength(event.payload);

  if (encodedBytes > MaxEventPayloadBytes) {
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
