import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {DuplicateJsonKeyError, parseJsonDocument} from './json-document.js';
import {ManifestValidationError, validateManifest} from './manifest-validator.js';
import {createManifestSchemaDocument} from './scripts/manifest-schema-document.js';

const fixturesRoot = resolve(import.meta.dirname, '..', '..', 'sdk', 'fixtures', 'manifests');

const loadFixtures = (kind: 'valid' | 'invalid'): Array<{name: string; text: string}> => {
  const directory = resolve(fixturesRoot, kind);

  return readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => {
      return {name: file, text: readFileSync(resolve(directory, file), 'utf8')};
    });
};

const loadFixture = (kind: 'valid' | 'invalid', name: string): unknown => {
  return parseJsonDocument(readFileSync(resolve(fixturesRoot, kind, name), 'utf8'), name);
};

const testPageWidgetFixtures = (): void => {
  it.each([
    ['page-widget-missing-size.json', 'widget.size', 'Invalid input: expected object, received undefined'],
    ['page-widget-unknown-field.json', 'widget.extra', 'widget contains unknown field "extra"'],
    ['page-widget-size-over-grid.json', 'widget.size.w', 'gridColumns must be at most 12'],
    ['widget-with-frame.json', 'frame', 'manifest contains unknown field "frame"'],
    ['page-frame-not-boolean.json', 'frame', 'Invalid input: expected boolean, received string'],
  ])('rejects invalid/%s with its exact issue', (name, path, message) => {
    let failure: unknown;

    try {
      validateManifest(loadFixture('invalid', name));
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ManifestValidationError);
    expect((failure as ManifestValidationError).issues).toEqual([{path, message}]);
  });

  it.each([
    ['page-with-widget.json', {w: 3, h: 2}],
    ['page-with-widget-min.json', {w: 4, h: 3, minW: 2, minH: 2}],
  ])('retains the page widget size from valid/%s', (name, size) => {
    const manifest = validateManifest(loadFixture('valid', name));

    expect(manifest).toMatchObject({type: 'page', widget: {size}});
  });

  it('accepts a page widget block and rejects the same field on a widget manifest', () => {
    expect(() => validateManifest(loadFixture('valid', 'page-with-widget.json'))).not.toThrow();

    let failure: unknown;

    try {
      validateManifest(loadFixture('invalid', 'widget-with-widget-block.json'));
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ManifestValidationError);
    expect((failure as ManifestValidationError).issues).toEqual([
      {path: 'widget', message: 'manifest contains unknown field "widget"'},
    ]);
  });
};

describe('manifest fixture corpus', () => {
  const validFixtures = loadFixtures('valid');
  const invalidFixtures = loadFixtures('invalid');

  it('has a non-trivial manifest corpus', () => {
    expect(validFixtures.length).toBeGreaterThanOrEqual(8);
    expect(invalidFixtures.length).toBeGreaterThanOrEqual(20);
  });

  it.each(validFixtures)('accepts valid/$name', ({name, text}) => {
    expect(() => validateManifest(parseJsonDocument(text, name))).not.toThrow();
  });

  it.each(invalidFixtures)('rejects invalid/$name', ({name, text}) => {
    let data: unknown;

    try {
      data = parseJsonDocument(text, name);
    } catch (error) {
      expect(error).toBeInstanceOf(SyntaxError);

      return;
    }

    expect(() => validateManifest(data)).toThrow(ManifestValidationError);
  });

  it('rejects the repeated-label fixture only for its repeated key', () => {
    const text = readFileSync(resolve(fixturesRoot, 'invalid', 'repeated-label.json'), 'utf8');

    expect(() => parseJsonDocument(text, 'manifest.json')).toThrow(DuplicateJsonKeyError);

    const singleLabel = text.replace(
      '  "label": "Repeated label",\n  "label": "Repeated label",',
      '  "label": "Repeated label",',
    );

    expect(() => validateManifest(parseJsonDocument(singleLabel, 'manifest.json'))).not.toThrow();
  });

  testPageWidgetFixtures();

  it.each([
    [
      'backend-host-services-without-runtime.json',
      'backend.hostServices is not allowed when backend.runtime is native-standalone',
    ],
    [
      'backend-host-native-standalone-with-services.json',
      'backend.hostServices is not allowed when backend.runtime is native-standalone',
    ],
    ['backend-host-api-present.json', /hostApi/],
    ['backend-host-core-zero.json', /backend\.hostServices\.core.*>0/],
    [
      'backend-host-old-framed.json',
      'backend.runtime must be \'native-standalone\', \'native-guest\', or \'embedded-lua\'',
    ],
    [
      'backend-host-old-lua.json',
      'backend.runtime must be \'native-standalone\', \'native-guest\', or \'embedded-lua\'',
    ],
    ['backend-host-service-proto-name.json', 'backend.hostServices contains invalid service name "__proto__"'],
    [
      'backend-host-embedded-lua-command-not-lua.json',
      'backend.command must be a .lua file when runtime is embedded-lua',
    ],
    [
      'backend-route-body-above-ceiling.json',
      'backend.routes.0.maxBodyBytes: Too big: expected number to be <=1048576',
    ],
    [
      'backend-route-message-above-ceiling.json',
      'backend.routes.0.maxMessageBytes: Too big: expected number to be <=4194240',
    ],
    ['backend-route-body-on-websocket.json', 'maxBodyBytes is only for HTTP routes'],
    ['backend-route-message-on-http.json', 'maxMessageBytes is only for WebSocket routes'],
    ['backend-route-limit-zero.json', 'backend.routes.0.maxBodyBytes: Too small: expected number to be >=1'],
    ['backend-route-message-zero.json', 'backend.routes.0.maxMessageBytes: Too small: expected number to be >=1'],
    ['backend-route-limit-fraction.json', 'backend.routes.0.maxMessageBytes: Invalid input: expected int'],
    ['backend-exec-no-routes.json', 'backend.routes must contain at least one route unless backend.removeCommand'],
    ['backend-exec-empty-routes.json', 'backend.routes must contain at least one route unless backend.removeCommand'],
    ['backend-service-remove-command-no-routes.json', 'backend.routes'],
    ['backend-service-remove-command-empty-routes.json', 'backend.routes must contain at least one route'],
    ['backend-remove-command-outside-directory.json', 'backend.removeCommand: command must start with backend/'],
    [
      'backend-service-remove-command-outside-directory.json',
      'backend.removeCommand: command must start with backend/',
    ],
    ['backend-remove-command-absolute.json', 'backend.removeCommand: must be a safe relative path'],
    ['backend-remove-command-traversal.json', 'backend.removeCommand: must be a safe relative path'],
    ['backend-remove-command-dot-segment.json', 'backend.removeCommand: must be a safe relative path'],
    ['backend-remove-command-backslash.json', 'backend.removeCommand: must be a safe relative path'],
    ['backend-remove-command-empty.json', 'backend.removeCommand: Too small'],
    ['backend-remove-command-not-a-string.json', 'backend.removeCommand: Invalid input: expected string'],
    ['backend-exec-remove-command-routes-null.json', 'backend.routes: Invalid input: expected array, received null'],
    ['backend-remove-command-null.json', 'backend.removeCommand: Invalid input: expected string'],
    ['backend-exec-remove-command-unknown-sibling.json', 'removeCommands'],
    ['capability-mws-controller-no-backend.json', 'capability "mws-controller" requires a service backend'],
    ['capability-mws-controller-exec-backend.json', 'capability "mws-controller" requires a service backend'],
    ['history-no-backend.json', 'history requires a service backend'],
    ['history-exec-backend.json', 'history requires a service backend'],
    ['history-null.json', 'history: Invalid input: expected object, received null'],
    ['history-unknown-field.json', 'history contains unknown field "retention"'],
    ['history-series-empty.json', 'history.series must contain at least one series'],
    ['history-series-over-cap.json', 'history.series may contain at most 16 series'],
    ['history-series-duplicate-id.json', 'history.series contains duplicate id'],
    ['history-series-kind-unknown.json', 'history.series.0.kind: Invalid discriminator value'],
    ['history-series-id-uppercase.json', 'history.series.0.id: must start with a lowercase letter'],
    ['history-series-id-too-long.json', 'history.series.0.id: must start with a lowercase letter'],
    ['history-step-unknown.json', 'history.series.0.step: Invalid option'],
    ['history-fields-empty.json', 'a series must declare at least one field'],
    ['history-fields-over-cap.json', 'a series may declare at most 8 fields'],
    ['history-field-duplicate-name.json', 'history series contains duplicate field name'],
    ['history-field-name-hyphen.json', 'history.series.0.fields.0.name: must start with a lowercase letter'],
    ['history-field-unknown-field.json', 'history field contains unknown field "scale"'],
    ['history-unit-too-long.json', 'unit must contain between 1 and 16 Unicode code points'],
    ['history-unit-17-emoji.json', 'unit must contain between 1 and 16 Unicode code points'],
    ['history-max-keys-over-ceiling.json', 'history.series.0.maxKeys: Too big: expected number to be <=1024'],
    ['history-max-keys-fraction.json', 'history.series.0.maxKeys: Invalid input: expected int'],
    ['history-max-keys-without-keyed.json', 'maxKeys requires keyed: true'],
    ['history-max-keys-keyed-false.json', 'maxKeys requires keyed: true'],
    ['history-event-types-empty.json', 'an event series must declare at least one type'],
    ['history-event-types-over-cap.json', 'an event series may declare at most 32 types'],
    ['history-event-type-duplicate.json', 'history series contains duplicate event type'],
    ['history-event-with-step.json', 'history series contains unknown field "step"'],
    ['history-event-keyed.json', 'history series contains unknown field "keyed"'],
    ['history-gauge-with-types.json', 'history series contains unknown field "types"'],
  ])('rejects invalid/%s for its own reason', (name, message) => {
    expect(() => validateManifest(loadFixture('invalid', name))).toThrow(message);
  });

  it.each([
    ['history-service.json', 'native-standalone'],
    ['history-embedded-lua.json', 'embedded-lua'],
    ['history-native-guest.json', 'native-guest'],
  ])('keeps the history block of valid/%s on every service runtime', (name, runtime) => {
    const manifest = validateManifest(loadFixture('valid', name));

    expect(manifest.backend).toMatchObject({kind: 'service'});
    expect((manifest.backend as {runtime?: string}).runtime ?? 'native-standalone').toBe(runtime);
    expect(manifest.history?.series.length).toBeGreaterThan(0);
  });

  it('keeps the declared series with their kinds, keys and fields', () => {
    const manifest = validateManifest(loadFixture('valid', 'history-service.json'));

    expect(manifest.history?.series).toEqual([
      {
        id: 'wan',
        kind: 'gauge',
        step: '1m',
        fields: [{name: 'up', unit: 'ratio'}, {name: 'rtt', unit: 'ms'}],
      },
      {
        id: 'outages',
        kind: 'event',
        types: ['down', 'up'],
      },
      {
        id: 'traffic',
        kind: 'counter',
        step: '5m',
        keyed: true,
        maxKeys: 256,
        fields: [{name: 'rx', unit: 'bytes'}, {name: 'tx', unit: 'bytes'}],
      },
    ]);
  });

  it('gives a script-only exec backend an empty route list', () => {
    const manifest = validateManifest(loadFixture('valid', 'backend-exec-remove-command-only.json'));

    expect(manifest.backend).toMatchObject({kind: 'exec', removeCommand: 'backend/remove.sh', routes: []});
  });

  it('reports the repeated exec name in the validation error', () => {
    expect(() => validateManifest(loadFixture('invalid', 'capability-exec-duplicate-name.json'))).toThrow(
      'exec capability contains duplicate name "traceroute"',
    );
  });
});

describe('validateManifest behavior', () => {
  const base = {
    manifestVersion: 1 as const,
    name: 'test-plugin',
    version: '3.0.0',
    type: 'widget' as const,
    label: 'Backend Plugin',
    entry: 'index.js',
    size: {w: 4, h: 3},
  };

  it('accepts manifest version 1 and rejects another version', () => {
    expect(() => validateManifest({...base, manifestVersion: 1})).not.toThrow();
    expect(() => validateManifest({...base, manifestVersion: 999})).toThrow(ManifestValidationError);
  });

  it.each([
    ['core implied', {}],
    ['core declared', {hostServices: {core: 1}}],
  ])('accepts native guests with %s', (_name, serviceFields) => {
    expect(() =>
      validateManifest({
        ...base,
        backend: {
          kind: 'service',
          protocolVersion: 1,
          runtime: 'native-guest',
          command: 'backend/main',
          routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
          ...serviceFields,
        },
      })
    ).not.toThrow();
  });

  it('rejects the removed hostApi manifest field', () => {
    expect(() =>
      validateManifest({
        ...base,
        backend: {
          kind: 'service',
          protocolVersion: 1,
          runtime: 'native-guest',
          hostApi: 1,
          command: 'backend/main',
          routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
        },
      })
    ).toThrow(/hostApi/);
  });

  it.each(['1', '1.2', '1.2.3-01'])('reports clear validation errors for invalid version %s', (version) => {
    expect(() => validateManifest({...base, version})).toThrow(/version.*SemVer/);
  });

  it('accepts a SemVer version with prerelease and build metadata', () => {
    expect(() => validateManifest({...base, version: '1.2.3-alpha.1+build.5'})).not.toThrow();
  });

  it('strips fields that belong to the other manifest type', () => {
    for (
      const name of [
        'foreign-page-size-empty.json',
        'foreign-page-size-partial.json',
        'foreign-page-size-string.json',
        'foreign-page-size-nested-invalid.json',
      ]
    ) {
      const page = validateManifest(loadFixture('valid', name));

      expect(page).not.toHaveProperty('size');
    }

    const widget = validateManifest(loadFixture('valid', 'foreign-widget-route.json'));
    const widgetWithIncompatibleRoute = validateManifest(loadFixture('valid', 'foreign-widget-route-object.json'));

    expect(widget).not.toHaveProperty('route');
    expect(widgetWithIncompatibleRoute).not.toHaveProperty('route');
  });

  it('reports clear grid-column bounds and empty-route errors', () => {
    expect(() => validateManifest({...base, size: {w: 0, h: 2}})).toThrow(/size\.w.*1/);
    expect(() => validateManifest({...base, size: {w: 1.5, h: 2}})).toThrow(/size\.w.*integer/);
    expect(() => validateManifest({...base, size: {w: 13, h: 2}})).toThrow(/size\.w.*12/);
    expect(() =>
      validateManifest({
        ...base,
        backend: {
          kind: 'exec',
          routes: [],
        },
      })
    ).toThrow(/backend\.routes.*at least one route/);
  });

  it('accepts persistent RCI read and write capabilities and strips editor schema metadata', () => {
    const result = validateManifest({
      ...base,
      $schema: '../manifest.schema.json',
      capabilities: ['persistent-rci-session:read', 'persistent-rci-session:write'],
    });

    expect(result.capabilities).toEqual(['persistent-rci-session:read', 'persistent-rci-session:write']);
    expect('$schema' in result).toBe(false);
  });

  it('accepts event capabilities and rejects malformed event capabilities', () => {
    const result = validateManifest({...base, capabilities: ['events:wan,wifi,net', 'events:*']});

    expect(result.capabilities).toEqual(['events:wan,wifi,net', 'events:*']);
    expect(() => validateManifest({...base, capabilities: ['events:WAN']})).toThrow(ManifestValidationError);
    expect(() => validateManifest({...base, capabilities: ['events:']})).toThrow(ManifestValidationError);
  });

  it('rejects the legacy manifest field with the 0.3 rename message', () => {
    expect(() => validateManifest({...base, permissions: ['events:*']})).toThrow(
      'permissions was renamed to capabilities in 0.3',
    );
  });

  it.each([
    ['icon-traversal.json', 'icon: icon must be a safe relative path'],
    ['icon-dot-segment.json', 'icon: icon must be a safe relative path'],
    ['icon-empty.json', 'icon: icon must be a safe relative path'],
    ['icon-empty-segment.json', 'icon: icon must be a safe relative path'],
    ['icon-uppercase-extension.json', 'icon: icon path must end with .svg'],
    ['legacy-icon.json', 'icon: icon path must end with .svg'],
    ['icon-in-backend.json', 'icon: icon must not be inside backend/'],
    ['icon-not-a-string.json', 'icon: Invalid input: expected string, received null'],
    ['page-widget-icon.json', 'widget contains unknown field "icon"'],
  ])('rejects invalid/%s for its own icon reason', (name, message) => {
    expect(() => validateManifest(loadFixture('invalid', name))).toThrow(message);
  });

  it.each(['widget-with-icon.json', 'page-with-icon.json'])('keeps the icon path of valid/%s', (name) => {
    const manifest = validateManifest(loadFixture('valid', name));

    expect(manifest.icon).toBe((loadFixture('valid', name) as {icon: string}).icon);
  });

  it.each([true, false, 'ignored', 0, null, [], {}])(
    'rejects removed fixedHeight values from widgets and pages (%j)',
    (fixedHeight) => {
      const widget = {...base, fixedHeight};
      const page = {...base, type: 'page' as const, route: '/test-page', fixedHeight};

      expect(() => validateManifest(widget)).toThrow('fixedHeight was removed in 0.3');
      expect(() => validateManifest(page)).toThrow('fixedHeight was removed in 0.3');
    },
  );

  it('accepts optional plain-text descriptions from 1 to 160 characters', () => {
    expect(() => validateManifest({...base, description: 'A useful plugin.'})).not.toThrow();
    expect(() => validateManifest({...base, description: 'x'.repeat(160)})).not.toThrow();
    expect(() => validateManifest({...base, description: 'я'.repeat(160)})).not.toThrow();
    expect(() => validateManifest({...base, description: '😀'.repeat(160)})).not.toThrow();
    expect(() => validateManifest(base)).not.toThrow();
    expect(() => validateManifest({...base, description: ''})).toThrow(ManifestValidationError);
    expect(() => validateManifest({...base, description: 'x'.repeat(161)})).toThrow(ManifestValidationError);
    expect(() => validateManifest({...base, description: '😀'.repeat(161)})).toThrow(ManifestValidationError);
  });

  it('requires service and exec commands under backend/', () => {
    const service = {
      ...base,
      backend: {
        kind: 'service' as const,
        protocolVersion: 1,
        command: 'backend/run.sh',
        routes: [{id: 'health', transport: 'http' as const, method: 'GET', path: 'health'}],
      },
    };
    const exec = {
      ...base,
      backend: {
        kind: 'exec' as const,
        routes: [{id: 'run', transport: 'http' as const, method: 'GET', path: 'run', command: 'backend/run.sh'}],
      },
    };

    expect(() => validateManifest(service)).not.toThrow();
    expect(() => validateManifest(exec)).not.toThrow();
    expect(() => validateManifest({...service, backend: {...service.backend, command: 'bin/run.sh'}})).toThrow(
      ManifestValidationError,
    );
    expect(() =>
      validateManifest({
        ...exec,
        backend: {...exec.backend, routes: [{...exec.backend.routes[0], command: 'bin/run.sh'}]},
      })
    ).toThrow(ManifestValidationError);
  });

  it.each([
    ['persistent-rci-session:read', 'duplicate read'],
    ['persistent-rci-session:write', 'duplicate write'],
  ])('rejects %s capability duplicates', (capability) => {
    expect(() => validateManifest({...base, capabilities: [capability, capability]})).toThrow(ManifestValidationError);
  });

  it('rejects the retired persistent RCI capability', () => {
    expect(() => validateManifest({...base, capabilities: ['persistent-rci-session']})).toThrow(
      ManifestValidationError,
    );
  });

  it('normalizes route method and defaults access to session', () => {
    const result = validateManifest({
      ...base,
      backend: {
        kind: 'exec',
        routes: [{id: 'echo', transport: 'http', method: 'post', path: 'echo', command: 'backend/echo.sh'}],
      },
    });

    expect(result.manifestVersion).toBe(1);
    expect(result.backend?.kind).toBe('exec');
    expect(result.backend?.routes[0]).toMatchObject({method: 'POST', access: 'session'});
  });

  it('accepts a service command, literal args, HTTP, and WebSocket routes', () => {
    const result = validateManifest({
      ...base,
      backend: {
        kind: 'service',
        protocolVersion: 1,
        command: 'backend/server',
        args: ['--foreground'],
        routes: [
          {id: 'status', transport: 'http', method: 'GET', path: 'status'},
          {id: 'terminal', transport: 'websocket', path: 'terminal', protocols: ['tty']},
        ],
      },
    });

    expect(result.backend?.kind).toBe('service');
    expect(result.backend?.routes).toHaveLength(2);
  });

  it.each([
    ['absolute entry', '/dist/index.js'],
    ['backslash entry', 'dist\\index.js'],
    ['parent entry', 'dist/../index.js'],
    ['dot-segment entry', 'dist/./index.js'],
  ])('rejects unsafe %s paths', (_label, entry) => {
    expect(() => validateManifest({...base, entry})).toThrow(ManifestValidationError);
  });

  it.each([
    ['absolute command', '/backend/run.sh'],
    ['backslash command', 'backend\\run.sh'],
    ['parent command', 'backend/../run.sh'],
    ['dot-segment command', 'backend/./run.sh'],
  ])('rejects unsafe %s paths', (_label, command) => {
    expect(() =>
      validateManifest({
        ...base,
        backend: {
          kind: 'exec',
          routes: [{id: 'run', transport: 'http', method: 'GET', path: 'run', command}],
        },
      })
    ).toThrow(ManifestValidationError);
  });

  it.each([
    ['encoded separator', 'run%2Fnow'],
    ['double-encoded separator', 'run%252Fnow'],
    ['dot segment', 'run/./now'],
    ['parent segment', 'run/../now'],
    ['query', 'run?next'],
    ['fragment', 'run#next'],
    ['reserved namespace', '_mndw/status'],
  ])('rejects unsafe backend route %s', (_label, path) => {
    expect(() =>
      validateManifest({
        ...base,
        backend: {
          kind: 'exec',
          routes: [{id: 'run', transport: 'http', method: 'GET', path, command: 'backend/run.sh'}],
        },
      })
    ).toThrow(ManifestValidationError);
  });

  it('accepts safe nested relative paths', () => {
    expect(() =>
      validateManifest({
        ...base,
        entry: 'dist/index.js',
        backend: {
          kind: 'exec',
          routes: [{id: 'run', transport: 'http', method: 'GET', path: 'api/run', command: 'backend/run.sh'}],
        },
      })
    ).not.toThrow();
  });

  it.each([
    {name: 'exec websocket',
      backend: {kind: 'exec', routes: [{id: 'ws', transport: 'websocket', path: 'ws', command: 'backend/ws'}]}},
    {name: 'public post',
      backend: {kind: 'exec',
        routes: [{id: 'post', transport: 'http', method: 'POST', path: 'post', access: 'public',
          command: 'backend/post'}]}},
    {name: 'reserved route',
      backend: {kind: 'exec',
        routes: [{id: 'ready', transport: 'http', method: 'GET', path: '_mndw/ready', command: 'backend/get'}]}},
    {name: 'mixed backend fields',
      backend: {kind: 'exec', legacy: [],
        routes: [{id: 'echo', transport: 'http', method: 'GET', path: 'echo', command: 'backend/echo.sh'}]}},
  ])('rejects $name', ({backend}) => {
    expect(() => validateManifest({...base, backend})).toThrow(ManifestValidationError);
  });

  it('surfaces plugin name in validation errors', () => {
    expect(() => validateManifest({...base, name: 'Bad Name'})).toThrow(/Bad Name/);
    expect(() => validateManifest({type: 'widget'})).toThrow(/unknown/);
  });

  it('aggregates invalid fields with their paths', () => {
    try {
      validateManifest({
        ...base,
        capabilites: [],
        name: 'Bad Name',
        entry: '/dist/index.js',
        size: {w: 13, h: 0},
        backend: {
          kind: 'exec',
          routes: [{id: '', transport: 'http', method: 'POST', path: 'run?next', command: '/backend/run.sh'}],
        },
      });
      throw new Error('expected validation to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ManifestValidationError);

      const validationError = error as ManifestValidationError;
      const paths = validationError.issues.map((issue) => issue.path);

      expect(paths).toEqual(expect.arrayContaining([
        'capabilites',
        'name',
        'entry',
        'size.w',
        'size.h',
        'backend.routes.0.id',
        'backend.routes.0.path',
        'backend.routes.0.command',
      ]));
      expect(validationError.message).toContain('manifest contains unknown field "capabilites"');
      expect(validationError.message).toContain('backend.routes.0.path');
    }
  });

  it('uses the existing type discriminator to select widget and page branches', () => {
    const page = validateManifest({
      manifestVersion: 1,
      name: 'page-plugin',
      version: '3.0.0',
      type: 'page',
      label: 'Page Plugin',
      entry: 'index.js',
      route: '/page-plugin',
    });

    expect(page.type).toBe('page');
    expect('route' in page).toBe(true);
  });
});

describe('strict manifest fields', () => {
  const base = {
    manifestVersion: 1 as const,
    name: 'test-plugin',
    version: '3.0.0',
    type: 'widget' as const,
    label: 'Backend Plugin',
    entry: 'index.js',
    size: {w: 4, h: 3},
  };

  it('accepts any string as editor schema metadata', () => {
    expect(() => validateManifest({...base, $schema: ''})).not.toThrow();
    expect(() => validateManifest({...base, $schema: 'custom://editor/schema'})).not.toThrow();
    expect(() => validateManifest({...base, $schema: null})).toThrow('$schema must be a string');
  });

  it.each([
    ['top-level typo', {...base, capabilites: []}, 'manifest contains unknown field "capabilites"'],
    [
      'unknown page field',
      {...base, type: 'page' as const, route: '/test-page', analytics: true},
      'manifest contains unknown field "analytics"',
    ],
    ['unknown size field', {...base, size: {...base.size, extra: true}}, 'size contains unknown field "extra"'],
  ])('rejects %s with a field-specific message', (_name, manifest, message) => {
    expect(() => validateManifest(manifest)).toThrow(message);
  });

  it('reports removed manifest fields before unknown fields', () => {
    expect(() => validateManifest({...base, capabilites: [], permissions: []})).toThrow(
      'permissions was renamed to capabilities in 0.3',
    );
  });

  it('keeps the editor schema strict while permitting type-foreign fields', () => {
    const schema = createManifestSchemaDocument();
    const variants = schema.oneOf as Array<Record<string, unknown>>;

    for (const variant of variants) {
      const properties = variant.properties as Record<string, unknown>;
      const manifestType = (properties.type as {const: string}).const;

      expect(properties.$schema).toMatchObject({type: 'string'});
      expect(variant.additionalProperties).toBe(false);
      expect(properties[manifestType === 'page' ? 'size' : 'route']).toEqual({});

      if (manifestType === 'widget') {
        expect(properties.size).toMatchObject({additionalProperties: false});
        expect(properties.widget).toBeUndefined();
      } else {
        const pageWidget = properties.widget as Record<string, unknown>;
        const pageWidgetProperties = pageWidget.properties as Record<string, unknown>;

        expect(pageWidget).toMatchObject({type: 'object', additionalProperties: false, required: ['size']});
        expect(pageWidgetProperties.size).toMatchObject({type: 'object', additionalProperties: false});
      }
    }
  });
});

describe('backend route key spelling', () => {
  const routeManifest = (extra: Record<string, unknown> = {}) => ({
    manifestVersion: 1,
    name: 'route-key-spelling',
    version: '1.0.0',
    type: 'page',
    label: 'Route key spelling',
    entry: 'index.js',
    route: '/route-key-spelling',
    backend: {
      kind: 'service',
      protocolVersion: 1,
      command: 'backend/server',
      routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status', ...extra}],
    },
  });

  it('refuses a known route field with different case', () => {
    expect(() => validateManifest(routeManifest({Access: 'public'})))
      .toThrow('backend.routes.0.Access: uses the wrong case; use "access"');
  });

  it('matches Go simple folding for the long s', () => {
    expect(() => validateManifest(routeManifest({'acceſs': 'public'})))
      .toThrow('backend.routes.0.acceſs: uses the wrong case; use "access"');
  });

  it('keeps an unknown route field with the Kelvin sign ignored', () => {
    const manifest = validateManifest(routeManifest({'pathK': 'ignored'}));

    expect(manifest.backend?.routes[0]).not.toHaveProperty('pathK');
  });
});
