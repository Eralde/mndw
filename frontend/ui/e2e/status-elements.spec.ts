import {type Page, expect, test} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/status-elements.html';

test.beforeEach(async ({page}) => {
  await page.goto(FIXTURE);
  await page.waitForSelector('html[data-ready="true"]');
});

async function accessibilityNode(
  page: Page,
  selector: string,
  shadowSelector?: string,
): Promise<{role: string; name: string}> {
  const session = await page.context().newCDPSession(page);

  try {
    const {root} = await session.send('DOM.getDocument', {depth: -1, pierce: true});
    const host = await session.send('DOM.querySelector', {nodeId: root.nodeId, selector});
    let nodeId = host.nodeId;

    if (shadowSelector !== undefined) {
      const {node} = await session.send('DOM.describeNode', {nodeId, depth: -1, pierce: true});
      const shadowRoot = node.shadowRoots?.[0];

      if (shadowRoot === undefined) {
        throw new Error(`Missing shadow root for ${selector}`);
      }

      const target = await session.send('DOM.querySelector', {nodeId: shadowRoot.nodeId, selector: shadowSelector});

      nodeId = target.nodeId;
    }

    const {nodes} = await session.send('Accessibility.getPartialAXTree', {nodeId, fetchRelatives: false});
    const axNode = nodes[0];

    return {
      role: String(axNode?.role?.value ?? ''),
      name: String(axNode?.name?.value ?? ''),
    };
  } finally {
    await session.detach();
  }
}

test('announces spinner loading label as a status', async ({page}) => {
  const spinner = page.locator('mndw-spinner');

  await expect(spinner).toBeVisible();
  await expect.poll(() => accessibilityNode(page, 'mndw-spinner')).toEqual({role: 'status', name: 'Loading…'});
});

test('exposes status-dot state text visually and as its accessible name', async ({page}) => {
  const dot = page.locator('mndw-status-dot[state="warning"]');

  await expect(dot).toBeVisible();
  await expect(dot).toHaveAttribute('state', 'warning');
  await expect(page.getByText('Backend is retrying')).toBeVisible();
  await expect.poll(() => accessibilityNode(page, 'mndw-status-dot[state="warning"]'))
    .toEqual({role: 'image', name: 'Backend is retrying'});
});

test('exposes the same status names in the light theme', async ({page}) => {
  await page.locator('html').evaluate((element) => {
    element.dataset.theme = 'light';
  });

  const spinner = page.locator('mndw-spinner');
  const dot = page.locator('mndw-status-dot[state="warning"]');

  await expect(spinner).toBeVisible();
  await expect(dot).toBeVisible();
  await expect(dot).toHaveAttribute('state', 'warning');
  await expect(page.getByText('Backend is retrying')).toBeVisible();
  await expect.poll(() => accessibilityNode(page, 'mndw-spinner')).toEqual({role: 'status', name: 'Loading…'});
  await expect.poll(() => accessibilityNode(page, 'mndw-status-dot[state="warning"]'))
    .toEqual({role: 'image', name: 'Backend is retrying'});
});

test('lets an authored aria-label name the custom status role', async ({page}) => {
  await page.locator('mndw-spinner').evaluate((element) => {
    element.setAttribute('aria-label', 'Owner supplied name');
  });

  await expect.poll(() => accessibilityNode(page, 'mndw-spinner'))
    .toEqual({role: 'status', name: 'Owner supplied name'});
});

test('hides a duplicate status label from the accordion trigger name', async ({page}) => {
  const trigger = page.locator('mndw-accordion-item').locator('[part="trigger"]');

  await expect(trigger).toBeVisible();
  await expect.poll(() => accessibilityNode(page, 'mndw-accordion-item', '[part="trigger"]'))
    .toEqual({role: 'button', name: 'Network Tools v1.0.0'});
});
