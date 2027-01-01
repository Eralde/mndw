/* eslint id-blacklist: 0 */
import {type Page, expect, test} from '@playwright/test';

interface FixtureSize {
  layout: 'grid' | 'mobile';
  width: number;
  height: number | null;
  widthClass: 'narrow' | 'medium' | 'wide';
  heightClass: 'short' | 'medium' | 'tall' | 'auto';
  grid: {w: number; h: number} | null;
}

interface TileSizeFixture {
  setBox: (box: {width: number; height?: number}) => void;
  setLayout: (layout: 'grid' | 'mobile') => void;
  size: () => FixtureSize;
  attributes: () => {layout?: string; width?: string; height?: string};
  probes: () => {
    light: string;
    insideShadowOfMount: string;
    insideShadowOfChild: string;
    hostSelectorOnMount: boolean;
  };
  overhang: () => {left: number; top: number; width: number; hitsChild: boolean};
}

declare global {
  interface Window {
    tileSizeFixture: TileSizeFixture;
  }
}

// The cut-offs in px at the 16px root font: 22.5rem, 37.5rem, 12.5rem, 25rem.
const widthCases = [
  {width: 359, expected: 'narrow'},
  {width: 360, expected: 'medium'},
  {width: 599, expected: 'medium'},
  {width: 600, expected: 'wide'},
] as const;
const heightCases = [
  {height: 199, expected: 'short'},
  {height: 200, expected: 'medium'},
  {height: 399, expected: 'medium'},
  {height: 400, expected: 'tall'},
] as const;

async function setBox(page: Page, box: {width: number; height?: number}): Promise<void> {
  await page.evaluate((next) => window.tileSizeFixture.setBox(next), box);
}

test.beforeEach(async ({page}) => {
  await page.goto('/tile-size.html');
  await page.waitForFunction(() => window.tileSizeFixture !== undefined);
});

for (const {width, expected} of widthCases) {
  test(`width ${width}px is ${expected} in the size, the attribute and every container query`, async ({page}) => {
    await setBox(page, {width, height: 300});
    await expect.poll(() => page.evaluate(() => window.tileSizeFixture.size().width)).toBe(width);

    const size = await page.evaluate(() => window.tileSizeFixture.size());
    const attributes = await page.evaluate(() => window.tileSizeFixture.attributes());
    const probes = await page.evaluate(() => window.tileSizeFixture.probes());

    expect(size.widthClass).toBe(expected);
    expect(attributes.width).toBe(expected);
    expect(probes.light).toBe(expected);
    expect(probes.insideShadowOfMount).toBe(expected);
    expect(probes.insideShadowOfChild).toBe(expected);
    expect(probes.hostSelectorOnMount).toBe(expected === 'narrow');
  });
}

for (const {height, expected} of heightCases) {
  test(`height ${height}px is ${expected} in the size and the attribute`, async ({page}) => {
    await setBox(page, {width: 480, height});
    await expect.poll(() => page.evaluate(() => window.tileSizeFixture.size().height)).toBe(height);

    const size = await page.evaluate(() => window.tileSizeFixture.size());
    const attributes = await page.evaluate(() => window.tileSizeFixture.attributes());

    expect(size.heightClass).toBe(expected);
    expect(attributes.height).toBe(expected);
    expect(attributes.layout).toBe('grid');
    expect(size.grid).toEqual({w: 4, h: 4});
  });
}

test('a position: fixed child of the container is placed by the viewport and is not clipped', async ({page}) => {
  await setBox(page, {width: 300, height: 200});
  await expect.poll(() => page.evaluate(() => window.tileSizeFixture.size().width)).toBe(300);

  const overhang = await page.evaluate(() => window.tileSizeFixture.overhang());

  expect(overhang.left).toBe(0);
  expect(overhang.top).toBe(0);
  expect(overhang.width).toBe(500);
  expect(overhang.hitsChild).toBe(true);
});

test('the mobile layout has no height: null, auto, no grid; going back restores them', async ({page}) => {
  await setBox(page, {width: 340, height: 300});
  await expect.poll(() => page.evaluate(() => window.tileSizeFixture.size().width)).toBe(340);
  await page.evaluate(() => window.tileSizeFixture.setLayout('mobile'));

  const mobile = await page.evaluate(() => window.tileSizeFixture.size());
  const mobileAttributes = await page.evaluate(() => window.tileSizeFixture.attributes());

  expect(mobile).toMatchObject({layout: 'mobile', width: 340, height: null, widthClass: 'narrow', heightClass: 'auto'});
  expect(mobile.grid).toBeNull();
  expect(mobileAttributes).toEqual({layout: 'mobile', width: 'narrow', height: 'auto'});

  await page.evaluate(() => window.tileSizeFixture.setLayout('grid'));
  await setBox(page, {width: 340, height: 300});
  await expect.poll(() => page.evaluate(() => window.tileSizeFixture.size().height)).toBe(300);

  const grid = await page.evaluate(() => window.tileSizeFixture.size());

  expect(grid).toMatchObject({layout: 'grid', heightClass: 'medium', grid: {w: 4, h: 4}});
});

test('a size measured in between is corrected when the container returns to the size the observer reported', async ({page}) => {
  await setBox(page, {width: 340, height: 300});
  await expect.poll(() => page.evaluate(() => window.tileSizeFixture.size().height)).toBe(300);

  // The layout switch measures the container at the mobile layout's own height. The container is back at 340 × 300
  // before the next frame, so the observer sees the size it last reported and stays quiet.
  await page.evaluate(() => {
    const fixture = window.tileSizeFixture;

    fixture.setLayout('mobile');
    fixture.setLayout('grid');
    fixture.setBox({width: 340, height: 300});
  });
  await expect.poll(() => page.evaluate(() => window.tileSizeFixture.size().height)).toBe(300);
});
