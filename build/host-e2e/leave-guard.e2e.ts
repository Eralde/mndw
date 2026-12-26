import {type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    leaveGuardPopUrls?: string[];
    leaveGuardCheckCount: number;
  }
}

async function openPageAFrom(page: Page, path: '/b' | '/c'): Promise<void> {
  await page.goto(path);
  await page.getByTestId('link-a').click();
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();
}

async function trackPopstateLocations(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.leaveGuardPopUrls = [];

    window.addEventListener(
      'popstate',
      () => {
        window.leaveGuardPopUrls?.push(`${location.pathname}${location.search}${location.hash}`);
      },
    );
  });
}

async function answer(page: Page, decision: 'leave' | 'stay'): Promise<void> {
  await page.getByTestId(decision === 'leave' ? 'answer-leave' : 'answer-stay').click();
}

test('a stay answer keeps menu navigation on the same entry', async ({page}) => {
  await page.goto('/a');

  const url = page.url();
  const historyLength = await page.evaluate(() => history.length);

  await page.getByTestId('link-b').click();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await answer(page, 'stay');

  await expect(page).toHaveURL(url);
  await expect.poll(() => page.evaluate(() => history.length)).toBe(historyLength);
});

test('an async leave answer adds one entry and keeps the clicked query spelling', async ({page}) => {
  await page.goto('/a');

  const historyLength = await page.evaluate(() => history.length);

  await page.getByTestId('link-b').click();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await answer(page, 'leave');

  await expect(page).toHaveURL(/\/b\?node=007$/);
  await expect.poll(() => page.evaluate(() => window.leaveGuardCheckCount)).toBe(1);
  await expect.poll(() => page.evaluate(() => history.length)).toBe(historyLength + 1);
});

test('Back completes when a guarded page allows leaving immediately', async ({page}) => {
  await openPageAFrom(page, '/b');
  await page.getByTestId('answer-immediately').click();

  await page.goBack();

  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();
  await expect(page).toHaveURL(/\/b$/);
  await expect.poll(() => page.evaluate(() => window.leaveGuardCheckCount)).toBe(1);
});

test('Forward completes when a guarded page allows leaving immediately', async ({page}) => {
  await page.goto('/c');
  await page.getByTestId('link-a').click();
  await page.getByTestId('link-b').click();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await answer(page, 'leave');
  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();

  await page.goBack();
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();

  const checksBeforeForward = await page.evaluate(() => window.leaveGuardCheckCount);

  await page.getByTestId('answer-immediately').click();
  await page.goForward();

  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();
  await expect(page).toHaveURL(/\/b\?node=007$/);
  await expect.poll(() => page.evaluate(() => window.leaveGuardCheckCount)).toBe(checksBeforeForward + 1);
});

test('Back stays on the page while asking, then forward and back still traverse', async ({page}) => {
  await openPageAFrom(page, '/b');
  await trackPopstateLocations(page);

  const historyLength = await page.evaluate(() => history.length);

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect.poll(() => page.evaluate(() => window.leaveGuardPopUrls ?? [])).toContain('/a');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'stay');

  await page.goForward();
  await expect(page.getByTestId('active-checks')).toHaveText('0');
  await expect(page).toHaveURL(/\/a$/);

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'leave');
  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();

  await page.goForward();
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'leave');
  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.length)).toBe(historyLength);
});

test('Back with a leave answer reaches the previous entry and Forward returns to the page', async ({page}) => {
  await openPageAFrom(page, '/b');

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'leave');
  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();

  await page.goForward();
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();
});

test('a Router remount keeps the current stamp for Back, Stay, Leave, and Forward', async ({page}) => {
  await openPageAFrom(page, '/b');
  await page.getByTestId('remount-router').click();
  await expect(page.getByRole('heading', {name: 'Page A'})).toHaveCount(1);

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'stay');
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'leave');
  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();

  await page.goForward();
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();
});

test('Back replay uses the current position after an own-page push', async ({page}) => {
  await page.goto('/c');
  await page.getByTestId('link-b').click();
  await page.getByTestId('link-a').click();
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await page.getByTestId('link-own').click();
  await expect(page).toHaveURL(/\/a#saved$/);
  await answer(page, 'leave');

  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();
  await expect(page).toHaveURL(/\/b$/);
});

test('two quick Back presses leave only one check open', async ({page}) => {
  await page.goto('/c');
  await page.getByTestId('link-b').click();
  await page.getByTestId('link-a').click();
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();

  await page.evaluate(() => {
    history.back();
    history.back();
  });
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'stay');

  await expect(page.getByTestId('active-checks')).toHaveText('0');
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();
});

test('history stamps survive reload and still guard Back', async ({page}) => {
  await openPageAFrom(page, '/c');
  await page.reload();

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'stay');
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();
});

test('Back from a stamped router hash entry on the same page does not ask', async ({page}) => {
  await openPageAFrom(page, '/b');
  await page.getByTestId('link-hash').click();
  await expect(page).toHaveURL(/\/a#x$/);

  await page.goBack();

  await expect(page).toHaveURL(/\/a$/);
  await expect(page.getByTestId('check-count')).toHaveText('0');
  await expect(page.getByTestId('active-checks')).toHaveText('0');

  await page.goBack();
  await expect(page.getByTestId('active-checks')).toHaveText('1');
  await expect(page).toHaveURL(/\/a$/);
  await answer(page, 'stay');
});

test('a pre-stamp history entry remains traversable without a check', async ({page}) => {
  await page.addInitScript(() => {
    history.pushState(null, '', '/a');
  });
  await page.goto('/b');
  await expect(page.getByRole('heading', {name: 'Page A'})).toBeVisible();

  await page.goBack();

  await expect(page.getByRole('heading', {name: 'Page B'})).toBeVisible();
  await expect(page).toHaveURL(/\/b$/);
});
