import {type Page, expect, test} from '@playwright/test';

interface TextOverlap {
  first: string;
  second: string;
  overlapX: number;
  overlapY: number;
}

interface TileMeasurement {
  name: string;
  layout: 'desktop' | 'mobile';
  tile: {width: number; height: number};
  body: {width: number; height: number; scrollWidth: number; scrollHeight: number};
  chart: {width: number; height: number; plotWidth: number | null} | null;
  horizontalOverflow: number;
  verticalOverflow: number;
  clippedControls: Array<
    {tag: string; className: string; root: string; text: string; overflowX: number; overflowY: number}
  >;
  textOverlaps: TextOverlap[];
}

interface HarnessWindow extends Window {
  builtinTileHarness?: {
    ready: boolean;
    name: string;
    layout: 'desktop' | 'mobile';
    size: {w: number; h: number};
    chart: {width: number; height: number; plotWidth: number | null} | null;
  };
}

interface FindingSignature {
  horizontalOverflow: boolean;
  verticalOverflow: boolean;
  clippedControls: string[];
  textOverlaps: string[];
  plotTooNarrow: boolean;
}

interface ExpectedFailure {
  reason: string;
  signature: FindingSignature;
}

interface HostHeaderWindow extends Window {
  builtinTileHarness?: {ready: boolean; name: string};
}

interface HostHeaderMeasurement {
  /** How far the close button runs past the header's right edge, or its left edge. */
  overflowX: number;
  /** How far the actions group reaches into the close button, which would cover a button. */
  actionsOverlapX: number;
  /** The "⋯" button is there: the folded actions stay reachable. */
  moreVisible: boolean;
}

const widgets = [
  'clients-widget',
  'clock-widget',
  'device-info-widget',
  'dns-lookup-widget',
  'event-logger-widget',
  'internet-widget',
  'ports-widget',
  'temperature-widget',
  'tx-rx-chart-widget',
] as const;

const MIN_TX_RX_PLOT_WIDTH_PX = 80;

const NO_FINDINGS: FindingSignature = {
  horizontalOverflow: false,
  verticalOverflow: false,
  clippedControls: [],
  textOverlaps: [],
  plotTooNarrow: false,
};

const expectedFailures = new Map<string, ExpectedFailure>([
  ['temperature-widget', {
    reason: 'History range control extends beyond minimum tile body',
    signature: {
      ...NO_FINDINGS,
      verticalOverflow: true,
      clippedControls: ['History range:x'],
    },
  }],
  ['device-info-widget', {
    reason: 'History range and copy controls extend beyond minimum tile body',
    signature: {
      ...NO_FINDINGS,
      clippedControls: ['Copy CID:y', 'Copy HW ID:y', 'History range:x'],
      textOverlaps: ['0%|RAM'],
    },
  }],
  ['dns-lookup-widget', {
    reason: 'Lookup button extends below minimum tile body',
    signature: {...NO_FINDINGS, clippedControls: ['Lookup:y']},
  }],
  ['event-logger-widget', {
    reason: 'Download log overflows body and overlaps empty state',
    signature: {
      ...NO_FINDINGS,
      horizontalOverflow: true,
      verticalOverflow: true,
      clippedControls: ['Download log:xy'],
      textOverlaps: ['Download log|No matching events'],
    },
  }],
  ['ports-widget', {
    reason: 'Port rows exceed minimum tile body height',
    signature: {...NO_FINDINGS, verticalOverflow: true},
  }],
]);

function findingSignature(result: TileMeasurement): FindingSignature {
  const clippedControls = result.clippedControls.map((control) => {
    const directions = `${control.overflowX > 1 ? 'x' : ''}${control.overflowY > 1 ? 'y' : ''}`;

    return `${control.text}:${directions}`;
  }).sort();
  const textOverlaps = [...new Set(result.textOverlaps.map((overlap) => `${overlap.first}|${overlap.second}`))].sort();

  return {
    horizontalOverflow: result.horizontalOverflow > 0,
    verticalOverflow: result.verticalOverflow > 0,
    clippedControls,
    textOverlaps,
    plotTooNarrow: result.name === 'tx-rx-chart-widget'
      && result.chart?.plotWidth !== null
      && result.chart?.plotWidth !== undefined
      && result.chart.plotWidth < MIN_TX_RX_PLOT_WIDTH_PX,
  };
}

function assertLayoutResult(result: TileMeasurement, expectedFailure?: ExpectedFailure): void {
  const signature = findingSignature(result);

  if (expectedFailure !== undefined) {
    if (
      !signature.horizontalOverflow
      && !signature.verticalOverflow
      && signature.clippedControls.length === 0
      && signature.textOverlaps.length === 0
      && !signature.plotTooNarrow
    ) {
      test.fail(true, expectedFailure.reason);

      return;
    }

    expect(signature, JSON.stringify(result)).toEqual(expectedFailure.signature);
    test.fail(true, expectedFailure.reason);
  }

  expect(signature, JSON.stringify(result)).toEqual(NO_FINDINGS);
}

async function loadTile(
  page: Page,
  name: string,
  layout: 'desktop' | 'mobile',
  options: {locale?: string; traffic?: 'high'} = {},
): Promise<void> {
  await page.setViewportSize(layout === 'desktop' ? {width: 721, height: 900} : {width: 390, height: 844});

  const query = new URLSearchParams({widget: name, layout});

  if (options.locale !== undefined) {
    query.set('locale', options.locale);
  }

  if (options.traffic !== undefined) {
    query.set('traffic', options.traffic);
  }

  await page.goto(`/builtin-tile.html?${query}`);
  await page.waitForFunction(() => (window as HarnessWindow).builtinTileHarness?.ready === true, undefined, {
    timeout: 8000,
  });
}

async function loadHostHeader(page: Page): Promise<void> {
  await page.setViewportSize({width: 721, height: 900});
  await page.goto('/builtin-tile.html?hostHeader=true');
  await page.waitForFunction(() => (window as HostHeaderWindow).builtinTileHarness?.ready === true, undefined, {
    timeout: 8000,
  });
  await page.locator('.mndw-grid-tile').hover();
}

async function measureHostHeader(page: Page): Promise<HostHeaderMeasurement> {
  return page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.mndw-grid-tile__header');
    const closeButton = header?.querySelector<HTMLElement>('.mndw-grid-tile__close');

    if (header === null || header === undefined || closeButton === null || closeButton === undefined) {
      throw new Error('Host tile header controls are missing');
    }

    const headerRect = header.getBoundingClientRect();
    const closeRect = closeButton.getBoundingClientRect();
    const actions = header.querySelector<HTMLElement>('.mndw-grid-tile__actions');
    const more = header.querySelector<HTMLElement>('.mndw-header-actions__more');
    const actionsRect = actions?.getBoundingClientRect();
    const moreRect = more?.getBoundingClientRect();

    return {
      overflowX: Math.max(0, closeRect.right - headerRect.right, headerRect.left - closeRect.left),
      actionsOverlapX: actionsRect === undefined ? 0 : Math.max(0, actionsRect.right - closeRect.left),
      moreVisible: moreRect !== undefined && moreRect.width > 0 && moreRect.right <= closeRect.left + 0.5,
    };
  });
}

async function measure(page: Page): Promise<TileMeasurement> {
  return page.evaluate(() => {
    const frame = document.querySelector<HTMLElement>('.mndw-grid-tile');
    const body = frame?.querySelector<HTMLElement>('.mndw-grid-tile__body') ?? null;
    const state = (window as HarnessWindow).builtinTileHarness;

    if (frame === null || body === null || state === undefined) {
      throw new Error('Builtin tile measurement elements are missing');
    }

    const tileRect = frame.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    const clippedControls: TileMeasurement['clippedControls'] = [];
    const textRects: Array<{text: string; element: Element; rect: DOMRect}> = [];
    const textSelector =
      'button,input,select,textarea,a[href],[role="button"],mndw-button,mndw-input,mndw-select,mndw-segmented,mndw-table,mndw-line-chart';

    const isVisible = (element: Element): boolean => {
      let current: Element | null = element;

      while (current !== null) {
        const style = getComputedStyle(current);

        if (
          style.display === 'none'
          || style.visibility === 'hidden'
          || Number.parseFloat(style.opacity) < 0.05
          || current.getAttribute('aria-hidden') === 'true'
        ) {
          return false;
        }

        const root = current.getRootNode();

        current = current.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }

      return true;
    };

    const regionFor = (element: Element): HTMLElement | null => {
      let current: Element | null = element;

      while (current !== null) {
        if (current instanceof HTMLElement && current.matches('.mndw-grid-tile__body')) {
          return current;
        }

        const root = current.getRootNode();

        current = current.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }

      return null;
    };

    const isInsideControlShadow = (element: Element): boolean => {
      let root = element.getRootNode();

      while (root instanceof ShadowRoot) {
        if (root.host.matches(textSelector)) {
          return true;
        }

        root = root.host.getRootNode();
      }

      return false;
    };

    const walk = (root: Document | ShadowRoot | Element): void => {
      for (const child of root.querySelectorAll('*')) {
        if (child instanceof HTMLElement || child instanceof SVGElement) {
          if (isVisible(child)) {
            for (const node of child.childNodes) {
              if (node.nodeType !== Node.TEXT_NODE || node.textContent?.trim() === '') {
                continue;
              }

              const range = document.createRange();

              range.selectNodeContents(node);

              const rects = [...range.getClientRects()];

              for (const rect of rects.length === 0 ? [child.getBoundingClientRect()] : rects) {
                if (rect.width > 0 && rect.height > 0) {
                  textRects.push({text: node.textContent?.trim().replace(/\s+/gu, ' ') ?? '', element: child, rect});
                }
              }
            }
          }

          const childRoot = child.getRootNode();

          if (child.matches(textSelector) && !isInsideControlShadow(child)) {
            const controlRect = child.getBoundingClientRect();
            const container = regionFor(child);

            if (container !== null && controlRect.width > 0 && controlRect.height > 0) {
              const containerRect = container.getBoundingClientRect();
              const overflowX = Math.max(
                containerRect.left - controlRect.left,
                controlRect.right - containerRect.right,
                0,
              );
              const overflowY = Math.max(
                containerRect.top - controlRect.top,
                controlRect.bottom - containerRect.bottom,
                0,
              );

              if (overflowX > 1 || overflowY > 1) {
                const controlText = child.getAttribute('aria-label')
                  ?? child.getAttribute('title')
                  ?? child.textContent?.trim().replace(/\s+/gu, ' ')
                  ?? '';

                clippedControls.push({
                  tag: child.tagName.toLowerCase(),
                  className: typeof child.className === 'string' ? child.className : '',
                  root: childRoot instanceof ShadowRoot ? childRoot.host.tagName.toLowerCase() : 'document',
                  text: controlText.slice(0, 60),
                  overflowX,
                  overflowY,
                });
              }
            }
          }

          if (child.shadowRoot !== null) {
            walk(child.shadowRoot);
          }
        }
      }
    };

    walk(body);

    const textOverlaps: TextOverlap[] = [];

    for (let firstIndex = 0; firstIndex < textRects.length; firstIndex += 1) {
      const first = textRects[firstIndex];

      if (first === undefined) {
        continue;
      }

      for (let secondIndex = firstIndex + 1; secondIndex < textRects.length; secondIndex += 1) {
        const second = textRects[secondIndex];

        if (second === undefined || first.element.contains(second.element) || second.element.contains(first.element)) {
          continue;
        }

        const overlapX = Math.min(first.rect.right, second.rect.right) - Math.max(first.rect.left, second.rect.left);
        const overlapY = Math.min(first.rect.bottom, second.rect.bottom) - Math.max(first.rect.top, second.rect.top);

        if (overlapX > 1 && overlapY > 2) {
          textOverlaps.push({first: first.text, second: second.text, overlapX, overlapY});
        }
      }
    }

    return {
      name: state.name,
      layout: state.layout,
      tile: {width: tileRect.width, height: tileRect.height},
      body: {width: bodyRect.width, height: bodyRect.height, scrollWidth: body.scrollWidth,
        scrollHeight: body.scrollHeight},
      chart: state.chart,
      horizontalOverflow: Math.max(0, body.scrollWidth - body.clientWidth),
      verticalOverflow: Math.max(0, body.scrollHeight - body.clientHeight),
      clippedControls,
      textOverlaps,
    };
  });
}

for (const name of widgets) {
  for (const layout of ['desktop', 'mobile'] as const) {
    test(`renders ${name} at manifest minimum on ${layout}`, async ({page}) => {
      page.on('pageerror', (error) => console.error(`[builtin-tile pageerror] ${error.stack ?? error.message}`));
      page.on('console', (message) => {
        if (message.type() === 'error') {
          console.error(`[builtin-tile console] ${message.text()}`);
        }
      });

      await loadTile(page, name, layout);

      const result = await measure(page);

      console.log(`[builtin-tile] ${JSON.stringify(result)}`);

      assertLayoutResult(result, layout === 'desktop' ? expectedFailures.get(name) : undefined);

      await test.info().attach('builtin-tile-measurement.json', {
        body: JSON.stringify(result, null, 2),
        contentType: 'application/json',
      });
    });
  }
}

test('keeps the close button inside a 2-column host tile header', async ({page}) => {
  await loadHostHeader(page);

  const result = await measureHostHeader(page);

  console.log(`[builtin-tile host-header] ${JSON.stringify(result)}`);

  expect(result.overflowX, JSON.stringify(result)).toBe(0);
  expect(result.actionsOverlapX, JSON.stringify(result)).toBeLessThanOrEqual(0.5);
  expect(result.moreVisible, JSON.stringify(result)).toBe(true);
});

test('renders TX/RX traffic at English gigabit rates on desktop', async ({page}) => {
  await loadTile(page, 'tx-rx-chart-widget', 'desktop', {traffic: 'high'});

  const result = await measure(page);

  console.log(`[builtin-tile] ${JSON.stringify(result)}`);
  assertLayoutResult(result);
});

test('renders TX/RX traffic at Russian gigabit rates on desktop', async ({page}) => {
  await loadTile(page, 'tx-rx-chart-widget', 'desktop', {locale: 'ru', traffic: 'high'});

  const result = await measure(page);

  console.log(`[builtin-tile] ${JSON.stringify(result)}`);
  assertLayoutResult(result);
});
