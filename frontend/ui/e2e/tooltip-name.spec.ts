import {type Page, expect, test} from '@playwright/test';

interface ButtonNode {
  name: string;
  description: string;
}

// The browser's own accessibility tree, not Playwright's emulation: `mndw-button` forwards `aria-describedby` to the
// button inside its shadow root as an element reference, which only the browser resolves.
async function buttons(page: Page): Promise<ButtonNode[]> {
  const session = await page.context().newCDPSession(page);
  const {nodes} = await session.send('Accessibility.getFullAXTree');

  await session.detach();

  return nodes
    .filter((node) => node.role?.value === 'button' && node.ignored !== true)
    .map((node) => ({
      name: String(node.name?.value ?? ''),
      description: String(node.description?.value ?? ''),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

test.beforeEach(async ({page}) => {
  await page.goto('/e2e/fixtures/tooltip-name.html');
  await page.waitForSelector('html[data-ready="true"]');
});

test('a tooltip equal to the control name adds no description, a different one describes the control', async ({page}) => {
  // The description of a tooltip subtree starts with its trigger's own name, then the tooltip text.
  await expect.poll(() => buttons(page)).toEqual([
    {name: 'Layout', description: ''},
    {name: 'Network', description: ''},
    {name: 'Preferences', description: 'Preferences Open the settings page'},
    {name: 'Restart', description: ''},
    {name: 'Restart device', description: 'Restart device Restarts the device immediately'},
    {name: 'Settings', description: ''},
  ]);
});

test('the wrapped controls stay in the accessibility tree and keep their tooltip role', async ({page}) => {
  await expect(page.getByRole('button')).toHaveCount(6);
  await expect(page.getByRole('tooltip')).toHaveCount(6);
});

test('the description follows a change of the name', async ({page}) => {
  const control = page.locator('#same-label mndw-button');

  await control.evaluate((element) => element.setAttribute('aria-label', 'Preferences'));

  await expect.poll(() => buttons(page)).toContainEqual({name: 'Preferences', description: 'Preferences Settings'});

  await control.evaluate((element) => element.setAttribute('aria-label', 'Settings'));

  await expect.poll(() => buttons(page)).toContainEqual({name: 'Settings', description: ''});
});
