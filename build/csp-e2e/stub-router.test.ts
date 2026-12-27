import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import {createRequire} from 'node:module';
import {Readable} from 'node:stream';
import type {IncomingHttpHeaders, IncomingMessage, ServerResponse} from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {REPO_ROOT} from './stage.js';
import {type StubRouterHandler, createStubRouterHandler} from './stub-router.js';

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

interface HandlerResponse {
  status: number;
  readonly headers: Map<string, string>;
  body: string;
  readonly done: Promise<void>;
}

const hostRequire = createRequire(path.join(__dirname, '../../frontend/host/package.json'));
const hashWasm = hostRequire('hash-wasm') as HashWasmModule;
const USERNAME = 'admin';
const PASSWORD = 'mndw-csp-e2e-password';

function argon2id(options: ArgonOptions): Promise<Uint8Array> {
  return hashWasm.argon2id(options);
}

class MemoryResponse {
  public status = 0;
  public readonly headers = new Map<string, string>();
  public body = '';
  public headersSent = false;
  private readonly resolveDone: () => void;
  public readonly done: Promise<void>;

  constructor() {
    let resolveDone = (): void => {};

    this.done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.resolveDone = resolveDone;
  }

  public setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  public writeHead(status: number, headers: Record<string, string> = {}): this {
    this.status = status;
    this.headersSent = true;

    for (const [name, value] of Object.entries(headers)) {
      this.setHeader(name, value);
    }

    return this;
  }

  public end(body: string | Buffer = ''): this {
    this.body = Buffer.isBuffer(body) ? body.toString('utf8') : body;

    this.resolveDone();

    return this;
  }
}

function makeRequest(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): IncomingMessage {
  const stream = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  const incomingHeaders: IncomingHttpHeaders = {};

  for (const [name, value] of Object.entries(headers)) {
    incomingHeaders[name.toLowerCase()] = value;
  }

  return Object.assign(stream, {method, url, headers: incomingHeaders}) as IncomingMessage;
}

async function dispatch(
  handler: StubRouterHandler,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HandlerResponse> {
  const response = new MemoryResponse();

  handler(makeRequest(method, url, body, headers), response as unknown as ServerResponse);
  await response.done;

  return response;
}

function sessionCookie(response: HandlerResponse): string {
  const cookie = response.headers.get('set-cookie');

  assert.ok(cookie, 'stub should set a session cookie');

  return cookie.split(';', 1)[0] ?? '';
}

function header(response: HandlerResponse, name: string): string {
  return response.headers.get(name.toLowerCase()) ?? '';
}

function decodeNdw4Reply(response: HandlerResponse): Record<string, unknown> {
  return JSON.parse(Buffer.from(header(response, 'x-ndm-data'), 'base64').toString('utf8')) as Record<string, unknown>;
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

function encodeProof(key: Uint8Array, storedKey: Uint8Array, authMessage: string): string {
  const signature = createHmac('sha3-512', storedKey).update(authMessage).digest();
  const proof = Uint8Array.from(key, (byte, index) => xorByte(byte, signature[index] ?? 0));

  return Buffer.from(proof).toString('base64');
}

void test('NDW2 router authenticates a valid proof and rejects an invalid proof', async () => {
  const handler = createStubRouterHandler({protocol: 'ndw2', fixtureRoot: REPO_ROOT});
  const initial = await dispatch(handler, 'GET', '/auth');
  const cookie = sessionCookie(initial);
  const realm = header(initial, 'x-ndm-realm');
  const challenge = header(initial, 'x-ndm-challenge');

  assert.equal(initial.status, 401);
  assert.ok(realm);
  assert.ok(challenge);

  const inner = createHash('md5').update(`${USERNAME}:${realm}:${PASSWORD}`)
    .digest('hex');
  const passwordProof = createHash('sha256').update(challenge + inner)
    .digest('hex');
  const authenticated = await dispatch(handler, 'POST', '/auth', {login: USERNAME, password: passwordProof}, {cookie});

  assert.equal(authenticated.status, 200);
  assert.equal((await dispatch(handler, 'GET', '/auth', undefined, {cookie})).status, 200);

  const rejectedInitial = await dispatch(handler, 'GET', '/auth');
  const rejected = await dispatch(
    handler,
    'POST',
    '/auth',
    {login: USERNAME, password: 'bad-proof'},
    {cookie: sessionCookie(rejectedInitial)},
  );

  assert.equal(rejected.status, 401);
});

void test('NDW4 router verifies both proofs and rejects a bad client proof', async () => {
  const handler = createStubRouterHandler({protocol: 'ndw4', fixtureRoot: REPO_ROOT});
  const initial = await dispatch(handler, 'GET', '/auth');
  const cookie = sessionCookie(initial);
  const clientNonce = Buffer.from('csp-e2e-client-nonce').subarray(0, 16)
    .toString('base64');
  const challengeResponse = await dispatch(
    handler,
    'POST',
    '/auth/ndw4',
    {login: USERNAME, nonce: clientNonce},
    {cookie},
  );
  const challenge = decodeNdw4Reply(challengeResponse) as {
    nonce: string;
    salt: string;
    iter: number;
    memcost: number;
  };
  const authMessage = [
    `login1=${USERNAME},nonce1=${clientNonce}`,
    `iter2=${challenge.iter},memcost2=${challenge.memcost},nonce2=${challenge.nonce},salt2=${challenge.salt}`,
    `login3=${USERNAME},nonce3=${challenge.nonce}`,
  ].join(';');
  const saltedPassword = await argon2id({
    password: PASSWORD,
    salt: Buffer.from(challenge.salt, 'base64'),
    iterations: challenge.iter,
    parallelism: 1,
    memorySize: challenge.memcost,
    hashLength: 64,
    outputType: 'binary',
  });
  const clientKey = createHmac('sha3-512', saltedPassword).update('NDW4 Interactive Client Key')
    .digest();
  const storedKey = createHash('sha3-512').update(clientKey)
    .digest();
  const serverKey = createHmac('sha3-512', saltedPassword).update('NDW4 Interactive Server Key')
    .digest();
  const phaseTwo = await dispatch(
    handler,
    'POST',
    '/auth/ndw4',
    {login: USERNAME, nonce: challenge.nonce, proof: encodeProof(clientKey, storedKey, authMessage)},
    {cookie},
  );
  const secondReply = decodeNdw4Reply(phaseTwo) as {signature: string};
  const expectedSignature = createHmac('sha3-512', serverKey).update(authMessage)
    .digest();

  assert.equal(phaseTwo.status, 401);
  assert.deepEqual(Buffer.from(secondReply.signature, 'base64'), expectedSignature);

  const signatureProof = encodeProof(clientKey, storedKey, `${authMessage};signature4=${secondReply.signature}`);
  const phaseThree = await dispatch(
    handler,
    'POST',
    '/auth/ndw4',
    {'login': USERNAME, 'nonce': challenge.nonce, 'signature-proof': signatureProof},
    {cookie},
  );

  assert.equal(phaseThree.status, 200);
  assert.equal((await dispatch(handler, 'GET', '/auth', undefined, {cookie})).status, 200);

  const rejectedInitial = await dispatch(handler, 'GET', '/auth');
  const rejectedCookie = sessionCookie(rejectedInitial);
  const rejectedChallenge = await dispatch(
    handler,
    'POST',
    '/auth/ndw4',
    {login: USERNAME, nonce: clientNonce},
    {cookie: rejectedCookie},
  );
  const badProof = await dispatch(
    handler,
    'POST',
    '/auth/ndw4',
    {login: USERNAME, nonce: clientNonce, proof: Buffer.alloc(64, 2).toString('base64')},
    {cookie: rejectedCookie},
  );

  assert.equal(rejectedChallenge.status, 401);
  assert.equal(badProof.status, 401);
  assert.match(Buffer.from(header(badProof, 'x-ndm-data'), 'base64').toString('utf8'), /proof did not match/);
});

void test('router answers RCI queries using builtin plugin fixtures', async () => {
  const handler = createStubRouterHandler({protocol: 'ndw2', fixtureRoot: REPO_ROOT});
  const response = await dispatch(handler, 'POST', '/rci/', [{show: {version: {}}}]);
  const answers = JSON.parse(response.body) as Array<{show?: {version?: {release?: string}}}>;

  assert.equal(response.status, 200);
  assert.match(answers[0]?.show?.version?.release ?? '', /^5\./);
});

void test('router tells the device mode, the interface list and the token probe the way mndwd and the host read them', async () => {
  const handler = createStubRouterHandler({protocol: 'ndw2', fixtureRoot: REPO_ROOT});
  const batch = await dispatch(
    handler,
    'POST',
    '/rci/',
    [{show: {system: {mode: {}}}}, {show: {interface: {details: 'yes'}}}],
  );
  const [mode, interfaces] = JSON.parse(batch.body) as Array<
    {show: {system?: {mode: {active: string}}; interface?: object}}
  >;

  assert.equal(mode?.show.system?.mode.active, 'router');
  assert.ok(Object.keys(interfaces?.show.interface ?? {}).length > 1, 'query data must not become part of the path');

  const probe = await dispatch(handler, 'POST', '/rci/', {probe: 'authentication token generate'});

  assert.deepEqual(JSON.parse(probe.body), {});

  const components = await dispatch(handler, 'GET', '/rci/show/version');

  assert.match((JSON.parse(components.body) as {ndw: {components: string}}).ndw.components, /\bmws\b/);
});
