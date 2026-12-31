import {type Locator, type Page, expect, test} from '@playwright/test';
import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  NDW2_AFTER_LOAD_BASE_URL,
  NDW2_BASE_URL,
  NDW2_EVAL_BASE_URL,
  NDW2_LATE_BASE_URL,
  NDW4_BASE_URL,
  REPO_ROOT,
} from './stage.js';

const USERNAME = 'admin';
const PASSWORD = 'mndw-csp-e2e-password';
const TTYD_BIN = '/opt/bin/ttyd';
const BUILTIN_DIST = path.join(REPO_ROOT, 'plugins', 'builtin', 'dist');
const CLI_ENTRY = path.join(REPO_ROOT, 'tooling', 'cli', 'src', 'index.ts');
const CLI_MODULES = path.join(REPO_ROOT, 'tooling', 'cli', 'node_modules');
const T7_TEXT = 'This plugin runs code that mndw blocks for security. Update the plugin or contact its author.';
const WORKER_VIOLATION_PREFIX = '__mndw_csp_e2e_worker_violation__';
// A plugin can fail or break the policy some time after it shows its content; every "nothing happened" check waits this
// long first.
const SETTLE_MS = 1_500;
const TERMINAL_INPUT = 'qzx';
// Printed, because the list reporter does not show annotations and nothing else says what this suite left out.
const NOT_CHECKED_TEMPERATURE =
  'csp-e2e: NOT CHECKED: the temperature chart with data (it needs the daemon\'s telemetry, which needs a real controller)';
// The listener must run before anything else in the worker, so it is put in front of the worker script itself.
const WORKER_LISTENER = `self.addEventListener('securitypolicyviolation', (event) => {
  console.warn('${WORKER_VIOLATION_PREFIX}' + JSON.stringify({
    blockedURI: event.blockedURI,
    effectiveDirective: event.effectiveDirective,
    disposition: event.disposition,
    sourceFile: event.sourceFile,
  }));
});
`;
// WebKit prints this for every page with a report-only policy. The policy still works there (it reports violations as
// events and console messages); the note is about a reporting endpoint, which the host does not use.
const REPORT_ONLY_NOTE = 'was delivered in report-only mode, but does not specify a \'report-to\'';
const WASM_CSP_ERROR = /^CompileError: .*(CSP|Content Security Polic)/i;
const NOT_CHECKED_WEBKIT_WORKER =
  'csp-e2e: NOT CHECKED: a policy violation inside a worker in WebKit (it sends no securitypolicyviolation event from a worker)';
const WORKER_SCRIPT = /\/assets\/[^/?]*\.worker-[^/?]*\.js(\?.*)?$/;

interface CapturedViolation {
  blockedURI: string;
  effectiveDirective: string;
  disposition: string;
  sourceFile: string;
}

interface CspWindow extends Window {
  __mndwCspE2eReport?: (violation: CapturedViolation) => void;
  __mndwCspE2eWasmError?: (error: string) => void;
}

interface Collected {
  readonly violations: CapturedViolation[];
  readonly messages: string[];
  // Appended to the worker script after the listener: the control for a violation at worker start.
  workerTail: string;
}

const collected = new WeakMap<Page, Collected>();

function collectedOf(page: Page): Collected {
  const found = collected.get(page);

  if (found === undefined) {
    throw new Error('The page has no violation collector');
  }

  return found;
}

function manifestList(): Array<Record<string, unknown> & {name: string; label: string; type: string}> {
  return readdirSync(BUILTIN_DIST, {withFileTypes: true})
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const manifestPath = path.join(BUILTIN_DIST, entry.name, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

      if (
        typeof manifest.name !== 'string' || typeof manifest.label !== 'string' || typeof manifest.type !== 'string'
      ) {
        throw new Error(`${manifestPath} has no name, label or type`);
      }

      return manifest as Record<string, unknown> & {name: string; label: string; type: string};
    });
}

async function login(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl);
  await page.getByRole('textbox', {name: 'Username'}).fill(USERNAME);
  await page.getByRole('textbox', {name: 'Password'}).fill(PASSWORD);
  await page.getByRole('button', {name: 'Log in'}).click();
  await expect(page.getByRole('button', {name: 'Add widget'})).toBeVisible();
}

// The page-side listener reports each event to the test process, so a full page load does not lose earlier events.
function violations(page: Page): CapturedViolation[] {
  return collectedOf(page).violations;
}

function policyMessages(page: Page): string[] {
  return collectedOf(page).messages;
}

interface ViolationReport {
  readonly violations: CapturedViolation[];
  readonly messages: string[];
}

// The one place that reads the lists for "nothing was blocked": events can arrive after the last action.
async function settledReport(page: Page): Promise<ViolationReport> {
  await page.waitForTimeout(SETTLE_MS);

  return {violations: [...violations(page)], messages: [...policyMessages(page)]};
}

async function expectNoViolations(page: Page, label = 'page', soft = false): Promise<void> {
  const report = await settledReport(page);
  const check = soft ? expect.soft : expect;

  check(report.violations, `${label}: violations`).toEqual([]);
  check(report.messages, `${label}: console policy messages`).toEqual([]);
}

// A plugin that opened is clean when, after the settle time, it shows no failure notice and caused no violation.
async function expectPluginClean(page: Page, label: string): Promise<void> {
  const report = await settledReport(page);

  await expect(page.locator('.mndw-grid-tile__notice--plugin-load-failed'), `${label}: widget notice`).toHaveCount(0);
  await expect(page.locator('.mndw-page-plugin__notice[role="alert"]'), `${label}: page notice`).toHaveCount(0);
  expect(report.violations, `${label}: violations`).toEqual([]);
  expect(report.messages, `${label}: console policy messages`).toEqual([]);
}

// Runs a check that is supposed to fail and returns what it said, so a control can name the failure it expects.
async function failureOf(run: () => Promise<void>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }

  return '';
}

// `mndw dev` runs the daemon below it; when the CLI is stopped early the daemon can outlive it, so the daemon of this
// test (found by its own port) is stopped as well.
async function stopDevProcess(child: ChildProcess, daemonPort: number): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const kill = setTimeout(
        () => {
          if (child.pid !== undefined) {
            process.kill(-child.pid, 'SIGKILL');
          }
        },
        5_000,
      );

      child.once(
        'exit',
        () => {
          clearTimeout(kill);
          resolve();
        },
      );
      child.kill('SIGINT');
    });
  }

  try {
    execFileSync('pkill', ['-f', `mndwd --listen 127\\.0\\.0\\.1:${daemonPort} `]);
  } catch (_error) {
    // pkill exits with 1 when nothing is left to stop.
  }
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

async function openWidget(page: Page, label: string): Promise<Locator> {
  await page.getByRole('button', {name: 'Add widget'}).click();
  // A button's name is the label followed by the description, and one label can start another (Clients, MWS).
  await page.getByRole('dialog').getByRole('button', {name: new RegExp(`^${escapeRegExp(label)}\\s`)})
    .click();

  // The tile title is the plugin's own heading; the manifest label stays on the attribute.
  const tile = page.locator('.mndw-grid-tile')
    .filter({has: page.locator(`.mndw-grid-tile__title[data-manifest-label="${label}"]`)})
    .last();

  await expect(tile).toBeVisible();
  // The frame shows before the plugin does; its own content (or the notice that replaces it) is what the checks wait for.
  await expect(tile.locator('.mndw-grid-tile__mount > :not(mndw-spinner)').first()).toBeAttached();

  return tile;
}

async function openTileSettings(page: Page, tile: Locator): Promise<void> {
  const settings = tile.getByRole('button', {name: /settings/i});

  if (await settings.count() > 0) {
    await settings.first().click();
  } else {
    await tile.locator('.mndw-header-actions__more').click();
    await page.getByRole('menuitem', {name: /settings/i}).click();
  }

  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
}

// A terminal step that fails has to say why. The page shows its own error, and the daemon keeps what the backend and
// ttyd wrote to stderr; neither reaches the log of a CI run, so they are read here.
async function terminalReport(page: Page): Promise<string> {
  const lines: string[] = [];
  const alerts = await page.getByRole('alert').allInnerTexts();

  lines.push(`terminal page alerts: ${JSON.stringify(alerts)}`);

  try {
    const response = await page.request.post(
      new URL('/api/mndw/diagnostics/export', NDW2_BASE_URL).href,
      {headers: {'X-Mndw-Csrf': '1'}},
    );
    const report = await response.json() as {
      mndwd?: {logTail?: string};
      plugins?: Array<{pluginId: string; supervisor: unknown}>;
    };

    const logLines = (report.mndwd?.logTail ?? '').split('\n');

    lines.push(
      `terminal backend: ${JSON.stringify(report.plugins?.find((plugin) => plugin.pluginId === 'terminal-page'))}`,
    );
    lines.push(`daemon log tail:\n${logLines.slice(-30).join('\n')}`);
  } catch (error) {
    lines.push(`diagnostics were not readable: ${String(error)}`);
  }

  return lines.join('\n');
}

async function downloadText(page: Page, buttonName: string): Promise<string> {
  const downloadPromise = page.waitForEvent('download');

  await page.getByRole('button', {name: buttonName}).click();

  const download = await downloadPromise;
  const downloadPath = await download.path();

  if (downloadPath === null) {
    throw new Error(`${buttonName} did not produce a download file`);
  }

  return readFileSync(downloadPath, 'utf8');
}

// Every browser rejects the compile with a CompileError that names the policy. WebKit sends no event or console message
// for it (its only trace is this error), so the error is the one signal all three browsers share.
async function watchWasmErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];

  await page.exposeFunction(
    '__mndwCspE2eWasmError',
    (error: string) => {
      errors.push(error);
    },
  );
  await page.addInitScript(() => {
    const target = window as CspWindow;

    for (const name of ['compile', 'instantiate'] as const) {
      const original = WebAssembly[name] as (...args: unknown[]) => Promise<unknown>;
      const wrapped = function(this: unknown, ...args: unknown[]): Promise<unknown> {
        const result = original.apply(this, args);

        result.catch((error: unknown) => {
          const failure = error instanceof Error ? error : new Error(String(error));

          target.__mndwCspE2eWasmError?.(`${failure.name}: ${failure.message}`);
        });

        return result;
      };

      Reflect.set(WebAssembly, name, wrapped);
    }
  });

  return errors;
}

test.beforeEach(async ({page}) => {
  const state: Collected = {violations: [], messages: [], workerTail: ''};

  collected.set(page, state);
  page.on(
    'console',
    (message) => {
      const text = message.text();

      if (text.startsWith(WORKER_VIOLATION_PREFIX)) {
        state.violations.push(JSON.parse(text.slice(WORKER_VIOLATION_PREFIX.length)) as CapturedViolation);
      } else if (text.includes(REPORT_ONLY_NOTE)) {
        // Not a violation: test 6 shows WebKit still reports the violations of that policy.
      } else if (/content security policy|violat|unsafe-eval/i.test(text)) {
        const location = message.location();
        const suffix = location.url.length > 0 ? ` (${location.url}:${location.lineNumber})` : '';

        state.messages.push(`${text}${suffix}`);
      }
    },
  );
  await page.route(
    WORKER_SCRIPT,
    async (route) => {
      const response = await route.fetch();
      const headers = {...response.headers()};

      // The body is rewritten as plain text, so the stored encoding and length no longer describe it.
      delete headers['content-encoding'];
      delete headers['content-length'];

      await route.fulfill({
        status: response.status(),
        headers,
        body: `${WORKER_LISTENER}${await response.text()}\n${state.workerTail}\n`,
      });
    },
  );
  await page.exposeFunction(
    '__mndwCspE2eReport',
    (violation: CapturedViolation) => {
      state.violations.push(violation);
    },
  );
  await page.addInitScript(() => {
    const target = window as CspWindow;

    window.addEventListener(
      'securitypolicyviolation',
      (event) => {
        target.__mndwCspE2eReport?.({
          blockedURI: event.blockedURI,
          effectiveDirective: event.effectiveDirective,
          disposition: event.disposition,
          sourceFile: event.sourceFile,
        });
      },
    );
  });
});

test('1. NDW2 and NDW4 login pass password-proof checks without CSP violations', async ({page}) => {
  for (const baseUrl of [NDW2_BASE_URL, NDW4_BASE_URL]) {
    await login(page, baseUrl);
    await expectNoViolations(page, baseUrl);
  }
});

test('2. NDW2 and NDW4 login fail and report CSP when wasm-unsafe-eval is removed', async ({page, browserName}) => {
  const wasmErrors = await watchWasmErrors(page);

  await page.route(
    '**/*',
    async (route) => {
      const url = new URL(route.request().url());

      if (url.pathname !== '/') {
        await route.fallback();

        return;
      }

      const response = await route.fetch();
      const headers = {...response.headers()};
      const policy = headers['content-security-policy'];

      if (policy !== undefined) {
        headers['content-security-policy'] = policy.replaceAll('\'wasm-unsafe-eval\'', '');
      }

      await route.fulfill({response, headers});
    },
  );

  for (const baseUrl of [NDW2_BASE_URL, NDW4_BASE_URL]) {
    // The first login's violation stays in the list: only what this login adds counts.
    const before = violations(page).length;
    const wasmBefore = wasmErrors.length;

    await page.goto(baseUrl);
    await page.getByRole('textbox', {name: 'Username'}).fill(USERNAME);
    await page.getByRole('textbox', {name: 'Password'}).fill(PASSWORD);
    await page.getByRole('button', {name: 'Log in'}).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect.poll(
      () => wasmErrors.slice(wasmBefore).some((error) => WASM_CSP_ERROR.test(error)),
      {message: `${baseUrl}: a WebAssembly compile error that names the policy`},
    ).toBe(true);

    if (browserName !== 'webkit') {
      await expect.poll(
        () => {
          const events = violations(page).slice(before);

          return events.some((event) => event.effectiveDirective === 'script-src' && event.disposition === 'enforce');
        },
        {message: `${baseUrl}: a script-src violation from this login`},
      ).toBe(true);
    }

    await expect(page.getByRole('button', {name: 'Add widget'})).toHaveCount(0);
  }
});

test('3. every builtin plugin directory opens as its declared page or widget', async ({page}) => {
  test.setTimeout(180_000);

  await login(page, NDW2_BASE_URL);

  const manifests = manifestList();

  expect(manifests.length).toBeGreaterThan(0);

  for (const manifest of manifests) {
    if (manifest.type === 'widget' || manifest.widget !== undefined) {
      await page.goto(NDW2_BASE_URL);
      await openWidget(page, manifest.label);
      await expectPluginClean(page, `${manifest.name} widget`);
    }

    if (manifest.type === 'page' && typeof manifest.route === 'string') {
      await page.goto(new URL(manifest.route, NDW2_BASE_URL).href);
      await expect(page.locator('.mndw-page-plugin__mount > :not(mndw-spinner)').first()).toBeAttached();
      await expectPluginClean(page, `${manifest.name} page`);
    }
  }
});

// The controls: the checks of test 3 and of the worker listener must turn red for each late problem, or "clean" means
// nothing. Each control runs the same check against a plugin that misbehaves on purpose.
test('3.1 control: a plugin that fails after it opens is reported', async ({page}) => {
  await login(page, NDW2_LATE_BASE_URL);

  const message = await failureOf(async () => {
    await openWidget(page, 'CSP Late Failure');
    await expectPluginClean(page, 'CSP Late Failure');
  });

  expect(message).toContain('plugin-load-failed');
});

test('3.2 control: a violation after the plugin opens is reported', async ({page}) => {
  await login(page, NDW2_LATE_BASE_URL);

  const message = await failureOf(async () => {
    await openWidget(page, 'CSP Late Violation');
    await expectPluginClean(page, 'CSP Late Violation');
  });

  expect(message).toContain('violations');
  expect(message).toContain('script-src');
});

test('3.3 control: a violation while a worker starts is reported', async ({page, browserName}) => {
  if (browserName === 'webkit') {
    // WebKit blocks the eval in the worker (it throws an EvalError) but dispatches no securitypolicyviolation event
    // there and writes no console message, so the listener has nothing to forward and the check cannot turn red.
    console.log(NOT_CHECKED_WEBKIT_WORKER);
    test.info().annotations.push({type: 'not-run', description: 'WebKit sends no violation event from a worker'});
    test.skip(true, 'WebKit sends no securitypolicyviolation event from a worker');
  }

  collectedOf(page).workerTail = 'try { eval(\'1\'); } catch (_error) {}';

  await login(page, NDW2_BASE_URL);

  const message = await failureOf(async () => {
    await openWidget(page, 'Clock');
    await expectPluginClean(page, 'Clock');
  });

  expect(message).toContain('ticker-pool.worker');
});

test('4. chart, settings, MWS, terminal, DNS and log actions load without CSP violations', async ({page}) => {
  await login(page, NDW2_BASE_URL);

  const internet = await openWidget(page, 'Internet');

  await expect(internet.getByRole('img', {name: /^Traffic of /}).first()).toBeVisible();

  const traffic = await openWidget(page, 'TX/RX Traffic');

  await traffic.getByRole('button', {name: 'Interface'}).click();
  await page.getByRole('option').first()
    .click();
  await expect(traffic.getByRole('img').first()).toBeVisible();

  // The device has no telemetry in this setup (background device access needs a real controller token), so the
  // temperature widget can only show its frame: the chart itself is never reached here.
  const temperature = await openWidget(page, 'Temperature');

  await expect(temperature.getByRole('radiogroup', {name: 'History range'})).toBeVisible();
  console.log(NOT_CHECKED_TEMPERATURE);

  for (const label of ['Ports', 'Clients']) {
    const tile = await openWidget(page, label);

    await openTileSettings(page, tile);
  }

  await openTileSettings(page, traffic);

  // The terminal backend starts `/opt/bin/ttyd` (the path is fixed, a plugin child gets no override) and the Entware
  // console runs `/opt/bin/sh`; the Device CLI needs the device's `ndmc`. CI links both. On a machine without ttyd
  // the step cannot run, and the test says so instead of passing silently.
  if (existsSync(TTYD_BIN)) {
    await page.goto(new URL('/terminal', NDW2_BASE_URL).href);
    await page.getByRole('button', {name: 'Entware shell'}).click();

    try {
      await expect(page.getByText('Connected', {exact: true})).toBeVisible();
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${await terminalReport(page)}`);
    }

    await page.locator('.xterm-helper-textarea').pressSequentially(TERMINAL_INPUT);
    await expect(page.locator('.xterm-rows')).toContainText(TERMINAL_INPUT);
  } else {
    console.log(`csp-e2e: NOT CHECKED: the terminal needs ${TTYD_BIN}, which is not installed here`);
    test.info().annotations.push({type: 'not-run', description: `terminal step needs ${TTYD_BIN}`});
  }

  await page.goto(NDW2_BASE_URL);

  const dns = await openWidget(page, 'DNS Lookup');

  await dns.getByRole('textbox').fill('router.example');
  await dns.getByRole('button', {name: 'Lookup', exact: true}).click();
  await expect(dns.locator('.dns-lookup-widget__status')).not.toBeEmpty();

  await page.goto(new URL('/system-log', NDW2_BASE_URL).href);
  await downloadText(page, 'Download log');

  await page.goto(NDW2_BASE_URL);

  const eventLogger = await openWidget(page, 'Event Logger');
  const eventDownload = eventLogger.getByRole('button', {name: 'Download log'});

  await expect(eventDownload).toBeVisible();

  const eventDownloadPromise = page.waitForEvent('download');

  await eventDownload.click();

  const eventLog = await eventDownloadPromise;

  expect(eventLog.suggestedFilename()).toMatch(/^mndw-events-.*\.json$/);

  // The MWS backend runs only with background device access on and the write grant given to the plugin.
  const csrf = {'X-Mndw-Csrf': '1'};
  const enabled = await page.request.put(
    new URL('/api/mndw/rci-session/enabled', NDW2_BASE_URL).href,
    {headers: csrf, data: {enabled: true}},
  );

  expect(enabled.ok()).toBe(true);

  const granted = await page.request.post(
    new URL('/api/mgmt/capability', NDW2_BASE_URL).href,
    {headers: csrf, data: {name: 'mws-page', capability: 'persistent-rci-session:write', enabled: true}},
  );

  expect(granted.ok()).toBe(true);

  try {
    await page.goto(new URL('/mws', NDW2_BASE_URL).href);
    await expect(page.locator('mws-map-graph svg g.node').first()).toBeVisible();
    await page.locator('mws-map-graph svg g.node').first()
      .click();
    await expect(page.locator('.drawer')).toBeVisible();
    await page.keyboard.press('Escape');

    await page.goto(NDW2_BASE_URL);

    const summary = await openWidget(page, 'MWS');

    await expect(summary.getByText('Nodes online')).toBeVisible();
    await expect(summary.getByRole('button', {name: 'Open MWS'})).toBeVisible();
  } finally {
    // Soft, so the violation text is reported even when an earlier step of the block timed out.
    await expectNoViolations(page, 'test 4', true);
  }
});

test('5. theme, palette, menu icon and diagnostics work under the host policy', async ({page}, testInfo) => {
  await login(page, NDW2_BASE_URL);
  await page.goto(new URL('/settings/general', NDW2_BASE_URL).href);
  await page.getByRole('button', {name: 'Theme', exact: true}).click();
  await page.getByRole('option', {name: 'Light'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  // The palette block of Settings is folded and opens with a click.
  await page.getByRole('button', {name: 'Palette', exact: true}).click();

  const paletteDownload = page.waitForEvent('download');

  await page.getByRole('button', {name: 'Export palette'}).click();

  const exportedPalette = await paletteDownload;
  const exportPath = await exportedPalette.path();

  if (exportPath === null) {
    throw new Error('Palette export did not create a file');
  }

  const palette = JSON.parse(readFileSync(exportPath, 'utf8')) as {
    dark: Record<string, string>;
    light: Record<string, string>;
  };
  const tokenNames = Object.keys(palette.light);

  expect(tokenNames.length).toBeGreaterThan(1);

  const firstToken = tokenNames[0];
  const secondToken = tokenNames[1];

  if (firstToken === undefined || secondToken === undefined) {
    throw new Error('Exported palette has no editable tokens');
  }

  palette.light[firstToken] = palette.light[secondToken] ?? palette.light[firstToken] ?? '';

  const customPalettePath = testInfo.outputPath('custom-palette.json');

  await writeFile(customPalettePath, JSON.stringify(palette));
  await page.locator('mndw-dropzone input[type="file"][accept*="json"]').setInputFiles(customPalettePath);
  await page.getByRole('button', {name: 'Confirm'}).click();
  await expect(page.getByText('Saved.')).toBeVisible();

  await page.goto(new URL('/settings/menu', NDW2_BASE_URL).href);
  await page.locator('.icon-upload input[type="file"]').setInputFiles({
    name: 'csp-e2e-icon.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
    ),
  });
  await expect(page.getByText('csp-e2e-icon', {exact: true})).toBeVisible();

  await page.goto(new URL('/settings/diagnostics', NDW2_BASE_URL).href);

  const diagnostics = await downloadText(page, 'Download diagnostics');

  expect(diagnostics).toContain('## browser content security policy violations');
  await expectNoViolations(page, 'test 5');
});

test('6. post-load violations are blocked or reported as configured and appear in diagnostics', async ({page}) => {
  await login(page, NDW2_AFTER_LOAD_BASE_URL);

  const tile = await openWidget(page, 'CSP After Load');

  await tile.getByRole('button', {name: 'Run CSP actions'}).click();
  await expect(tile.locator('[data-csp-fetch]')).toHaveAttribute('data-loaded', 'true');
  await expect(tile.locator('[data-csp-image]')).toHaveAttribute('data-loaded', 'true');
  await expect(tile.locator('[data-csp-e2e-plugin]')).toHaveAttribute('data-import-blocked', 'true');

  await expect.poll(() => violations(page).length).toBeGreaterThanOrEqual(5);

  const events = violations(page);

  expect(events.some((event) => event.effectiveDirective === 'script-src' && event.disposition === 'enforce')).toBe(
    true,
  );
  expect(events.some((event) => event.effectiveDirective === 'script-src-attr' && event.disposition === 'enforce'))
    .toBe(true);
  expect(
    events.some((event) =>
      event.effectiveDirective.startsWith('script-src') && event.blockedURI.includes('foreign.js')
    ),
  ).toBe(true);
  expect(events.some((event) => event.effectiveDirective === 'connect-src' && event.disposition === 'report')).toBe(
    true,
  );
  expect(events.some((event) => event.effectiveDirective === 'img-src' && event.disposition === 'report')).toBe(true);
  await expect(page.getByRole('button', {name: 'Add widget'})).toBeVisible();

  // The host keeps its list in memory: a full page load would empty it, so go through the menu.
  await page.getByRole('link', {name: 'Settings'}).click();
  await page.locator('mndw-tab#diagnostics').click();

  const diagnostics = await downloadText(page, 'Download diagnostics');

  expect(diagnostics).toContain('csp-after-load');
  expect(diagnostics).toContain('/user-plugins/csp-after-load/index.js');
});

test('7. eval-blocked widget and page show T7 while other plugins still open', async ({page}) => {
  // A plugin that failed to load is not offered in the add dialog, so its tile comes from a stored layout.
  await page.addInitScript(() => {
    const key = 'mndw:dashboard:grid-layout';

    if (localStorage.getItem(key) === null) {
      localStorage.setItem(
        key,
        JSON.stringify({tiles: [{id: 'widget-csp-eval-widget:1', x: 0, y: 0, w: 4, h: 3}], mobileOrder: []}),
      );
    }
  });
  await login(page, NDW2_EVAL_BASE_URL);

  const tile = page.locator('[data-widget-id="widget-csp-eval-widget:1"]');

  await expect(tile.getByText(T7_TEXT)).toBeVisible();
  await page.goto(new URL('/csp-eval-page', NDW2_EVAL_BASE_URL).href);
  await expect(page.getByText(T7_TEXT)).toBeVisible();

  await page.goto(NDW2_EVAL_BASE_URL);
  await openWidget(page, 'Clock');
  await expect(page.locator('.mndw-grid-tile__title', {hasText: 'Clock'})).toBeVisible();
});

// The packaged dev host is what plugin authors get from an installed CLI; a source checkout starts the repository host.
// The packaged one has its own policy code, so all four starters run on it, and one also runs on the repository host.
const STARTERS = [
  {name: 'csp-vanilla-starter', framework: 'vanilla', packaged: true},
  {name: 'csp-svelte-starter', framework: 'svelte', packaged: true},
  {name: 'csp-vue-starter', framework: 'vue', packaged: true},
  {name: 'csp-angular-starter', framework: 'angular', packaged: true},
  {name: 'csp-vanilla-repository-starter', framework: 'vanilla', packaged: false},
];

// What `pnpm install` would give a starter that `mndw create --no-install` leaves bare: the packages its own
// package.json names, taken from the CLI's installed modules. A package the starter does not name is not linked, so an
// import missing from its package.json fails here as it would for an author.
async function linkStarterPackages(pluginDir: string): Promise<void> {
  const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const names = Object.keys({...manifest.dependencies, ...manifest.devDependencies});

  for (const name of names) {
    const source = path.join(CLI_MODULES, name);

    if (!existsSync(source)) {
      continue;
    }

    const target = path.join(pluginDir, 'node_modules', name);

    await mkdir(path.dirname(target), {recursive: true});
    await symlink(source, target, 'dir');
  }
}

// The dev server keeps a session per hostname, so each one asks for the login on its own.
async function openDevHost(page: Page, dev: ChildProcess, baseUrl: string): Promise<void> {
  await expect.poll(
    async () => {
      if (dev.exitCode !== null || dev.signalCode !== null) {
        return false;
      }

      try {
        return (await page.goto(baseUrl, {waitUntil: 'domcontentloaded'}))?.ok() ?? false;
      } catch (_error) {
        return false;
      }
    },
    {timeout: 60_000},
  ).toBe(true);

  await page.getByRole('textbox', {name: 'Username'}).fill(USERNAME);
  await page.getByRole('textbox', {name: 'Password'}).fill(PASSWORD);
  await page.getByRole('button', {name: 'Log in'}).click();
  await expect(page.getByRole('button', {name: 'Add widget'})).toBeVisible();
}

for (const [index, starter] of STARTERS.entries()) {
  const hostKind = starter.packaged ? 'packaged' : 'repository';

  test(
    `8.${
      index + 1
    } mndw dev ${starter.framework} starter on the ${hostKind} host serves both local hostnames and shows edits`,
    async (
      {page},
      testInfo,
    ) => {
      test.setTimeout(150_000);

      const starterRoot = await mkdtemp(path.join(os.tmpdir(), `mndw-csp-dev-${process.pid}-${testInfo.workerIndex}-`));
      const pluginDir = path.join(starterRoot, starter.name);
      const uiPort = 5200 + index;
      const daemonPort = 5300 + index;
      let dev: ChildProcess | undefined;
      let devOutput = '';

      try {
        execFileSync(
          process.execPath,
          [
            '--import',
            'tsx',
            CLI_ENTRY,
            'create',
            starter.name,
            '--out',
            pluginDir,
            '--framework',
            starter.framework,
            '--no-install',
          ],
          {cwd: REPO_ROOT, env: process.env, stdio: 'pipe'},
        );

        await linkStarterPackages(pluginDir);

        const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8')) as {label: string};
        const localePath = path.join(pluginDir, 'i18n', 'en.json');
        const locale = JSON.parse(readFileSync(localePath, 'utf8')) as {plugin: {title: string}};

        dev = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            CLI_ENTRY,
            'dev',
            pluginDir,
            '--addr',
            'http://127.0.0.1:4185',
            '--ui-port',
            String(uiPort),
            '--port',
            String(daemonPort),
            ...(starter.packaged ? ['--prebuilt-host'] : []),
          ],
          {cwd: REPO_ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true},
        );

        for (const stream of [dev.stdout, dev.stderr]) {
          stream?.on(
            'data',
            (chunk: Buffer) => {
              devOutput = `${devOutput}${chunk.toString('utf8')}`.slice(-20_000);
            },
          );
        }

        for (const hostname of ['localhost', '127.0.0.1']) {
          await openDevHost(page, dev, `http://${hostname}:${uiPort}/`);

          const addWidget = page.getByRole('button', {name: 'Add widget'});
          const addButtonName = new RegExp(`^${escapeRegExp(manifest.label)}\\s`);

          if (await page.locator('.mndw-grid-tile__title', {hasText: locale.plugin.title}).count() === 0) {
            await addWidget.click();
            await page.getByRole('dialog').getByRole('button', {name: addButtonName})
              .click();
          }

          await expect(page.locator('.mndw-grid-tile__title', {hasText: locale.plugin.title})).toBeVisible();

          locale.plugin.title = `CSP E2E ${starter.framework} ${hostname}`;

          await writeFile(localePath, JSON.stringify(locale, null, 2));

          // The packaged host shows an edited locale file after a page load; the repository host updates the open page.
          if (starter.packaged) {
            await page.reload();
          }

          await expect(page.locator('.mndw-grid-tile__title', {hasText: locale.plugin.title})).toBeVisible();
          await expectNoViolations(page, `${starter.framework} on ${hostname}`);
        }
      } catch (error) {
        await testInfo.attach('dev-server-output', {body: devOutput, contentType: 'text/plain'});

        throw error;
      } finally {
        if (dev !== undefined) {
          await stopDevProcess(dev, daemonPort);
        }

        await rm(starterRoot, {recursive: true, force: true});
      }
    },
  );
}
