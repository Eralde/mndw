/* eslint id-blacklist: 0 */
import {type Page, expect, test} from '@playwright/test';

interface FixtureGeometry {
  x: number | undefined;
  y: number | undefined;
  w: number | undefined;
  h: number | undefined;
}

interface TileHeaderFixture {
  geometry: () => FixtureGeometry;
  savedHeight: () => number | null;
  setContentHeight: (height: number) => void;
  setActions: (labels: string[]) => void;
}

declare global {
  interface Window {
    tileHeaderFixture: TileHeaderFixture;
  }
}

async function geometry(page: Page): Promise<FixtureGeometry> {
  return page.evaluate(() => window.tileHeaderFixture.geometry());
}

test.beforeEach(async ({page}) => {
  await page.goto('/tile-header.html');
  await expect(page.getByRole('heading', {name: 'Tile fit fixture'})).toBeVisible();
});

test('fit height grows and shrinks the tile and saves its new height', async ({page}) => {
  await page.getByRole('button', {name: 'Fit height to content'}).click();

  await expect.poll(async () => (await geometry(page)).h).toBeGreaterThan(3);
  await expect.poll(() => page.evaluate(() => window.tileHeaderFixture.savedHeight())).toBeGreaterThan(3);

  await page.evaluate(() => window.tileHeaderFixture.setContentHeight(42));
  await page.getByRole('button', {name: 'Fit height to content'}).click();

  await expect.poll(async () => (await geometry(page)).h).toBe(2);
  await expect.poll(() => page.evaluate(() => window.tileHeaderFixture.savedHeight())).toBe(2);
});

test('pressing a header action does not drag the tile, while dragging its title moves it', async ({page}) => {
  const beforeAction = await geometry(page);

  await page.getByRole('button', {name: 'Fit height to content'}).click();

  await expect.poll(async () => (await geometry(page)).h).toBeGreaterThan(3);

  const action = page.getByRole('button', {name: 'Fit height to content'});
  const target = page.locator('#grid .grid-stack-item').filter({hasText: 'Drop target'});
  const actionBox = await action.boundingBox();
  const targetBox = await target.boundingBox();

  if (actionBox === null || targetBox === null) {
    throw new Error('Tile action drag fixture boxes are missing');
  }

  await page.mouse.move(actionBox.x + actionBox.width / 2, actionBox.y + actionBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {steps: 8});
  await page.mouse.up();

  const afterAction = await geometry(page);

  expect(afterAction.x).toBe(beforeAction.x);
  expect(afterAction.y).toBe(beforeAction.y);

  const title = page.getByRole('heading', {name: 'Tile fit fixture'});
  const titleBox = await title.boundingBox();

  if (titleBox === null || targetBox === null) {
    throw new Error('Tile drag fixture boxes are missing');
  }

  await page.mouse.move(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {steps: 8});
  await page.mouse.up();

  await expect.poll(async () => {
    const next = await geometry(page);

    return {x: next.x, y: next.y};
  }).not.toEqual({x: beforeAction.x, y: beforeAction.y});
});

test('keeps one header action inline and moves the rest into the overflow menu', async ({page}) => {
  await page.setViewportSize({width: 350, height: 800});
  await page.reload();

  await expect(page.getByRole('button', {name: 'Fit height to content'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Second action'})).toHaveCount(0);
  await expect(page.getByRole('button', {name: 'More actions'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Third action'})).toHaveCount(0);
  await page.getByRole('button', {name: 'More actions'}).click();

  await expect(page.getByRole('menuitem', {name: 'Second action'})).toBeVisible();
  await expect(page.getByRole('menuitem', {name: 'Third action'})).toBeVisible();
});

test('draws a text action as its own name on a wide tile and lists it in the menu on a narrow one', async ({page}) => {
  const action = page.getByRole('button', {name: 'Download log'});

  await expect(action).toBeVisible();
  await expect(page.locator('mndw-button', {hasText: 'Download log'})).not.toHaveAttribute('aria-label', /.+/u);

  await page.setViewportSize({width: 350, height: 800});
  await page.reload();

  await expect(page.getByRole('button', {name: 'Download log'})).toHaveCount(0);
  await page.getByRole('button', {name: 'More actions'}).click();

  await expect(page.getByRole('menuitem', {name: 'Download log'})).toBeVisible();
});

test('splits a new action set on a mounted narrow tile without a resize', async ({page}) => {
  await page.setViewportSize({width: 350, height: 800});
  await page.reload();
  await page.evaluate(() => window.tileHeaderFixture.setActions(['Alpha', 'Beta', 'Gamma']));

  await expect(page.getByRole('button', {name: 'Alpha'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Beta'})).toHaveCount(0);
  await expect(page.getByRole('button', {name: 'More actions'})).toBeVisible();
});

test('draws a danger menu item in the danger color', async ({page}) => {
  await page.setViewportSize({width: 350, height: 800});
  await page.reload();
  await page.getByRole('button', {name: 'More actions'}).click();

  const colors = await page.getByRole('menuitem', {name: 'Clear log'}).evaluate((item) => {
    const probe = document.createElement('span');

    probe.style.color = 'var(--mndw-danger)';

    document.body.append(probe);

    const danger = getComputedStyle(probe).color;

    probe.remove();

    return {item: getComputedStyle(item).color, danger};
  });

  expect(colors.item).toBe(colors.danger);
});
