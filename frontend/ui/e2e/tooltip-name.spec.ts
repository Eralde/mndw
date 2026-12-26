import {type Page, expect, test} from '@playwright/test';

interface AxNode {
  ignored?: boolean;
  role?: {value?: string};
  name?: {value?: string};
  description?: {value?: string};
}

interface ButtonNode {
  name: string;
  description: string;
}

// The browser's own accessibility tree, not Playwright's emulation: `mndw-button` forwards `aria-describedby` to the
// button inside its shadow root as an element reference, which only the browser resolves.
async function axNodes(page: Page): Promise<AxNode[]> {
  const session = await page.context().newCDPSession(page);
  const {nodes} = await session.send('Accessibility.getFullAXTree');

  await session.detach();

  return nodes;
}

async function buttons(page: Page): Promise<ButtonNode[]> {
  const nodes = await axNodes(page);

  return nodes
    .filter((node) => node.role?.value === 'button' && node.ignored !== true)
    .map((node) => ({
      name: node.name?.value ?? '',
      description: node.description?.value ?? '',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

test.beforeEach(async ({page}) => {
  await page.goto('/e2e/fixtures/tooltip-name.html');
  await page.waitForSelector('html[data-ready="true"]');
});

test('a tooltip equal to the control name adds no description, a different one describes the control', async ({page}) => {
  // The description is the tooltip text alone, never the trigger's own name in front of it.
  await expect.poll(() => buttons(page)).toEqual([
    {name: 'Help', description: 'Explains the field'},
    {name: 'Layout', description: ''},
    {name: 'Network', description: ''},
    {name: 'Preferences', description: 'Open the settings page'},
    {name: 'Restart', description: ''},
    {name: 'Restart device', description: 'Restarts the device immediately'},
    {name: 'Settings', description: ''},
  ]);
});

test('the tooltip role is on the description the trigger points at, not on the host around the control', async ({page}) => {
  await expect(page.getByRole('button')).toHaveCount(7);
  await expect(page.locator('mndw-tooltip[role]')).toHaveCount(0);
  await expect(page.locator('[role="tooltip"]')).toHaveCount(8);

  // The description is hidden, so the tree holds no tooltip that contains a control.
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  expect((await axNodes(page)).filter((node) => node.role?.value === 'tooltip' && node.ignored !== true)).toEqual([]);
});

test('the closed bubble is not in the accessibility tree and does not join an ancestor name', async ({page}) => {
  const nodes = await axNodes(page);
  const texts = nodes
    .filter((node) => node.ignored !== true)
    .map((node) => node.name?.value ?? '');

  expect(texts.filter((text) => text.includes('Bubble text'))).toEqual([]);

  const link = nodes.find((node) => node.role?.value === 'link' && node.ignored !== true);

  expect(link?.name?.value).toBe('Open the field');
  await expect(page.locator('#in-link [part="tooltip"]')).toHaveAttribute('aria-hidden', 'true');
});

test('the description follows a change of the name', async ({page}) => {
  const control = page.locator('#same-label mndw-button');

  await control.evaluate((element) => element.setAttribute('aria-label', 'Preferences'));

  await expect.poll(() => buttons(page)).toContainEqual({name: 'Preferences', description: 'Settings'});

  await control.evaluate((element) => element.setAttribute('aria-label', 'Settings'));

  await expect.poll(() => buttons(page)).toContainEqual({name: 'Settings', description: ''});
});

test('the description stays the text alone when the trigger is rendered again', async ({page}) => {
  const tooltip = page.locator('#other-text');

  // A framework re-render: the trigger is swapped for a new node, then every child of the host is replaced.
  await tooltip.evaluate((element) => {
    const swapped = document.createElement('button');

    swapped.textContent = 'Restart now';

    element.querySelector('button')?.replaceWith(swapped);
  });

  await expect.poll(() => buttons(page)).toContainEqual({
    name: 'Restart now',
    description: 'Restarts the device immediately',
  });

  await tooltip.evaluate((element) => {
    const replaced = document.createElement('button');

    replaced.textContent = 'Reboot';

    element.replaceChildren(replaced);
  });

  await expect.poll(() => buttons(page)).toContainEqual({
    name: 'Reboot',
    description: 'Restarts the device immediately',
  });
});
