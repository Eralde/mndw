import {flushSync, mount, unmount} from 'svelte';
import {vi} from 'vitest';
import type {InterfaceApplyResult, PluginContext, RciQuery} from '@mndw/sdk';
import {
  type TestPluginContext,
  type TestRci,
  createTestI18n,
  createTestInterfaceReplies,
  createTestPluginContext,
  createTestRci,
} from '@mndw/sdk/testing';
import messages from '../../i18n/en.json';
import InternetWidget from '../InternetWidget.svelte';
import dev3811Ipoe from './dev3811.ipoe.json';
import dev3811Sc from './dev3811.sc.json';
import dev3811Show from './dev3811.show.json';
import nameServerDev3811 from './name-server.dev3811.json';
import routeDev3811 from './route.dev3811.json';
import rrdDev3811 from './rrd.dev3811.json';
import statDev3811 from './stat.dev3811.json';

export type Replies = ReturnType<typeof createTestInterfaceReplies>;

type RefreshFunction = TestPluginContext['context']['device']['interfaces']['refresh'];

export interface Harness {
  readonly context: PluginContext;
  readonly fixture: TestPluginContext;
  readonly i18n: ReturnType<typeof createTestI18n>;
  readonly target: HTMLElement;
  readonly refresh: ReturnType<typeof vi.fn>;
  readonly rci: TestRci;
  setRefreshHandler(handler: RefreshFunction): void;
  mount(): void;
}

export interface HarnessOptions {
  readonly apply?: (queries: readonly RciQuery[]) => InterfaceApplyResult | Promise<InterfaceApplyResult>;
  readonly confirmToggle?: (...args: never[]) => Promise<boolean>;
  readonly rci?: TestRci;
}

const cleanups: Array<() => void> = [];

type RrdFixture = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/**
 * The device answers the traffic, counter, route and name-server reads of the fixtures; any other interface gets
 * no answer.
 */
export function createTrafficRci(): TestRci {
  const rrd = rrdDev3811.interfaces as RrdFixture;

  return createTestRci({
    'show.interface.rrd': (query) => {
      const {name, attribute} = query.data as {name: string; attribute: string};

      return rrd[name]?.[attribute] as object | undefined;
    },
    'show.clock.date': rrdDev3811.clock,
    'show.interface.stat': (query) => {
      const {name} = query.data as {name: string};

      return (statDev3811 as Readonly<Record<string, object>>)[name];
    },
    'show.ip.route': routeDev3811,
    'show.ip.name-server': nameServerDev3811,
  });
}

export function cleanupHarnesses(): void {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
}

export function fixtureReplies(
  readAt: number = Date.now(),
  uptimeOverrides: Readonly<Record<string, number | null>> = {},
  savedUp: Readonly<Record<string, boolean>> = {},
): Replies {
  const sc = structuredClone(dev3811Sc) as Record<string, Record<string, unknown>>;

  for (const [name, up] of Object.entries(savedUp)) {
    const entry = sc[name];

    if (entry !== undefined) {
      entry.up = up;
    }
  }

  const show = structuredClone(dev3811Show) as Record<string, Record<string, unknown>>;

  for (const [name, uptime] of Object.entries(uptimeOverrides)) {
    const entry = show[name];

    if (entry === undefined) {
      continue;
    }

    if (uptime === null) {
      delete entry.uptime;
    } else {
      entry.uptime = uptime;
    }
  }

  return createTestInterfaceReplies({
    show,
    sc,
    ipoe: structuredClone(dev3811Ipoe) as Record<string, unknown>,
    readAt,
  });
}

export function createHarness(initialReplies: Replies | null = null, harnessOptions: HarnessOptions = {}): Harness {
  const rci = harnessOptions.rci ?? createTrafficRci();
  const i18n = createTestI18n(messages);
  const fixture = createTestPluginContext({
    i18n,
    device: {
      rci,
      ...(initialReplies === null ? {} : {
        interfaces: {
          replies: initialReplies,
          ...(harnessOptions.apply === undefined ? {} : {apply: harnessOptions.apply}),
        },
      }),
    },
  });
  const baseInterfaces = fixture.context.device.interfaces;
  let refreshHandler: RefreshFunction = () => {
    const replies = fixture.interfaces.replies;

    if (replies === null) {
      return Promise.reject(new Error('test replies are not available'));
    }

    return Promise.resolve(replies);
  };
  const refresh = vi.fn((options?: Parameters<RefreshFunction>[0]) => refreshHandler(options));
  const interfaces = Object.freeze({
    get replies() {
      return baseInterfaces.replies;
    },
    replies$: baseInterfaces.replies$,
    refresh,
    apply: (...args: Parameters<typeof baseInterfaces.apply>) => baseInterfaces.apply(...args),
  });
  const context = {
    ...fixture.context,
    device: {...fixture.context.device, interfaces},
  } as PluginContext;
  const target = document.createElement('div');

  document.body.append(target);

  const harness: Harness = {
    context,
    fixture,
    i18n,
    target,
    refresh,
    rci,
    setRefreshHandler(handler: RefreshFunction): void {
      refreshHandler = handler;
    },
    mount(): void {
      const app = mount(
        InternetWidget,
        {
          target,
          props: {
            context,
            ...(harnessOptions.confirmToggle === undefined ? {} : {confirmToggle: harnessOptions.confirmToggle}),
          },
        },
      );

      cleanups.push(() => {
        void unmount(app);
        fixture.unmount();
        target.remove();
      });
    },
  };

  return harness;
}

export async function flush(): Promise<void> {
  for (let index = 0; index < 10; index++) {
    await Promise.resolve();
  }

  flushSync();
  await Promise.resolve();
  flushSync();
}
