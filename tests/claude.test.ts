import assert from 'node:assert/strict';
import childProcess, { spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { EventEmitter, getEventListeners } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClaudeAdapter } from '../src/claude.ts';
import { CodexError } from '../src/codex.ts';
import { defaultRecipe, generatedPresetSchema } from '../src/preset.ts';
import { recipePrompt } from '../src/tone-prompt.ts';

const entry = fileURLToPath(new URL('../src/claude.ts', import.meta.url));
const email = 'never-expose@example.invalid';
const codeText = 'never-expose-auth-code';
const subscribed = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max', email };
const loggedOut = { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' };
const validPreset = { recipe: defaultRecipe, memory: { target: 'Sweet Lead', guitar: 'Telecaster' } };
const success = { type: 'result', subtype: 'success', is_error: false, structured_output: validPreset };

type Launch = { binary: string; args: string[]; options: SpawnOptions; child: FakeChildProcess };
class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signal?: string;
  closeOnKill = true;

  exit(code: number | null, value?: unknown) {
    if (value !== undefined) this.stdout.write(Buffer.isBuffer(value) ? value : JSON.stringify(value));
    this.emit('close', code);
  }

  kill(signal: string) {
    this.signal = signal;
    if (this.closeOnKill) queueMicrotask(() => this.exit(null));
    return true;
  }
}

function missingManagedMcp(): never {
  throw Object.assign(new Error(codeText), { code: 'ENOENT' });
}

// Fake program presence, the machine-policy probe, and native spawn. Scratch
// creation, prompt streaming, parsing, and timeout/cleanup are production code.
function mockCLI(t: TestContext, action: (launch: Launch) => void, managedMcp: (path: string) => void = missingManagedMcp) {
  const launches: Launch[] = [];
  const stat = t.mock.method(fs, 'stat', async () => ({ isFile: () => true, size: 2 ** 20 }));
  const lstat = t.mock.method(fs, 'lstat', async (path: string) => managedMcp(path));
  const spawn = t.mock.method(childProcess, 'spawn', (binary: string, args: string[], options: SpawnOptions) => {
    const child = new FakeChildProcess();
    const launch = { binary, args, options, child };
    launches.push(launch);
    queueMicrotask(() => action(launch));
    return child as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  t.after(() => {
    stat.mock.restore();
    lstat.mock.restore();
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return launches;
}

function isStatus({ args }: Launch): boolean {
  return args.slice(-3).join(' ') === 'auth status --json';
}
function kind(expected: CodexError['kind']) {
  return (error: unknown) => error instanceof CodexError && error.kind === expected && error.message === expected && !error.cause;
}

test('Claude auth status only accepts first-party subscription sign-in and fails closed', async (t) => {
  const cases = [
    [0, subscribed, 'connected'],
    [1, loggedOut, 'login-required'],
    [0, { ...subscribed, authMethod: 'api_key' }, 'login-required'],
    [0, { ...subscribed, authMethod: 'api_key_helper' }, 'login-required'],
    [0, { ...subscribed, authMethod: 'oauth_token' }, 'login-required'],
    [0, { ...subscribed, apiProvider: 'vertex' }, 'login-required'],
    [0, { ...subscribed, subscriptionType: null }, 'login-required'],
    [0, { ...subscribed, subscriptionType: 'api' }, 'login-required'],
    [0, { ...subscribed, apiProvider: undefined }, 'login-required'],
    [1, subscribed, 'unavailable'],
    [0, Buffer.from(`malformed ${email}`), 'unavailable'],
    [0, Buffer.from([0xff]), 'unavailable'],
    [0, [], 'unavailable'],
  ] as const;
  let index = 0;
  const launches = mockCLI(t, ({ child }) => {
    const [exitCode, status] = cases[index++];
    child.stderr.write(codeText);
    child.exit(exitCode, status);
  });
  const claude = createClaudeAdapter();
  for (const [, , expected] of cases) assert.equal(await claude.status(), expected);
  assert.equal(launches.length, cases.length);
  assert.ok(launches.every(isStatus));
});

test('Claude treats a missing executable or uninstalled npm stub as unavailable', async (t) => {
  const launches = mockCLI(t, ({ child }) => {
    child.emit('error', new Error(codeText));
    child.emit('close', null);
  });
  const claude = createClaudeAdapter();
  assert.equal(await claude.status(), 'unavailable');
  await assert.rejects(claude.generate('test'), kind('unavailable'));
  assert.equal(launches.length, 2);

  const stub = t.mock.method(fs, 'stat', async () => ({ isFile: () => true, size: 512 }));
  syncBuiltinESMExports();
  try {
    assert.equal(await claude.status(), 'unavailable');
    assert.equal(launches.length, 2);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Claude generation uses the native CLI without local customizations, and the shared prompt and strict parser', async (t) => {
  const overrides = {
    HOME: 'test-home', USERPROFILE: 'test-profile', XDG_CONFIG_HOME: 'test-xdg',
    DISPLAY: ':test', ANTHROPIC_API_KEY: codeText, ANTHROPIC_AUTH_TOKEN: codeText,
    ANTHROPIC_BASE_URL: 'https://test-provider.invalid', ANTHROPIC_PROFILE: 'console',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_OAUTH_TOKEN: codeText, CLAUDE_CONFIG_DIR: 'test-config',
    CLAUDE_CODE_ENABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'true', HTTPS_PROXY: 'https://test-proxy.invalid',
    NODE_OPTIONS: '--require test-preload', BROWSER: 'test-command',
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let prompt = '';
  let workWasCreated = false;
  const launches = mockCLI(t, (launch) => {
    const { child, options } = launch;
    workWasCreated = existsSync(options.cwd as string);
    if (isStatus(launch)) child.exit(0, subscribed);
    else {
      child.stdin.setEncoding('utf8');
      child.stdin.on('data', (text: string) => { prompt += text; });
      child.stdin.once('end', () => {
        child.stderr.write(codeText);
        child.exit(0, { ...success, result: `unused ${email}`, session_id: codeText, structured_output: {
          ...validPreset, memory: { ...validPreset.memory, guitar: ' Telecaster ' },
        } });
      });
    }
  });
  const claude = createClaudeAdapter();
  const message = '--resume untrusted text with "quotes"';
  const context = { guitar: '', memory: { target: 'Old Scratch Blues', guitar: 'Les Paul' }, context: ['Antes, un fuzz seco.'] };
  assert.deepEqual(await claude.generate(message, defaultRecipe, context), validPreset);
  assert.equal(prompt, recipePrompt(message, defaultRecipe, context));
  assert.equal(launches.length, 2);
  assert.ok(isStatus(launches[0]));
  assert.ok(workWasCreated);
  for (const { binary, args, options: { env, cwd, shell, stdio } } of launches) {
    assert.match(binary, /[/\\]node_modules[/\\]@anthropic-ai[/\\]claude-code[/\\]bin[/\\]claude\.exe$/);
    assert.equal(shell, false);
    assert.deepEqual(stdio, ['pipe', 'pipe', 'pipe']);
    assert.notEqual(cwd, process.cwd());
    assert.equal(existsSync(cwd as string), false);
    assert.equal(env?.TMP, cwd);
    assert.equal(env?.HOME, 'test-home');
    assert.equal(env?.USERPROFILE, 'test-profile');
    assert.equal(env?.XDG_CONFIG_HOME, 'test-xdg');
    assert.equal(env?.DISPLAY, ':test');
    assert.equal(env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    assert.equal(env?.CLAUDE_CODE_DISABLE_ARTIFACT, '1');
    assert.equal(env?.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
    assert.equal(env?.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS, '1');
    assert.equal(env?.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL, '1');
    assert.equal(env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    assert.equal(env?.CLAUDE_CODE_SKIP_PROMPT_HISTORY, '1');
    assert.equal(env?.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    for (const key of Object.keys(overrides).slice(4)) {
      if (key !== 'CLAUDE_CODE_DISABLE_AUTO_MEMORY' && key !== 'ENABLE_CLAUDEAI_MCP_SERVERS') assert.equal(env?.[key], undefined);
    }
    assert.ok(args.includes('--safe-mode'));
    assert.ok(args.includes('--restricted'));
    assert.equal(args[args.indexOf('--setting-sources') + 1], '');
    assert.ok(!args.includes('--bare'));
  }
  const { args } = launches[1];
  for (const flag of ['--print', '--disable-slash-commands', '--strict-mcp-config', '--no-session-persistence', '--no-chrome']) {
    assert.ok(args.includes(flag));
  }
  const option = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(option('--tools'), '');
  assert.equal(option('--disallowedTools'), 'mcp__*');
  assert.equal(option('--permission-prompts'), 'none');
  assert.deepEqual(JSON.parse(option('--mcp-config')), { mcpServers: {} });
  assert.equal(option('--output-format'), 'json');
  assert.ok(!args.includes(message));
  const schema = JSON.parse(option('--json-schema'));
  assert.deepEqual(schema.required, generatedPresetSchema.required);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.recipe.required, generatedPresetSchema.properties.recipe.required);
  assert.equal(schema.properties.recipe.properties.amp.additionalProperties, false);
  assert.deepEqual(schema.properties.recipe.properties.amp.properties.gain, { type: 'integer', description: 'Minimum: 0. Maximum: 100.' });
  assert.equal(schema.properties.recipe.properties.name.pattern, generatedPresetSchema.properties.recipe.properties.name.pattern);
});

test('Claude generation refuses documented system MCP file entries or an inconclusive probe without launching the CLI', async (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', originalPlatform));
  const paths: string[] = [];
  let probeError: Error | undefined;
  const launches = mockCLI(t, ({ child }) => child.exit(0, subscribed), (path) => {
    paths.push(path);
    if (probeError) throw probeError;
    // Any directory entry is enough: neither metadata nor contents are needed.
  });
  const claude = createClaudeAdapter();
  for (const [platform, expected] of [
    ['win32', 'C:\\Program Files\\ClaudeCode\\managed-mcp.json'],
    ['darwin', '/Library/Application Support/ClaudeCode/managed-mcp.json'],
    ['linux', '/etc/claude-code/managed-mcp.json'],
  ]) {
    Object.defineProperty(process, 'platform', { value: platform });
    await assert.rejects(claude.generate('test'), kind('unavailable'));
    assert.equal(paths.at(-1), expected);
  }
  probeError = Object.assign(new Error(codeText), { code: 'EACCES' });
  await assert.rejects(claude.generate('test'), kind('unavailable'));
  assert.equal(paths.length, 4);
  assert.equal(launches.length, 0);

  // The generation guard isn't an auth or profile policy override.
  assert.equal(await claude.status(), 'connected');
  assert.equal(await claude.login(), undefined);
  assert.equal(launches.length, 3);
  assert.equal(paths.length, 4);
});

test('Claude does not generate without an allowed account or accept invalid, text-only or error results', async (t) => {
  let auth: object = loggedOut;
  let authExit = 1;
  let output: unknown = success;
  let outputExit = 0;
  const launches = mockCLI(t, (launch) => {
    if (isStatus(launch)) launch.child.exit(authExit, auth);
    else launch.child.exit(outputExit, output);
  });
  const claude = createClaudeAdapter();
  await assert.rejects(claude.generate('test'), kind('login-required'));
  auth = { ...subscribed, authMethod: 'api_key' };
  authExit = 0;
  await assert.rejects(claude.generate('test'), kind('login-required'));
  assert.equal(launches.length, 2);
  assert.ok(launches.every(isStatus));

  auth = subscribed;
  for (const invalid of [
    { ...success, structured_output: undefined, result: JSON.stringify(validPreset) },
    { ...success, structured_output: JSON.stringify(validPreset) },
    { ...success, structured_output: { ...validPreset, recipe: { ...defaultRecipe, name: 'Too many letters' } } },
    { ...success, structured_output: { ...validPreset, recipe: { ...defaultRecipe, reverbMix: 101 } } },
    { ...success, structured_output: { ...validPreset, [codeText]: true } },
    Buffer.from(`not JSON ${codeText}`),
  ]) {
    output = invalid;
    await assert.rejects(claude.generate('test'), kind('invalid-recipe'));
  }
  output = { ...success, is_error: true, result: codeText };
  await assert.rejects(claude.generate('test'), kind('failed'));
  output = success;
  outputExit = 1;
  await assert.rejects(claude.generate('test'), kind('failed'));
});

test('Claude browser login waits for the official process and validates the resulting auth without forwarding output', async (t) => {
  let auth: object = subscribed;
  let code = 0;
  let finishLogin: () => void = () => assert.fail();
  let started: () => void = () => assert.fail();
  let start = new Promise<void>((resolve) => { started = resolve; });
  const launches = mockCLI(t, (launch) => {
    if (isStatus(launch)) launch.child.exit(0, auth);
    else {
      launch.child.stdout.write(email);
      launch.child.stderr.write(codeText);
      finishLogin = () => launch.child.exit(code);
      started();
    }
  });
  const claude = createClaudeAdapter();
  assert.ok(claude.login);
  const signal = new AbortController().signal;
  const login = claude.login(signal);
  await start;
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].args.slice(-3), ['auth', 'login', '--claudeai']);
  assert.deepEqual(launches[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(launches[0].child.stdin.writableEnded, false);
  await assert.rejects(claude.login(), kind('busy'));
  await assert.rejects(claude.generate('while signing in'), kind('busy'));
  finishLogin();
  assert.equal(await login, undefined);
  assert.deepEqual(getEventListeners(signal, 'abort'), []);
  assert.equal(launches.length, 2);
  assert.ok(isStatus(launches[1]));
  assert.equal(launches[1].options.cwd, launches[0].options.cwd);

  auth = { ...subscribed, authMethod: 'api_key' };
  start = new Promise<void>((resolve) => { started = resolve; });
  const rejected = assert.rejects(claude.login(), kind('login-required'));
  await start;
  finishLogin();
  await rejected;

  code = 1;
  start = new Promise<void>((resolve) => { started = resolve; });
  const failed = assert.rejects(claude.login(), kind('failed'));
  await start;
  finishLogin();
  await failed;
  assert.equal(launches.length, 5);
});

test('Claude aborts queued OAuth without starting it or killing an unrelated status check', { timeout: 5000 }, async (t) => {
  const { promise: started, resolve: onStart } = Promise.withResolvers<Launch>();
  const launches = mockCLI(t, onStart);
  const claude = createClaudeAdapter();
  const aborted = AbortSignal.abort(new Error(codeText));
  await assert.rejects(claude.login(aborted), kind('failed'));
  assert.equal(launches.length, 0);

  const checking = claude.status();
  const { child } = await started;
  const controller = new AbortController();
  const cancelled = assert.rejects(claude.login(controller.signal), kind('failed'));
  controller.abort(codeText);
  await cancelled;
  assert.equal(child.signal, undefined);
  assert.equal(launches.length, 1);
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
  child.exit(0, subscribed);
  assert.equal(await checking, 'connected');
});

test('Claude cancels the OAuth child and holds the login slot until close and scratch cleanup', { timeout: 5000 }, async (t) => {
  const { promise: started, resolve: onStart } = Promise.withResolvers<Launch>();
  const launches = mockCLI(t, (launch) => {
    if (isStatus(launch)) launch.child.exit(0, subscribed);
    else {
      launch.child.closeOnKill = false;
      launch.child.stdout.write(email);
      launch.child.stderr.write(codeText);
      onStart(launch);
    }
  });
  const claude = createClaudeAdapter();
  const controller = new AbortController();
  const cancelled = assert.rejects(claude.login(controller.signal), kind('failed'));
  const { child, options } = await started;
  const scratch = options.cwd as string;
  controller.abort(new Error(codeText));
  assert.equal(child.signal, 'SIGKILL');
  assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed);
  assert.ok(existsSync(scratch));
  await assert.rejects(claude.login(), kind('busy'));
  await assert.rejects(claude.generate('test'), kind('busy'));
  child.exit(null);
  await cancelled;
  assert.equal(existsSync(scratch), false);
  assert.equal(launches.length, 1); // No status verification of the aborted login.
  assert.equal(await claude.status(), 'connected');
});

test('Claude can cancel the subscription status verification after OAuth exits', { timeout: 5000 }, async (t) => {
  const { promise: started, resolve: onStart } = Promise.withResolvers<Launch>();
  const launches = mockCLI(t, (launch) => {
    if (isStatus(launch)) onStart(launch);
    else launch.child.exit(0);
  });
  const claude = createClaudeAdapter();
  const controller = new AbortController();
  const cancelled = assert.rejects(claude.login(controller.signal), kind('failed'));
  await started;
  controller.abort(codeText);
  await cancelled;
  assert.deepEqual(launches.map(({ child }) => child.signal), [undefined, 'SIGKILL']);
  assert.ok(launches.every(({ options }) => !existsSync(options.cwd as string)));
});

test('Claude kills a timed-out browser login and an over-limit generation process', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started: () => void = () => assert.fail();
  const start = new Promise<void>((resolve) => { started = resolve; });
  const launches = mockCLI(t, (launch) => {
    if (isStatus(launch)) launch.child.exit(0, subscribed);
    else if (launch.args.includes('--print')) launch.child.stderr.write(Buffer.alloc(512 * 1024 + 1));
    else started();
  });
  const claude = createClaudeAdapter();
  assert.ok(claude.login);
  const rejection = assert.rejects(claude.login(), kind('timeout'));
  await start;
  t.mock.timers.tick(180_000);
  await rejection;
  await assert.rejects(claude.generate('test'), kind('failed'));
  assert.deepEqual(launches.map(({ child }) => child.signal), ['SIGKILL', undefined, 'SIGKILL']);
  assert.ok(launches.every(({ options }) => !existsSync(options.cwd as string)));
});

test('Claude terminal fallback inherits auth login only and rejects extra auth flags', () => {
  const preloader = `
    import childProcess from 'node:child_process';
    import fs from 'node:fs/promises';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    import { PassThrough } from 'node:stream';
    import assert from 'node:assert/strict';
    fs.stat = async () => ({ isFile: () => true, size: 2 ** 20 });
    childProcess.spawn = (_, args, { stdio, shell, env }) => {
      const child = new EventEmitter();
      assert.equal(shell, false);
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      if (args.at(-1) === '--claudeai') {
        assert.deepEqual(args.slice(-3), ['auth', 'login', '--claudeai']);
        assert.equal(stdio, 'inherit');
      } else {
        assert.deepEqual(args.slice(-3), ['auth', 'status', '--json']);
        assert.deepEqual(stdio, ['pipe', 'pipe', 'pipe']);
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        queueMicrotask(() => {
          child.stdout.end(JSON.stringify(${JSON.stringify(subscribed)}));
          child.stderr.end(${JSON.stringify(codeText)});
        });
      }
      setImmediate(() => child.emit('close', 0));
      return child;
    };
    syncBuiltinESMExports();
  `;
  const run = (...args: string[]) => spawnSync(process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(preloader)}`, entry, ...args], {
      encoding: 'utf8', timeout: 10_000, env: { ...process.env, ANTHROPIC_API_KEY: 'test-only' },
    });
  for (const command of ['login', 'status']) {
    const result = run(command);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /conectado a una suscripción de Claude/);
    assert.equal(result.stderr, '');
    assert.ok(!result.stdout.includes(email) && !result.stdout.includes(codeText));
  }
  const invalid = run('login', '--console');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Uso: node src\/claude\.ts <login\|status>/);
});
