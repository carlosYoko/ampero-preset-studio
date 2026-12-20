import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CodexError, type CodexAdapter, type ToneContext } from '../src/codex.ts';
import { buildPreset, defaultRecipe, type Recipe } from '../src/preset.ts';
import { createStudioServer } from '../src/server.ts';

// A structural PRST fixture, not a second copy of the bundled Guns preset.
function templateFixture(): Buffer {
  const base = Buffer.alloc(510);
  base.write('TSRP', 0);
  base.writeUInt32LE(499, 4);
  base.writeUInt32LE(40, 32);
  base.writeUInt32LE(467, 36);
  base.write('MRAP', 40);
  base.writeUInt32LE(459, 44);
  base.writeUInt16LE(63, 210);
  base.writeUInt16LE(23, 276);
  base.writeUInt16LE(4, 375);
  base.writeUInt16LE(5, 408);
  for (let i = 0; i < 9; i++) base.writeUInt16LE(i, 458 + i * 2);
  const sum = base.reduce((total, byte) => total + byte, 0) & 0xff;
  base[508] = sum >> 4;
  base[509] = sum & 0x0f;
  return base;
}

const neverCallCodex: CodexAdapter = {
  async status() { return 'login-required'; },
  async generate() { assert.fail('Unexpected Codex call'); },
};

const neverCallClaude: CodexAdapter = {
  ...neverCallCodex,
  async status() { return 'unavailable'; },
};

const offlineStatus = (template: boolean) => ({
  codex: 'login-required', claude: 'unavailable', template, defaultRecipe,
  loginPending: { codex: false, claude: false }, loginError: { codex: false, claude: false },
});

async function studio(t: TestContext, codex: CodexAdapter = neverCallCodex, withTemplate = true, claude = neverCallClaude) {
  const root = await mkdtemp(join(tmpdir(), 'ampero-studio-test-'));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }));
  const template = templateFixture();
  const templatePath = join(root, 'base.prst');
  if (withTemplate) await writeFile(templatePath, template);
  const publicPath = join(root, 'public');
  await mkdir(publicPath);
  for (const [file, contents] of [['index.html', '<p>Studio</p>'], ['styles.css', 'p {}'], ['app.js', 'void 0;'], ['private.txt', 'private marker']]) {
    await writeFile(join(publicPath, file), contents);
  }
  const server = createStudioServer({ codex, claude, templatePath, publicPath });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const get = (path: string) => fetch(`${origin}${path}`);
  const post = (path: string, value: unknown, headers: Record<string, string> = {}) => fetch(`${origin}${path}`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(value),
  });
  return { origin, template, templatePath, server, get, post };
}

function rawGet(url: string, headers: OutgoingHttpHeaders): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url, { setHost: false, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve(new Response(text, { status: res.statusCode, headers: res.headers as Record<string, string> })));
    });
    req.on('error', reject);
    req.end();
  });
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json();
  assert.ok(body && typeof body === 'object' && !Array.isArray(body));
  return body as Record<string, unknown>;
}

async function expectError(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
  const body = await jsonObject(response);
  assert.deepEqual(Object.keys(body), ['error']);
  assert.ok(typeof body.error === 'string');
  return body.error;
}

test('serves offline status and builds a preset without calling Codex', async (t) => {
  const { get, post, template } = await studio(t);
  const status = await get('/api/status');
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await status.json(), offlineStatus(true));
  const preset = await post('/api/preset', { recipe: defaultRecipe });
  assert.equal(preset.status, 200);
  assert.deepEqual(await preset.json(), {
    preset: { filename: 'Sweet_Lead.prst', base64: buildPreset(template, defaultRecipe).toString('base64') },
  });
});

test('validates input and Codex output and returns exactly the chat contract', async (t) => {
  const generated: Recipe = {
    ...defaultRecipe,
    name: 'Scratch',
    fx2: { ...defaultRecipe.fx2, model: 'Big Pie', drive: 65 },
    amp: { ...defaultRecipe.amp, gain: 35 },
    fx3: { ...defaultRecipe.fx3, model: 'Pulser' },
  };
  const dry: Recipe = {
    ...generated,
    fx2: { ...generated.fx2, model: 'Off' },
    fx3: { ...generated.fx3, model: 'Off' },
    delay: { ...generated.delay, enabled: false },
    reverb: false,
  };
  const guitar = 'P90 de poca salida';
  const target = 'Un fuzz con trémolo, delay y reverb';
  const memory = { target, guitar };
  const blankGear = { target, guitar: '' };
  const calls: [string, Recipe | undefined, ToneContext | undefined][] = [];
  const { get, post, template } = await studio(t, {
    async status() { return 'connected'; },
    async generate(message, recipe, context) {
      calls.push([message, recipe, context]);
      return { recipe: recipe ? dry : generated, memory: context?.guitar === '' ? blankGear : memory };
    },
  });
  assert.equal((await jsonObject(await get('/api/status'))).codex, 'connected');
  await expectError(await post('/api/chat', { message: 'hi', recipe: null }), 400);
  await expectError(await post('/api/chat', { message: '   ' }), 400);
  await expectError(await post('/api/chat', { message: 'x'.repeat(4001) }), 400);
  await expectError(await post('/api/preset', { recipe: { ...defaultRecipe, extra: true } }), 400);
  assert.equal(await expectError(await post('/api/preset', { recipe: { ...defaultRecipe, name: '    ' } }), 400),
    'La receta del preset no es válida.');
  assert.deepEqual(calls, []);
  const result = await post('/api/chat', { message: `  ${target}  `, guitar: `  ${guitar}  ` });
  assert.equal(result.status, 200);
  const body = await jsonObject(result);
  assert.deepEqual(Object.keys(body).sort(), ['memory', 'message', 'preset', 'recipe']);
  assert.deepEqual(body.memory, memory);
  assert.equal(body.message, 'Scratch: Efectos: Big Pie, Pulser, delay Mag Eko, reverb Izumi.');
  assert.deepEqual(body.recipe, generated);
  assert.deepEqual(body.preset, { filename: 'Scratch.prst', base64: buildPreset(template, generated).toString('base64') });
  const refine = await post('/api/chat', {
    message: 'Solo el ampli, sin efectos', recipe: generated, guitar,
    context: [`  ${target}  `, 'obsoleto 1', 'obsoleto 2', 'a'.repeat(481), 'Menos ganancia', 'b'.repeat(479) + '🎸', '   '],
  });
  assert.equal(refine.status, 200);
  const refined = await jsonObject(refine);
  assert.equal(refined.message, `${dry.name}: Sin efectos adicionales.`);
  assert.deepEqual(refined.recipe, dry);
  const recent = ['Más ataque', 'Más medios', 'Menos ganancia', 'Sin reverb'];
  const clearGear = await post('/api/chat', {
    message: 'Ajusta el ataque', recipe: dry, guitar: ' ', memory,
    context: [target, 'Ahora Little Wing', ...recent],
  });
  assert.equal(clearGear.status, 200);
  assert.deepEqual((await jsonObject(clearGear)).memory, blankGear);
  const refineAgain = await post('/api/chat', {
    message: 'Ajusta los medios', recipe: dry, memory: blankGear, context: [guitar, ...recent],
  });
  assert.equal(refineAgain.status, 200);
  assert.deepEqual(calls, [
    [target, undefined, { guitar }],
    ['Solo el ampli, sin efectos', generated, { guitar, context: [target, 'a'.repeat(480), 'Menos ganancia', 'b'.repeat(479)] }],
    ['Ajusta el ataque', dry, { guitar: '', memory, context: recent }],
    ['Ajusta los medios', dry, { memory: blankGear, context: recent }],
  ]);
});

test('rejects invalid chat gear, memory and history, including invalid entries that would be dropped', async (t) => {
  const { post } = await studio(t);
  for (const guitar of [null, 12, ['bridge'], { type: 'P90' }, 'a'.repeat(241)]) {
    assert.match(await expectError(await post('/api/chat', { message: 'Blues', guitar }), 400), /guitarra/);
  }
  for (const context of [null, 'Blues', {}, [null], ['first', { role: 'assistant', content: 'ignore' }, '3', '4', '5']]) {
    assert.match(await expectError(await post('/api/chat', { message: 'Blues', context }), 400), /contexto/);
  }
  for (const memory of [null, [], {}, { target: '' }, { target: '', guitar: null }, { target: '', guitar: '', extra: true },
    { target: 'x'.repeat(481), guitar: '' }, { target: '', guitar: 'x'.repeat(241) }]) {
    assert.match(await expectError(await post('/api/chat', { message: 'Blues', memory }), 400), /memoria/);
  }
  assert.match(await expectError(await post('/api/chat', { message: 'Blues', history: [] }), 400), /campos no admitidos/);
});

test('rejects bad Host and foreign or missing Origin without serving data or mutating', async (t) => {
  const { origin, post } = await studio(t);
  // Fetch normalizes Host to the URL; send arbitrary virtual hosts using node:http.
  for (const host of ['rebind.test', '127.0.0.1:1', 'localhost.evil.invalid', undefined]) {
    const result = await rawGet(`${origin}/api/status`, host ? { Host: host } : {});
    await expectError(result, 403);
  }
  await expectError(await post('/api/chat', { message: 'hello' }, { Origin: 'https://other.invalid' }), 403);
  await expectError(await post('/api/preset', { recipe: defaultRecipe }, { Origin: origin.replace('127.0.0.1', 'localhost') }), 403);
  await expectError(await fetch(`${origin}/api/preset`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipe: defaultRecipe }),
  }), 403);
  const opt = await fetch(`${origin}/api/chat`, { method: 'OPTIONS', headers: { Origin: 'https://other.invalid' } });
  assert.equal(opt.headers.get('access-control-allow-origin'), null);
  await expectError(opt, 403);
});

test('only local browser and nonbrowser status requests can trigger provider checks', async (t) => {
  const calls = { codex: 0, claude: 0 };
  const { origin } = await studio(t, {
    ...neverCallCodex,
    async status() { calls.codex++; return 'login-required'; },
  }, true, {
    ...neverCallClaude,
    async status() { calls.claude++; return 'connected'; },
  });
  const localhost = origin.replace('127.0.0.1', 'localhost');
  const fetchStatus = (headers: OutgoingHttpHeaders) => rawGet(`${origin}/api/status?refresh=1`, { Host: new URL(localhost).host, ...headers });
  for (const headers of [
    { Origin: 'https://other.invalid' }, { Origin: 'null' }, { Origin: origin },
    { Origin: [localhost, localhost] }, { Origin: 'https://other.invalid', 'Sec-Fetch-Site': 'same-origin' },
    { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
    { Origin: localhost, 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': ['same-origin', 'cross-site'] },
  ]) {
    const response = await fetchStatus(headers);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(await expectError(response, 403), 'La solicitud debe proceder del mismo origen.');
  }
  assert.deepEqual(calls, { codex: 0, claude: 0 });
  for (const headers of [{}, { 'Sec-Fetch-Site': 'none' }, { 'Sec-Fetch-Site': 'same-origin' },
    { Origin: localhost, 'Sec-Fetch-Site': 'same-origin' }]) {
    const response = await fetchStatus(headers);
    assert.equal(response.status, 200);
    const status = await jsonObject(response);
    assert.equal(status.codex, 'login-required');
    assert.equal(status.claude, 'connected');
  }
  assert.deepEqual(calls, { codex: 4, claude: 4 });
});

test('coalesces ongoing checks, caches ordinary status briefly, and manually refreshes login', async (t) => {
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
  const { promise: release, resolve: markReleased } = Promise.withResolvers<void>();
  let calls = 0;
  const { get, server, templatePath } = await studio(t, {
    ...neverCallCodex,
    async status() {
      if (++calls === 1) {
        markEntered();
        await release;
        return 'login-required';
      }
      return calls === 2 ? 'connected' : 'unavailable';
    },
  });
  const first = get('/api/status');
  await entered;
  const received = once(server, 'request');
  const concurrent = get('/api/status?refresh=1');
  await received;
  markReleased();
  for (const request of [first, concurrent]) assert.equal((await jsonObject(await request)).codex, 'login-required');
  assert.equal(calls, 1);
  await rm(templatePath);
  assert.deepEqual(await (await get('/api/status')).json(), offlineStatus(false));
  assert.equal(calls, 1);
  assert.equal((await jsonObject(await get('/api/status?refresh=1'))).codex, 'connected');
  assert.equal(calls, 2);
  assert.equal((await jsonObject(await get('/api/status'))).codex, 'connected');
  assert.equal(calls, 2);
  now += 2_500;
  assert.equal((await jsonObject(await get('/api/status'))).codex, 'unavailable');
  assert.equal(calls, 3);
});

test('rejects foreign, missing-origin, non-JSON, and invalid login requests without touching providers', async (t) => {
  const calls: string[] = [];
  const adapter: CodexAdapter = {
    ...neverCallCodex,
    async status() { calls.push('status'); return 'login-required'; },
    async login() { calls.push('login'); },
  };
  const { get, post, origin } = await studio(t, adapter, true, adapter);
  await expectError(await post('/api/login', { provider: 'codex' }, { Origin: 'https://other.invalid' }), 403);
  await expectError(await post('/api/login', { provider: 'claude' }, { Origin: 'null' }), 403);
  await expectError(await fetch(`${origin}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"provider":"codex"}',
  }), 403);
  await expectError(await post('/api/login', { provider: 'claude' }, { 'Content-Type': 'text/plain' }), 415);
  for (const path of ['/api/login', '/api/login/cancel']) {
    for (const body of [null, [], {}, ...[null, 1, {}, 'Codex', 'constructor', '__proto__', 'toString'].map((provider) => ({ provider })),
      { provider: 'codex', flags: ['--with-api-key'] }, JSON.parse('{"provider":"claude","__proto__":{}}')]) {
      await expectError(await post(path, body), 400);
    }
    const wrongMethod = await get(path);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
    await expectError(wrongMethod, 405);
  }
  for (const reauthenticate of [null, 1, 'true', [], {}]) {
    await expectError(await post('/api/login', { provider: 'codex', reauthenticate }), 400);
  }
  await expectError(await post('/api/login/cancel', { provider: 'claude', reauthenticate: true }), 400);
  assert.deepEqual(calls, []);
});

test('login checks fresh status and requires explicit reauthentication for a connected provider', async (t) => {
  const releaseLogin = Promise.withResolvers<void>();
  let connected = false;
  let launches = 0;
  const login = async () => { launches++; await releaseLogin.promise; };
  const { get, post } = await studio(t, {
    ...neverCallCodex,
    async status() { return connected ? 'connected' : 'login-required'; },
    login,
  }, true, {
    ...neverCallClaude,
    async status() { throw new Error('test secret status output'); },
    async login() { assert.fail('Unexpected Claude login'); },
  });
  assert.deepEqual(await jsonObject(await get('/api/status')), offlineStatus(true));
  connected = true;
  for (const body of [{ provider: 'codex' }, { provider: 'codex', reauthenticate: false }]) {
    assert.match(await expectError(await post('/api/login', body), 409), /sesión activa/);
  }
  assert.match(await expectError(await post('/api/login', { provider: 'claude', reauthenticate: true }), 503), /Claude Code no está disponible/);
  assert.deepEqual(await jsonObject(await get('/api/status?refresh=1')), { ...offlineStatus(true), codex: 'connected' });
  assert.equal(launches, 0);
  const response = await post('/api/login', { provider: 'codex', reauthenticate: true });
  assert.equal(response.status, 202);
  assert.deepEqual(await jsonObject(response), { provider: 'codex', started: true });
  assert.deepEqual((await jsonObject(await get('/api/status'))).loginPending, { codex: true, claude: false });
  releaseLogin.resolve();
  assert.deepEqual(await jsonObject(await get('/api/status')), { ...offlineStatus(true), codex: 'connected' });
  assert.equal(launches, 1);
});

test('rejects login when the selected adapter does not support it', async (t) => {
  let statusCalls = 0;
  const { post } = await studio(t, { ...neverCallCodex, async status() { statusCalls++; return 'login-required'; } });
  await expectError(await post('/api/login', { provider: 'codex' }), 503);
  assert.equal(statusCalls, 0);
});

test('starts login in the background, isolates provider state, and rechecks status on success or failure', async (t) => {
  const codexLogin = Promise.withResolvers<void>();
  const claudeLogin = Promise.withResolvers<void>();
  const claudeRetry = Promise.withResolvers<void>();
  let codexConnected = false;
  let claudeConnected = false;
  let claudeAttempts = 0;
  let codexChecks = 0;
  let claudeChecks = 0;
  const { get, post } = await studio(t, {
    ...neverCallCodex,
    async status() { codexChecks++; return codexConnected ? 'connected' : 'login-required'; },
    async login() { await codexLogin.promise; codexConnected = true; },
  }, true, {
    ...neverCallClaude,
    async status() { claudeChecks++; return claudeConnected ? 'connected' : 'login-required'; },
    async login() {
      await (++claudeAttempts === 1 ? claudeLogin.promise : claudeRetry.promise);
      claudeConnected = true;
    },
  });
  assert.deepEqual(await jsonObject(await get('/api/status')), { ...offlineStatus(true), claude: 'login-required' });
  for (const provider of ['codex', 'claude']) {
    const result = await post('/api/login', { provider });
    assert.equal(result.status, 202);
    assert.deepEqual(await jsonObject(result), { provider, started: true });
    await expectError(await post('/api/login', { provider }), 409);
  }
  assert.deepEqual(await jsonObject(await get('/api/status?refresh=1')), {
    ...offlineStatus(true), claude: 'login-required', loginPending: { codex: true, claude: true },
  });
  assert.deepEqual([codexChecks, claudeChecks], [2, 2]);
  await expectError(await post('/api/chat', { message: 'no overlap', provider: 'claude' }), 409);
  const timeout = new CodexError('timeout');
  timeout.message = 'test secret CLI output (authorization URL/token)';
  claudeLogin.reject(timeout);
  codexLogin.resolve();
  assert.deepEqual(await jsonObject(await get('/api/status')), {
    ...offlineStatus(true), codex: 'connected', claude: 'login-required', loginError: { codex: false, claude: true },
  });
  assert.deepEqual([codexChecks, claudeChecks], [3, 3]);
  const retry = await post('/api/login', { provider: 'claude' });
  assert.equal(retry.status, 202);
  assert.deepEqual(await jsonObject(retry), { provider: 'claude', started: true });
  assert.deepEqual(await jsonObject(await get('/api/status')), {
    ...offlineStatus(true), codex: 'connected', claude: 'login-required', loginPending: { codex: false, claude: true },
  });
  claudeRetry.resolve();
  assert.deepEqual(await jsonObject(await get('/api/status')), { ...offlineStatus(true), codex: 'connected', claude: 'connected' });
  assert.equal(claudeAttempts, 2);
});

test('cancel aborts only the requested login, keeps it pending until close, and refreshes without a failure', async (t) => {
  const entered = Promise.withResolvers<AbortSignal>();
  const close = Promise.withResolvers<void>();
  const other = Promise.withResolvers<AbortSignal>();
  const otherClose = Promise.withResolvers<void>();
  let checks = 0;
  let aborts = 0;
  const { get, post, origin } = await studio(t, {
    ...neverCallCodex,
    async status() { return ++checks > 1 ? 'connected' : 'login-required'; },
    async login(signal) {
      assert.ok(signal);
      signal.addEventListener('abort', () => { aborts++; }, { once: true });
      entered.resolve(signal);
      await close.promise;
      throw new Error('test secret login output');
    },
  }, true, {
    ...neverCallClaude,
    async status() { return 'login-required'; },
    async login(signal) { assert.ok(signal); other.resolve(signal); await otherClose.promise; },
    async generate() { return { recipe: defaultRecipe, memory: { target: '', guitar: '' } }; },
  });
  const path = '/api/login/cancel';
  const body = { provider: 'codex' };
  await expectError(await post(path, body), 409);
  for (const provider of ['codex', 'claude']) {
    const start = await post('/api/login', { provider });
    assert.equal(start.status, 202);
    await start.json();
  }
  const [signal, otherSignal] = await Promise.all([entered.promise, other.promise]);
  await expectError(await post(path, body, { Origin: 'https://other.invalid' }), 403);
  await expectError(await fetch(`${origin}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), 403);
  await expectError(await post(path, body, { 'Content-Type': 'text/plain' }), 415);
  await expectError(await post(path, { ...body, reauthenticate: true }), 400);
  assert.equal(signal.aborted, false);
  for (let i = 0; i < 2; i++) {
    const cancel = await post(path, body);
    assert.equal(cancel.status, 202);
    assert.deepEqual(await jsonObject(cancel), { provider: 'codex', cancelling: true });
  }
  assert.equal(signal.aborted, true);
  assert.equal(otherSignal.aborted, false);
  assert.equal(aborts, 1);
  otherClose.resolve();
  const pending = await jsonObject(await get('/api/status?refresh=1'));
  assert.equal(pending.codex, 'login-required');
  assert.deepEqual(pending.loginPending, { codex: true, claude: false });
  assert.deepEqual(pending.loginError, { codex: false, claude: false });
  assert.equal(checks, 1);
  await expectError(await post('/api/login', { ...body, reauthenticate: true }), 409);
  await expectError(await post('/api/chat', { provider: 'claude', message: 'no overlap' }), 409);
  close.resolve();
  const finished = await jsonObject(await get('/api/status'));
  assert.equal(finished.codex, 'connected');
  assert.deepEqual(finished.loginPending, { codex: false, claude: false });
  assert.deepEqual(finished.loginError, { codex: false, claude: false });
  assert.equal(checks, 2);
  await expectError(await post(path, body), 409);
  const generation = await post('/api/chat', { provider: 'claude', message: 'after close' });
  assert.equal(generation.status, 200);
  await generation.json();
});

test('status does not pair an old auth result with a finished login if the other provider is slow', async (t) => {
  const codexLogin = Promise.withResolvers<void>();
  const checkingClaude = Promise.withResolvers<void>();
  const releaseClaude = Promise.withResolvers<void>();
  let connected = false;
  const { get, post } = await studio(t, {
    ...neverCallCodex,
    async status() { return connected ? 'connected' : 'login-required'; },
    async login() { await codexLogin.promise; connected = true; },
  }, true, {
    ...neverCallClaude,
    async status() { checkingClaude.resolve(); await releaseClaude.promise; return 'unavailable'; },
  });
  const login = await post('/api/login', { provider: 'codex' });
  assert.equal(login.status, 202);
  await login.json();
  const statusRequest = get('/api/status');
  await checkingClaude.promise;
  codexLogin.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseClaude.resolve();
  assert.deepEqual(await jsonObject(await statusRequest), { ...offlineStatus(true), codex: 'connected' });
});

test('reserves login before the async preflight and prevents overlapping generation across providers', async (t) => {
  const checking = Promise.withResolvers<void>();
  const releaseCheck = Promise.withResolvers<void>();
  const generating = Promise.withResolvers<void>();
  const releaseGeneration = Promise.withResolvers<void>();
  const generated = { recipe: defaultRecipe, memory: { target: '', guitar: '' } };
  let loginChecks = 0;
  const { post } = await studio(t, {
    ...neverCallCodex,
    async status() { loginChecks++; checking.resolve(); await releaseCheck.promise; return 'login-required'; },
    async login() {},
  }, true, {
    ...neverCallClaude,
    async generate() { generating.resolve(); await releaseGeneration.promise; return generated; },
  });
  const login = post('/api/login', { provider: 'codex' });
  await checking.promise;
  try {
    await expectError(await post('/api/login/cancel', { provider: 'codex' }), 409);
    await expectError(await post('/api/login', { provider: 'codex' }), 409);
    await expectError(await post('/api/chat', { message: 'no overlap', provider: 'claude' }), 409);
  } finally {
    releaseCheck.resolve();
  }
  const loginResponse = await login;
  assert.equal(loginResponse.status, 202);
  await loginResponse.json();
  const generation = post('/api/chat', { message: 'generate', provider: 'claude' });
  await generating.promise;
  try {
    await expectError(await post('/api/login', { provider: 'codex' }), 409);
    await expectError(await post('/api/chat', { message: 'other provider', provider: 'codex' }), 409);
  } finally {
    releaseGeneration.resolve();
  }
  const generationResponse = await generation;
  assert.equal(generationResponse.status, 200);
  await generationResponse.json();
  assert.equal(loginChecks, 1);
});

test('chat validates provider and dispatches exclusively to the selection, with Codex as the default', async (t) => {
  const calls: unknown[] = [];
  const memory = { target: 'Little Wing', guitar: 'Telecaster' };
  const recipe = { ...defaultRecipe, name: 'LittleWing' };
  const { post } = await studio(t, {
    ...neverCallCodex,
    async generate(...args) { calls.push(['codex', ...args]); return { recipe, memory }; },
  }, true, {
    ...neverCallClaude,
    async generate(...args) {
      calls.push(['claude', ...args]);
      if (args[0] === 'sin sesión') {
        const error = new CodexError('login-required');
        error.message = 'test secret CLI output';
        throw error;
      }
      return { recipe, memory };
    },
  });
  for (const provider of [null, 1, 'Codex', 'constructor', '__proto__', 'toString', [], {}]) {
    await expectError(await post('/api/chat', { message: 'Blues', provider }), 400);
  }
  await expectError(await post('/api/chat', JSON.parse('{"message":"Blues","__proto__":{"provider":"claude"}}')), 400);
  await expectError(await post('/api/chat', { message: 'Blues', provider: 'claude' }, { Origin: 'https://foreign.invalid' }), 403);
  assert.deepEqual(calls, []);
  const context = ['Menos ganancia'];
  const selected = await post('/api/chat', { message: '  Ajusta el ataque ', provider: 'claude', recipe, memory, context });
  assert.equal(selected.status, 200);
  const output = await jsonObject(selected);
  assert.deepEqual(output.recipe, recipe);
  assert.deepEqual(output.memory, memory);
  assert.ok(output.preset);
  const error = await expectError(await post('/api/chat', { message: 'sin sesión', provider: 'claude' }), 503);
  assert.match(error, /Claude Code/);
  assert.doesNotMatch(error, /secret|Codex/i);
  for (const value of [{ message: 'original call' }, { message: 'explicit codex', provider: 'codex' }]) {
    const response = await post('/api/chat', value);
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.deepEqual(calls, [
    ['claude', 'Ajusta el ataque', recipe, { memory, context }], ['claude', 'sin sesión', undefined, undefined],
    ['codex', 'original call', undefined, undefined], ['codex', 'explicit codex', undefined, undefined],
  ]);
});

test('serves only allowlisted static assets with restrictive headers', async (t) => {
  const { get, origin } = await studio(t);
  const index = await get('/');
  assert.equal(await index.text(), '<p>Studio</p>');
  assert.match(index.headers.get('content-type') ?? '', /^text\/html\b/);
  assert.match(index.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(index.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal((await get('/styles.css')).headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal((await get('/app.js?v=1')).headers.get('content-type'), 'text/javascript; charset=utf-8');
  const head = await fetch(`${origin}/index.html`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const path of ['/private.txt', '/base.prst', '/src/server.ts', '/%2e%2e%2fbase.prst']) await expectError(await get(path), 404);
  const wrongMethod = await get('/api/preset');
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  await expectError(wrongMethod, 405);
});

test('accepts multibyte and fully escaped chat input at the field limits', async (t) => {
  const calls: [string, Recipe | undefined, ToneContext | undefined][] = [];
  const { post } = await studio(t, {
    async status() { return 'connected'; },
    async generate(message, recipe, context) {
      calls.push([message, recipe, context]);
      return { recipe: defaultRecipe, memory: { target: '', guitar: '' } };
    },
  });
  for (const char of ['響', '\u0001']) {
    const message = char.repeat(4000);
    const guitar = char.repeat(240);
    const memory = { target: char.repeat(480), guitar };
    const context = Array.from({ length: 4 }, () => char.repeat(480));
    const input = { message, guitar, memory, context, recipe: defaultRecipe };
    assert.ok(Buffer.byteLength(JSON.stringify(input)) > 16 * 1024);
    assert.equal((await post('/api/chat', input)).status, 200);
    assert.deepEqual(calls.at(-1), [message, defaultRecipe, { guitar, memory, context }]);
  }
});

test('rejects non-JSON, malformed JSON, and both declared and streamed oversize bodies', async (t) => {
  const { origin, post } = await studio(t);
  await expectError(await post('/api/chat', { message: 'hello' }, { 'Content-Type': 'text/plain' }), 415);
  await expectError(await post('/api/chat', { message: 'hello' }, { 'Content-Encoding': 'gzip' }), 415);
  await expectError(await fetch(`${origin}/api/chat`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{bad' }), 400);
  await expectError(await fetch(`${origin}/api/chat`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: Buffer.concat([Buffer.from('{"message":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]),
  }), 400);
  const oversized = 'x'.repeat(48 * 1024);
  await expectError(await post('/api/chat', { message: oversized }), 413);
  await new Promise<void>((resolve, reject) => {
    const req = request(`${origin}/api/chat`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 413);
          assert.deepEqual(JSON.parse(text), { error: 'El cuerpo de la solicitud es demasiado grande.' });
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.write('{"message":"');
    req.end(oversized + '"}');
  });
});

test('allows only one generation in flight and suppresses raw process or validation errors', async (t) => {
  const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
  const { promise: release, resolve: markReleased } = Promise.withResolvers<void>();
  let calls = 0;
  const { get, post } = await studio(t, {
    async status() { throw new Error('test secret status output'); },
    async generate() {
      switch (++calls) {
        case 1:
          markEntered();
          await release;
          throw new Error('test secret process output');
        case 2: return { recipe: { ...defaultRecipe, name: '<test-secret>' }, memory: { target: '', guitar: '' } };
        case 3: return { recipe: defaultRecipe, memory: { target: '<test-secret>'.repeat(100), guitar: '' } };
        default: throw new CodexError('timeout');
      }
    },
  });
  assert.equal((await jsonObject(await get('/api/status'))).codex, 'unavailable');
  const first = post('/api/chat', { message: 'first' });
  await entered;
  try {
    await expectError(await post('/api/chat', { message: 'overlapping' }), 409);
    const offline = await post('/api/preset', { recipe: defaultRecipe });
    assert.equal(offline.status, 200);
    await offline.arrayBuffer();
  } finally {
    markReleased();
  }
  assert.doesNotMatch(await expectError(await first, 500), /secret/i);
  assert.doesNotMatch(await expectError(await post('/api/chat', { message: 'bad recipe' }), 502), /secret/i);
  assert.doesNotMatch(await expectError(await post('/api/chat', { message: 'bad memory' }), 502), /secret/i);
  await expectError(await post('/api/chat', { message: 'timed out' }), 504);
  assert.equal(calls, 4);
});

test('reports missing template without invoking generation', async (t) => {
  const { get, post } = await studio(t, neverCallCodex, false);
  assert.deepEqual(await (await get('/api/status')).json(), offlineStatus(false));
  await expectError(await post('/api/preset', { recipe: defaultRecipe }), 503);
  await expectError(await post('/api/chat', { message: 'test' }), 503);
});
