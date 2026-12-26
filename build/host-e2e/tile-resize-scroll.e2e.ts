/* eslint id-blacklist: 0 */
import {type Page, expect, test} from '@playwright/test';
import path from 'node:path';

interface GridFixture {
  addWidget: (widget: {id: string; x: number; y: number; w: number; h: number; content: string}) => HTMLElement;
  getRow: () => number;
  removeWidget: (el: HTMLElement, removeDOM?: boolean) => GridFixture;
  on: (event: string, handler: (event: Event, el: HTMLElement) => void) => void;
}

interface GridRootFixture extends HTMLElement {
  gridstack?: GridFixture;
}

interface ResizeEdgeScrollModule {
  installResizeEdgeScroll: (scroller: HTMLElement) => () => void;
  beginResizeEdgeScroll: (el: HTMLElement) => void;
  stopResizeEdgeScroll: (el: HTMLElement) => void;
}

interface ResizeFrame {
  frame: number;
  elapsedMs: number;
  scrollTop: number;
  handleX: number;
  handleY: number;
  handleVisible: boolean;
  pointerX: number;
  pointerY: number;
  handleDistance: number;
  tileHeight: number;
}

interface ResizeFixtureGeometry {
  scrollerHeight: number;
  scrollerScrollHeight: number;
  gridRows: number;
  scrollerTop: number;
  scrollerBottom: number;
}

type ResizeFixtureMode = 'overflowing' | 'bottom-most' | 'fits';
type ResizeEdge = 'top' | 'bottom' | 'center';

interface ActivePointer {
  pointerX: number;
  pointerY: number;
  startY: number;
  scrollerTop: number;
  scrollerBottom: number;
}

const resizeEdgeScrollModulePath = path.resolve(__dirname, '../../frontend/host/src/dashboard/resize-edge-scroll.ts');

async function prepareFixture(page: Page, mode: ResizeFixtureMode): Promise<ResizeFixtureGeometry> {
  return page.evaluate(
    async ({modulePath, mode: fixtureMode}) => {
      const app = document.querySelector<HTMLElement>('#app');
      const gridRoot = document.querySelector<GridRootFixture>('#grid');

      if (app === null || gridRoot === null) {
        throw new Error('Tile resize fixture grid is missing');
      }

      const existingGrid = gridRoot.gridstack;

      if (existingGrid === undefined) {
        throw new Error('Tile resize fixture grid is missing');
      }

      const scroller = document.createElement('div');

      app.style.display = 'block';
      app.style.position = 'relative';
      app.style.height = '480px';
      scroller.id = 'resize-scroll-scroller';
      scroller.className = 'mndw-grid-scroll';

      app.replaceChild(scroller, gridRoot);
      scroller.append(gridRoot);

      const moduleUrl = `/@fs${modulePath}`;
      const grid = existingGrid;
      const resizeScroll = await import(moduleUrl) as ResizeEdgeScrollModule;

      resizeScroll.installResizeEdgeScroll(scroller);
      grid.on('resizestart', (_event, el) => resizeScroll.beginResizeEdgeScroll(el));
      grid.on('resizestop', (_event, el) => resizeScroll.stopResizeEdgeScroll(el));

      for (const item of gridRoot.querySelectorAll<HTMLElement>('.grid-stack-item')) {
        grid.removeWidget(item);
      }

      const targetY = fixtureMode === 'overflowing' ? 5 : 0;
      const targetHeight = fixtureMode === 'fits' ? 2 : fixtureMode === 'bottom-most' ? 8 : 12;
      const target = grid.addWidget({
        id: 'resize-scroll-target',
        x: 0,
        y: targetY,
        w: 6,
        h: targetHeight,
        content: 'Resize target',
      });

      if (fixtureMode === 'overflowing') {
        grid.addWidget({id: 'resize-scroll-tail', x: 6, y: 0, w: 6, h: 60, content: 'Tall peer'});
      } else {
        grid.addWidget({id: 'resize-scroll-peer', x: 6, y: targetY, w: 6, h: targetHeight, content: 'Peer'});
      }

      const handle = target.querySelector<HTMLElement>('.ui-resizable-se');

      if (handle === null) {
        throw new Error('Tile resize fixture southeast handle is missing');
      }

      const scrollerBounds = scroller.getBoundingClientRect();

      return {
        scrollerHeight: scroller.clientHeight,
        scrollerScrollHeight: scroller.scrollHeight,
        gridRows: grid.getRow(),
        scrollerTop: scrollerBounds.top,
        scrollerBottom: scrollerBounds.bottom,
      };
    },
    {modulePath: resizeEdgeScrollModulePath, mode},
  );
}

async function beginResize(page: Page, edge: ResizeEdge, startGap: number, pointerGap: number): Promise<ActivePointer> {
  const target = page.locator('#grid .grid-stack-item').filter({hasText: 'Resize target'});

  await target.hover();

  const pointer = await page.evaluate(
    ({edge: selectedEdge, startGap: selectedGap}) => {
      const scroller = document.querySelector<HTMLElement>('#resize-scroll-scroller');
      const targetEl = document.querySelector<HTMLElement>('#grid .grid-stack-item[gs-id="resize-scroll-target"]');
      const handleEl = targetEl?.querySelector<HTMLElement>('.ui-resizable-se') ?? null;

      if (scroller === null || targetEl === null || handleEl === null) {
        throw new Error('Tile resize pointer elements are missing');
      }

      const scrollerBounds = scroller.getBoundingClientRect();
      const handleBounds = handleEl.getBoundingClientRect();
      const handleY = handleBounds.top + handleBounds.height / 2;
      const desiredY = selectedEdge === 'bottom'
        ? scrollerBounds.bottom - selectedGap
        : selectedEdge === 'top'
        ? scrollerBounds.top + selectedGap
        : scrollerBounds.top + scroller.clientHeight / 2;

      scroller.scrollTop += handleY - desiredY;

      targetEl.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
      targetEl.classList.remove('ui-resizable-autohide');

      const positionedHandle = handleEl.getBoundingClientRect();
      const startY = positionedHandle.top + positionedHandle.height / 2;

      return {
        pointerX: positionedHandle.left + positionedHandle.width / 2,
        startY,
        scrollerTop: scrollerBounds.top,
        scrollerBottom: scrollerBounds.bottom,
      };
    },
    {edge, startGap},
  );

  const pointerY = edge === 'bottom'
    ? pointer.scrollerBottom - pointerGap
    : edge === 'top'
    ? pointer.scrollerTop + pointerGap
    : pointer.startY + 12;

  await page.mouse.move(pointer.pointerX, pointer.startY);
  await page.mouse.down();
  await page.mouse.move(pointer.pointerX, pointerY);

  return {...pointer, pointerY};
}

async function recordFrames(
  page: Page,
  pointerX: number,
  pointerY: number,
  frameCount: number,
): Promise<ResizeFrame[]> {
  return page.evaluate(
    async ({pointerX: fixedPointerX, pointerY: fixedPointerY, frameCount: count}) => {
      const scroller = document.querySelector<HTMLElement>('#resize-scroll-scroller');
      const target = document.querySelector<HTMLElement>('#grid .grid-stack-item[gs-id="resize-scroll-target"]');
      const handle = target?.querySelector<HTMLElement>('.ui-resizable-se') ?? null;

      if (scroller === null || target === null || handle === null) {
        throw new Error('Tile resize measurement elements are missing');
      }

      const startedAt = performance.now();
      const frames: ResizeFrame[] = [];

      while (frames.length < count) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

        const handleBounds = handle.getBoundingClientRect();
        const handleStyle = getComputedStyle(handle);
        const targetBounds = target.getBoundingClientRect();
        const handleVisible = handleBounds.width > 0 && handleBounds.height > 0;
        const handleX = handleVisible
          ? handleBounds.left + handleBounds.width / 2
          : targetBounds.right - Number.parseFloat(handleStyle.right) - 10;
        const handleY = handleVisible
          ? handleBounds.top + handleBounds.height / 2
          : targetBounds.bottom - Number.parseFloat(handleStyle.bottom) - 10;

        frames.push({
          frame: frames.length,
          elapsedMs: performance.now() - startedAt,
          scrollTop: scroller.scrollTop,
          handleX,
          handleY,
          handleVisible,
          pointerX: fixedPointerX,
          pointerY: fixedPointerY,
          handleDistance: Math.hypot(handleX - fixedPointerX, handleY - fixedPointerY),
          tileHeight: target.getBoundingClientRect().height,
        });
      }

      return frames;
    },
    {pointerX, pointerY, frameCount},
  );
}

function scrollDeltas(frames: ResizeFrame[]): number[] {
  return frames.slice(1).map((frame, index) => frame.scrollTop - frames[index].scrollTop);
}

function averageAbsoluteDelta(frames: ResizeFrame[]): number {
  const deltas = scrollDeltas(frames);

  return deltas.reduce((sum, delta) => sum + Math.abs(delta), 0) / deltas.length;
}

function maxHandleDistance(frames: ResizeFrame[]): number {
  return Math.max(...frames.map((frame) => frame.handleDistance));
}

async function loadFixture(page: Page, mode: ResizeFixtureMode = 'overflowing'): Promise<ResizeFixtureGeometry> {
  await page.setViewportSize({width: 1280, height: 480});
  await page.goto('/tile-header.html');
  await expect(page.getByRole('heading', {name: 'Tile fit fixture'})).toBeVisible();

  const fixture = await prepareFixture(page, mode);

  if (mode === 'fits') {
    expect(fixture.scrollerScrollHeight).toBeLessThanOrEqual(fixture.scrollerHeight);
  } else {
    expect(fixture.scrollerScrollHeight).toBeGreaterThan(fixture.scrollerHeight);
  }

  if (mode === 'overflowing') {
    expect(fixture.gridRows).toBeGreaterThan(40);
  }

  return fixture;
}

test('scrolls continuously at the bottom edge, speeds up near the edge, and holds the handle under the pointer', async ({page}) => {
  await loadFixture(page);

  const farPointer = await beginResize(page, 'bottom', 52, 42);
  const farFrames = await recordFrames(page, farPointer.pointerX, farPointer.pointerY, 12);
  const nearPointerY = farPointer.scrollerBottom - 8;

  await page.mouse.move(farPointer.pointerX, nearPointerY);

  const nearFrames = await recordFrames(page, farPointer.pointerX, nearPointerY, 16);
  const frames = [...farFrames, ...nearFrames];
  const deltas = [...scrollDeltas(farFrames), ...scrollDeltas(nearFrames)];

  await test.info().attach(
    'bottom-edge-resize-frames.json',
    {
      body: JSON.stringify({farFrames, nearFrames}, null, 2),
      contentType: 'application/json',
    },
  );

  expect(deltas.every((delta) => delta > 0)).toBe(true);
  expect(averageAbsoluteDelta(nearFrames)).toBeGreaterThan(averageAbsoluteDelta(farFrames) * 1.4);
  expect(maxHandleDistance(frames)).toBeLessThanOrEqual(3);
  expect(frames.every((frame) => frame.handleVisible)).toBe(true);

  await page.mouse.up();
});

test('scrolls continuously at the top edge and holds the handle under the pointer', async ({page}) => {
  await loadFixture(page);

  const pointer = await beginResize(page, 'top', 52, 8);
  const frames = await recordFrames(page, pointer.pointerX, pointer.pointerY, 18);

  await test.info().attach(
    'top-edge-resize-frames.json',
    {
      body: JSON.stringify(frames, null, 2),
      contentType: 'application/json',
    },
  );

  expect(scrollDeltas(frames).every((delta) => delta < 0)).toBe(true);
  expect(maxHandleDistance(frames)).toBeLessThanOrEqual(3);
  expect(frames.every((frame) => frame.handleVisible)).toBe(true);

  await page.mouse.up();
});

test('stops scrolling when the pointer leaves the edge zone and when resizing ends', async ({page}) => {
  await loadFixture(page);

  const pointer = await beginResize(page, 'bottom', 52, 8);
  const edgeFrames = await recordFrames(page, pointer.pointerX, pointer.pointerY, 12);

  expect(scrollDeltas(edgeFrames).some((delta) => delta > 0)).toBe(true);

  await page.mouse.move(pointer.pointerX, pointer.scrollerTop + 240);

  const outsideFrames = await recordFrames(page, pointer.pointerX, pointer.scrollerTop + 240, 12);

  expect(scrollDeltas(outsideFrames).every((delta) => Math.abs(delta) <= 0.1)).toBe(true);

  await page.mouse.up();
  await loadFixture(page);

  const endingPointer = await beginResize(page, 'bottom', 52, 8);
  const beforeStopFrames = await recordFrames(page, endingPointer.pointerX, endingPointer.pointerY, 12);

  expect(scrollDeltas(beforeStopFrames).some((delta) => delta > 0)).toBe(true);

  await page.mouse.up();

  const afterStopFrames = await recordFrames(page, endingPointer.pointerX, endingPointer.pointerY, 12);

  expect(scrollDeltas(afterStopFrames).every((delta) => Math.abs(delta) <= 0.1)).toBe(true);
});

test('does not scroll while resizing away from both edges', async ({page}) => {
  await loadFixture(page);

  const pointer = await beginResize(page, 'center', 0, 0);
  const frames = await recordFrames(page, pointer.pointerX, pointer.pointerY, 18);

  expect(scrollDeltas(frames).every((delta) => Math.abs(delta) <= 0.1)).toBe(true);
  expect(maxHandleDistance(frames)).toBeLessThanOrEqual(3);

  await page.mouse.up();
});

test('keeps the bottom-most tile growing under the held pointer', async ({page}) => {
  await loadFixture(page, 'bottom-most');

  const pointer = await beginResize(page, 'bottom', 52, 8);
  const frames = await recordFrames(page, pointer.pointerX, pointer.pointerY, 60);

  expect(scrollDeltas(frames).some((delta) => delta > 0)).toBe(true);
  expect(frames.at(-1)?.tileHeight).toBeGreaterThan((frames[0]?.tileHeight ?? 0) + 300);
  expect(maxHandleDistance(frames)).toBeLessThanOrEqual(3);

  await page.mouse.up();
});

test('keeps the handle under the pointer when the dashboard first overflows during resize', async ({page}) => {
  const fixture = await loadFixture(page, 'fits');

  expect(fixture.scrollerScrollHeight).toBeLessThanOrEqual(fixture.scrollerHeight);

  const pointer = await beginResize(page, 'bottom', 52, 8);
  const frames = await recordFrames(page, pointer.pointerX, pointer.pointerY, 24);

  expect(scrollDeltas(frames).some((delta) => delta > 0)).toBe(true);
  expect(maxHandleDistance(frames)).toBeLessThanOrEqual(3);
  expect(frames.every((frame) => frame.handleVisible)).toBe(true);

  await page.mouse.up();
});

test('starts scrolling when an active resize enters the edge zone', async ({page}) => {
  await loadFixture(page);

  const pointer = await beginResize(page, 'center', 0, 0);
  const centerFrames = await recordFrames(page, pointer.pointerX, pointer.pointerY, 12);

  expect(scrollDeltas(centerFrames).every((delta) => Math.abs(delta) <= 0.1)).toBe(true);

  const edgePointerY = pointer.scrollerBottom - 8;

  await page.mouse.move(pointer.pointerX, edgePointerY);

  const edgeFrames = await recordFrames(page, pointer.pointerX, edgePointerY, 16);

  expect(scrollDeltas(edgeFrames).some((delta) => delta > 0)).toBe(true);
  expect(maxHandleDistance(edgeFrames)).toBeLessThanOrEqual(3);
  expect(edgeFrames.every((frame) => frame.handleVisible)).toBe(true);

  await page.mouse.up();
});
