import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import {createRequire} from 'node:module';
import {type IncomingMessage, type ServerResponse, createServer} from 'node:http';
import path from 'node:path';

const USERNAME = 'admin';
const PASSWORD = 'mndw-csp-e2e-password';
const NDW2_REALM = 'mndw CSP e2e';
const NDW2_CHALLENGE = 'csp-e2e-ndw2-challenge';
const SESSION_COOKIE = 'MNDWCSP';
const NDW4_CLIENT_KEY = 'NDW4 Interactive Client Key';
const NDW4_SERVER_KEY = 'NDW4 Interactive Server Key';
const NDW4_REPLY_HEADER = 'X-NDM-Data';

interface ArgonOptions {
  password: string;
  salt: Uint8Array;
  iterations: number;
  parallelism: number;
  memorySize: number;
  hashLength: number;
  outputType: 'binary';
}

interface HashWasmModule {
  argon2id(options: ArgonOptions): Promise<Uint8Array>;
}

const hostRequire = createRequire(path.join(__dirname, '../../frontend/host/package.json'));
const hashWasm = hostRequire('hash-wasm') as HashWasmModule;

function argon2id(options: ArgonOptions): Promise<Uint8Array> {
  return hashWasm.argon2id(options);
}

interface Ndw4Challenge {
  authMessage: string;
  clientKey: Uint8Array;
  storedKey: Uint8Array;
  serverKey: Uint8Array;
  signature: string;
}

export interface StubRouterOptions {
  protocol: 'ndw2' | 'ndw4';
  port?: number;
  fixtureRoot: string;
}

export interface StubRouter {
  readonly origin: string;
  close(): Promise<void>;
}

export type StubRouterHandler = (request: IncomingMessage, response: ServerResponse) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  response.end(JSON.stringify(value));
}

function sendNdw4Reply(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(
    status,
    {
      [NDW4_REPLY_HEADER]: Buffer.from(JSON.stringify(value)).toString('base64'),
      'Content-Length': '0',
    },
  );
  response.end();
}

function cookieValue(request: IncomingMessage): string | undefined {
  const cookie = request.headers.cookie;

  if (cookie === undefined) {
    return undefined;
  }

  const pair = cookie.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));

  return pair?.slice(SESSION_COOKIE.length + 1);
}

function setSessionCookie(response: ServerResponse, session: string): void {
  response.setHeader('Set-Cookie', `${SESSION_COOKIE}=${session}; Path=/; SameSite=Lax; HttpOnly`);
}

async function readJsonValue(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }

  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const parsed = await readJsonValue(request);

  if (!isRecord(parsed)) {
    throw new Error('Expected an object JSON request');
  }

  return parsed;
}

function hmac(key: Uint8Array, value: Uint8Array | string): Uint8Array {
  return createHmac('sha3-512', key).update(value)
    .digest();
}

function sha3(value: Uint8Array): Uint8Array {
  return createHash('sha3-512').update(value)
    .digest();
}

function xorByte(left: number, right: number): number {
  let result = 0;
  let place = 1;

  while (left > 0 || right > 0) {
    const leftBit = left % 2;
    const rightBit = right % 2;

    if (leftBit !== rightBit) {
      result += place;
    }

    left = Math.floor(left / 2);
    right = Math.floor(right / 2);
    place *= 2;
  }

  return result;
}

function xor(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length !== right.length) {
    return new Uint8Array();
  }

  return Uint8Array.from(left, (byte, index) => xorByte(byte, right[index] ?? 0));
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

async function deriveNdw4Challenge(login: string, password: string, nonce: string): Promise<Ndw4Challenge> {
  const salt = randomBytes(16);
  const saltBase64 = salt.toString('base64');
  const combinedNonce = nonce + randomBytes(16).toString('base64');
  const iterations = 1;
  const memorySize = 8;
  const authMessage = [
    `login1=${login},nonce1=${nonce}`,
    `iter2=${iterations},memcost2=${memorySize},nonce2=${combinedNonce},salt2=${saltBase64}`,
    `login3=${login},nonce3=${combinedNonce}`,
  ].join(';');
  const saltedPassword = await argon2id({
    password,
    salt,
    iterations,
    parallelism: 1,
    memorySize,
    hashLength: 64,
    outputType: 'binary',
  });
  const clientKey = hmac(saltedPassword, NDW4_CLIENT_KEY);
  const serverKey = hmac(saltedPassword, NDW4_SERVER_KEY);
  const signature = Buffer.from(hmac(serverKey, authMessage)).toString('base64');

  return {authMessage, clientKey, storedKey: sha3(clientKey), serverKey, signature};
}

function queryPath(value: unknown, parts: string[] = []): string[] | undefined {
  if (!isRecord(value)) {
    return parts.length > 0 ? parts : undefined;
  }

  const entries = Object.entries(value);

  if (entries.length === 0) {
    return parts;
  }

  const [key, child] = entries[0] ?? [];

  if (key === undefined) {
    return parts;
  }

  // A key with a plain value is query data (`details: 'yes'`), not a path segment.
  if (!isRecord(child) && parts.length > 0) {
    return parts;
  }

  return queryPath(child, [...parts, key]);
}

function getPath(value: unknown, segments: readonly string[]): unknown {
  let current = value;

  for (const segment of segments) {
    if (!isRecord(current) || !(segment in current)) {
      return undefined;
    }

    current = current[segment];
  }

  return current;
}

function setPath(value: unknown, segments: readonly string[]): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current = root;

  for (const segment of segments.slice(0, -1)) {
    const next: Record<string, unknown> = {};

    current[segment] = next;
    current = next;
  }

  const finalSegment = segments[segments.length - 1];

  if (finalSegment !== undefined) {
    current[finalSegment] = value;
  }

  return root;
}

function fixtureFiles(directory: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      files.push(...fixtureFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      files.push(fullPath);
    }
  }

  return files;
}

const RRD_KEY = 'show interface rrd';
const UTILIZATION_KEY = 'show interface channel-utilization';
const BRIDGE_KEY = 'show interface bridge0';
const PROBE_KEY = 'probe show device-list';
const STAT_KEY = 'show interface stat';

function readFixtureJson(...segments: string[]): unknown {
  return JSON.parse(readFileSync(path.join(...segments), 'utf8'));
}

// What the host, the plugins and mndwd read besides the per-plugin command fixtures: the device mode, the interface
// snapshot and its traffic, and the MWS backend's controller reads. All come from existing plugin fixtures.
function addDeviceFixtures(index: Map<string, unknown>, builtinRoot: string): void {
  // The host and mndwd wait for the device mode before they read interfaces or start the MWS plugin.
  index.set('show system mode', {active: 'router', selected: 'router'});

  const internetFixtures = path.join(builtinRoot, 'internet-widget', 'src', 'fixtures');
  const rrd = readFixtureJson(internetFixtures, 'rrd.dev3811.json') as {
    clock: unknown;
    interfaces: Record<string, Record<string, unknown>>;
  };

  index.set('show interface', readFixtureJson(internetFixtures, 'dev3811.show.json'));
  index.set('show sc interface', readFixtureJson(internetFixtures, 'dev3811.sc.json'));
  index.set('show sc interface ipoe', readFixtureJson(internetFixtures, 'dev3811.ipoe.json'));
  index.set('show clock date', rrd.clock);
  index.set('show ip route', readFixtureJson(internetFixtures, 'route.dev3811.json'));
  index.set('show ip name-server', readFixtureJson(internetFixtures, 'name-server.dev3811.json'));
  index.set(RRD_KEY, rrd.interfaces);
  index.set(STAT_KEY, readFixtureJson(internetFixtures, 'stat.dev3811.json'));

  const mwsFixtures = path.join(builtinRoot, 'mws-page', 'src', 'fixtures');
  const utilization = readFixtureJson(mwsFixtures, 'channel-utilization-controller.json') as Array<{
    show: {system: Record<string, unknown> & {rrd: Record<string, unknown>}};
  }>;

  index.set('show mws member', readFixtureJson(mwsFixtures, 'show-mws-member.json'));
  index.set('show version', readFixtureJson(mwsFixtures, 'show-version.json'));
  index.set('show system', utilization[0]?.show.system);
  index.set('show system rrd cpu', utilization[1]?.show.system.rrd.cpu);
  index.set('show system rrd memory', utilization[2]?.show.system.rrd.memory);
  index.set(UTILIZATION_KEY, utilization);
  index.set(BRIDGE_KEY, readFixtureJson(mwsFixtures, 'show-interface-bridge0.json'));

  const portsFixtures = path.join(builtinRoot, 'ports-widget', 'src', 'fixtures');
  const deviceList = readFixtureJson(portsFixtures, 'show-device-list.sanitized.json') as Array<{
    show: {'device-list': unknown};
  }>;
  const probe = readFixtureJson(portsFixtures, 'probe-show-device-list.json') as unknown[];

  index.set('show device-list', deviceList[0]?.show['device-list']);
  index.set(PROBE_KEY, probe[0]);
}

function loadFixtureIndex(fixtureRoot: string): Map<string, unknown> {
  const index = new Map<string, unknown>();
  const builtinRoot = path.join(fixtureRoot, 'plugins', 'builtin');

  for (const entry of readdirSync(builtinRoot, {withFileTypes: true})) {
    if (!entry.isDirectory()) {
      continue;
    }

    const fixtureDir = path.join(builtinRoot, entry.name, 'src', 'fixtures');

    try {
      for (const file of fixtureFiles(fixtureDir)) {
        const base = path.basename(file, '.json').toLowerCase();
        const command = base.split('.')[0]?.replaceAll('-', ' ');
        const payload: unknown = JSON.parse(readFileSync(file, 'utf8'));

        if (command !== undefined) {
          index.set(command, payload);
        }

        if (base.startsWith('dev3811.')) {
          const suffix = base.slice('dev3811.'.length).replaceAll('-', ' ');

          index.set(suffix, payload);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }

  addDeviceFixtures(index, builtinRoot);

  return index;
}

// The interface traffic reads carry the interface name (and the series name) as query data, so they answer per
// interface instead of per command.
function trafficAnswer(query: unknown, fixtures: Map<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(query) && query.probe === 'show device-list') {
    return fixtures.get(PROBE_KEY) as Record<string, unknown>;
  }

  const interfaceQuery = getPath(query, ['show', 'interface']);

  if (!isRecord(interfaceQuery)) {
    return undefined;
  }

  const rrd = interfaceQuery.rrd;
  const stat = interfaceQuery.stat;
  const utilization = getPath(interfaceQuery, ['channel-utilization', 'chart']);

  if (isRecord(utilization)) {
    // The batch order of the fixture is both radios at detail 0, then both at detail 1.
    const answers = fixtures.get(UTILIZATION_KEY) as Array<Record<string, unknown>>;
    const position = 3 + Number(utilization.detail) * 2 + (utilization.name === 'WifiMaster1' ? 1 : 0);

    return answers[position] ?? {};
  }

  if (typeof interfaceQuery.name === 'string') {
    return setPath(fixtures.get(BRIDGE_KEY), ['show', 'interface']);
  }

  if (isRecord(rrd)) {
    const byInterface = fixtures.get(RRD_KEY) as Record<string, Record<string, unknown>>;
    const series = byInterface[String(rrd.name)]?.[String(rrd.attribute)] ?? {data: []};

    return setPath(series, ['show', 'interface', 'rrd']);
  }

  if (isRecord(stat)) {
    const byInterface = fixtures.get(STAT_KEY) as Record<string, unknown>;

    return setPath(byInterface[String(stat.name)] ?? {}, ['show', 'interface', 'stat']);
  }

  return undefined;
}

function fixtureAnswer(query: unknown, fixtures: Map<string, unknown>): Record<string, unknown> {
  const traffic = trafficAnswer(query, fixtures);

  if (traffic !== undefined) {
    return traffic;
  }

  const segments = queryPath(query);

  if (segments === undefined) {
    return {};
  }

  const command = segments.join(' ').toLowerCase();
  const fixture = fixtures.get(command)
    ?? [...fixtures.entries()].find(([name]) => name.startsWith(`${command} `))?.[1];

  if (fixture === undefined) {
    return setPath({}, segments);
  }

  let source = fixture;

  if (Array.isArray(source) && source.length === 1) {
    source = source[0];
  }

  const nested = getPath(source, segments);
  const result = nested === undefined ? source : nested;

  return setPath(result, segments);
}

const NDM_CONSTANTS_FIXTURE = (fixtureRoot: string): string =>
  path.join(fixtureRoot, 'daemon', 'mndwd', 'internal', 'deviceinfo', 'testdata', 'ndmConstants-hopper.json');

function readDeviceFact(segments: string[], fixtures: Map<string, unknown>): unknown {
  return fixtures.get(segments.join(' ')) ?? {};
}

function respondToRci(request: IncomingMessage, response: ServerResponse, fixtures: Map<string, unknown>): void {
  void readJsonValue(request).then((body) => {
    if (!Array.isArray(body)) {
      // A single query object is mndwd's token probe: an answer without a `probe` key means the controller needs no
      // token, which is what the MWS backend path needs here.
      sendJson(response, 200, {});

      return;
    }

    sendJson(response, 200, body.map((query) => fixtureAnswer(query, fixtures)));
  })
    .catch(() => sendJson(response, 400, []));
}

async function handleAuth(
  request: IncomingMessage,
  response: ServerResponse,
  protocol: 'ndw2' | 'ndw4',
  authenticated: Set<string>,
  handshakes: Map<string, Ndw4Challenge>,
): Promise<void> {
  const session = cookieValue(request) ?? randomBytes(18).toString('hex');

  setSessionCookie(response, session);

  if (request.method === 'GET' && authenticated.has(session)) {
    response.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'});
    response.end('authenticated');

    return;
  }

  if (request.method === 'GET') {
    if (protocol === 'ndw2') {
      response.writeHead(
        401,
        {
          'X-NDM-Challenge': NDW2_CHALLENGE,
          'X-NDM-Realm': NDW2_REALM,
          'WWW-Authenticate':
            `x-ndw2-interactive realm="${NDW2_REALM}" challenge="${NDW2_CHALLENGE}" session_id="${session}" session_cookie="${SESSION_COOKIE}"`,
        },
      );
    } else {
      response.writeHead(
        401,
        {
          'WWW-Authenticate': 'x-ndw4-interactive realm="mndw CSP e2e" endpoint="/auth/ndw4"',
        },
      );
    }

    response.end();

    return;
  }

  const body = await readJson(request);

  if (protocol === 'ndw2' && request.url === '/auth') {
    const inner = createHash('md5').update(`${String(body.login)}:${NDW2_REALM}:${PASSWORD}`)
      .digest('hex');
    const expected = createHash('sha256').update(NDW2_CHALLENGE + inner)
      .digest('hex');
    const passwordProof = typeof body.password === 'string' ? body.password : '';
    const supplied = Buffer.from(passwordProof, 'utf8');
    const expectedBytes = Buffer.from(expected, 'utf8');

    if (body.login === USERNAME && equalBytes(supplied, expectedBytes)) {
      authenticated.add(session);
      response.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
      response.end('{}');

      return;
    }

    response.writeHead(401);
    response.end();

    return;
  }

  if (protocol !== 'ndw4' || request.url !== '/auth/ndw4') {
    response.writeHead(404);
    response.end();

    return;
  }

  const clientNonce = typeof body.nonce === 'string' ? body.nonce : '';

  if (typeof body['signature-proof'] === 'string') {
    const challenge = handshakes.get(session);
    const signature = challenge?.signature;
    const expected = challenge === undefined || signature === undefined
      ? new Uint8Array()
      : xor(
        challenge.clientKey,
        hmac(challenge.storedKey, `${challenge.authMessage};signature4=${signature}`),
      );
    const supplied = Buffer.from(body['signature-proof'], 'base64');

    if (body.login === USERNAME && challenge !== undefined && equalBytes(supplied, expected)) {
      authenticated.add(session);
      handshakes.delete(session);
      response.writeHead(200);
      response.end();

      return;
    }

    sendNdw4Reply(response, 401, {error: 'client signature proof did not match'});

    return;
  }

  if (typeof body.proof === 'string') {
    const challenge = handshakes.get(session);
    const expected = challenge === undefined
      ? new Uint8Array()
      : xor(challenge.clientKey, hmac(challenge.storedKey, challenge.authMessage));
    const supplied = Buffer.from(body.proof, 'base64');

    if (body.login !== USERNAME || challenge === undefined || !equalBytes(supplied, expected)) {
      handshakes.delete(session);
      sendNdw4Reply(response, 401, {error: 'client proof did not match'});

      return;
    }

    sendNdw4Reply(response, 401, {signature: challenge.signature});

    return;
  }

  if (body.login !== USERNAME || clientNonce.length === 0) {
    sendNdw4Reply(response, 401, {error: 'invalid login or nonce'});

    return;
  }

  const challenge = await deriveNdw4Challenge(USERNAME, PASSWORD, clientNonce);

  handshakes.set(session, challenge);

  const nonce2 = challenge.authMessage.match(/nonce2=([^,;]+)/)?.[1] ?? '';
  const salt2 = challenge.authMessage.match(/salt2=([^;]+)/)?.[1] ?? '';

  sendNdw4Reply(response, 401, {salt: salt2, nonce: nonce2, iter: 1, memcost: 8});
}

function addCors(response: ServerResponse): void {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

export function createStubRouterHandler(options: StubRouterOptions): StubRouterHandler {
  const fixtures = loadFixtureIndex(options.fixtureRoot);
  const authenticated = new Set<string>();
  const handshakes = new Map<string, Ndw4Challenge>();

  return (request, response) => {
    addCors(response);

    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();

      return;
    }

    const url = new URL(request.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/foreign.js') {
      response.writeHead(200, {'Content-Type': 'text/javascript; charset=utf-8'});
      response.end('export default "foreign module loaded";');

      return;
    }

    if (url.pathname === '/foreign.txt') {
      response.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'});
      response.end('foreign fetch loaded');

      return;
    }

    if (url.pathname === '/foreign.png') {
      response.writeHead(200, {'Content-Type': 'image/png'});
      response.end(Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r9sAAAAASUVORK5CYII=',
        'base64',
      ));

      return;
    }

    if (url.pathname === '/health') {
      response.writeHead(200, {'Content-Type': 'text/plain'});
      response.end('ready');

      return;
    }

    if (url.pathname === '/auth' || url.pathname === '/auth/ndw4') {
      void handleAuth(request, response, options.protocol, authenticated, handshakes).catch(() => {
        if (!response.headersSent) {
          response.writeHead(400);
        }

        response.end();
      });

      return;
    }

    if (request.method === 'GET' && url.pathname === '/ndmConstants.json') {
      sendJson(response, 200, JSON.parse(readFileSync(NDM_CONSTANTS_FIXTURE(options.fixtureRoot), 'utf8')));

      return;
    }

    if (request.method === 'GET' && url.pathname.startsWith('/rci/show/')) {
      // mndwd reads the device mode and firmware components with plain GETs; without them the MWS plugin stays gated.
      const segments = url.pathname.slice('/rci/'.length).split('/');

      sendJson(response, 200, readDeviceFact(segments, fixtures));

      return;
    }

    if (url.pathname === '/rci' || url.pathname.startsWith('/rci/')) {
      respondToRci(request, response, fixtures);

      return;
    }

    response.writeHead(404);
    response.end();
  };
}

export async function startStubRouter(options: StubRouterOptions): Promise<StubRouter> {
  const server = createServer(createStubRouterHandler(options));

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);

    server.once('error', onError);
    server.listen(
      options.port ?? 0,
      '127.0.0.1',
      () => {
        server.off('error', onError);
        resolve();
      },
    );
  });

  const address = server.address();

  if (address === null || typeof address === 'string') {
    throw new Error('Stub router did not bind a TCP port');
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => error === undefined ? resolve() : reject(error));
      }),
  };
}
