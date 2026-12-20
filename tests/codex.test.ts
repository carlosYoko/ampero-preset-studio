import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultRecipe, generatedPresetSchema } from '../src/preset.ts';

const entryUrl = new URL('../src/codex.ts', import.meta.url);
const entry = fileURLToPath(entryUrl);
const supportsNativeBinary = ['x64', 'arm64'].includes(process.arch) && ['win32', 'linux', 'darwin'].includes(process.platform);

// Intercept the native process launch: neither login nor status touches real credentials.
test('auth entry uses the same native binary and filtered environment for login and status', {
  skip: !supportsNativeBinary,
}, (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'ampero-auth-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const record = join(scratch, 'launch.json');
  const preloader = `
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { PassThrough } from 'node:stream';
    childProcess.spawn = (binary, args, { stdio, env }) => {
      writeFileSync(${JSON.stringify(record)}, JSON.stringify({binary, args, stdio, home: env.CODEX_HOME,
        apiKeyForwarded: Object.hasOwn(env, 'OPENAI_API_KEY') || Object.hasOwn(env, 'CODEX_API_KEY')}));
      const child = new EventEmitter();
      if (stdio !== 'inherit') {
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        queueMicrotask(() => child.stderr.end('Logged in using ChatGPT\\n'));
      }
      setImmediate(() => child.emit('close', 0));
      return child;
    };
    syncBuiltinESMExports();
  `;
  const run = (...args: string[]) => spawnSync(process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(preloader)}`, entry, ...args], {
      encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, CODEX_HOME: scratch, OPENAI_API_KEY: 'test-only', CODEX_API_KEY: 'test-only' },
    });
  const login = run('login');
  assert.equal(login.status, 0, login.stderr);
  const loginLaunch = JSON.parse(readFileSync(record, 'utf8'));
  assert.match(loginLaunch.binary, /[/\\]@openai[/\\]codex-.*[/\\]bin[/\\]codex(?:\.exe)?$/);
  assert.deepEqual(loginLaunch, {
    binary: loginLaunch.binary, args: ['-c', 'cli_auth_credentials_store="auto"', 'login'],
    stdio: 'inherit', home: scratch, apiKeyForwarded: false,
  });
  const status = run('status');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /conectado a ChatGPT/);
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), {
    ...loginLaunch, args: [...loginLaunch.args, 'status'], stdio: ['pipe', 'pipe', 'pipe'],
  });
});

test('adapter launches official auth and bounds failures, timeouts, and aborts without exposing CLI output', {
  skip: !supportsNativeBinary,
}, () => {
  const preloader = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    import { PassThrough } from 'node:stream';
    const setTimer = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms === 300_000 && globalThis.loginMode === 'timeout') return setTimer(callback, 5, ...args);
      return setTimer(callback, ms, ...args);
    };
    childProcess.spawn = (binary, args, { cwd, env, shell, stdio }) => {
      globalThis.loginSpawns++;
      assert.deepEqual(args, ['-c', 'cli_auth_credentials_store="auto"', 'login']);
      assert.equal(shell, false);
      assert.match(binary, /codex(?:\\.exe)?$/);
      assert.deepEqual(stdio, ['pipe', 'pipe', 'pipe']);
      assert.equal(env.CODEX_HOME, 'test-codex-home');
      assert.equal(env.DISPLAY, ':7');
      for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'BROWSER']) {
        assert.equal(Object.hasOwn(env, key), false);
      }
      assert.equal(cwd, env.TMPDIR + ${JSON.stringify(process.platform === 'win32' ? '\\work' : '/work')});
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = (signal) => {
        assert.equal(signal, 'SIGKILL');
        globalThis.loginKills++;
        if (globalThis.loginMode === 'abort') {
          child.emit('exit', null, signal);
          return true; // close is separately controlled by the test.
        }
        setImmediate(() => child.emit('close', null));
        return true;
      };
      queueMicrotask(() => {
        assert.equal(child.stdin.writableEnded, true);
        child.stdout.write('PRIVATE_AUTH_URL');
        child.stderr.write('PRIVATE_AUTH_TOKEN');
        switch (globalThis.loginMode) {
          case 'abort': globalThis.spawnedLogin({ child, scratch: env.TMPDIR }); break;
          case 'timeout': break;
          case 'oversize':
            child.stdout.write('X'.repeat(10_000));
            child.stderr.write('X'.repeat(10_000));
            break;
          case 'unavailable':
            child.emit('error', new Error('PRIVATE_AUTH_TOKEN'));
            child.emit('close', -2);
            break;
          default: child.emit('close', globalThis.loginMode === 'success' ? 0 : 1);
        }
      });
      return child;
    };
    syncBuiltinESMExports();
  `;
  const scenario = `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { createCodexAdapter, CodexError } from ${JSON.stringify(entryUrl.href)};
    globalThis.loginSpawns = 0;
    globalThis.loginKills = 0;
    const codex = createCodexAdapter();
    const isAbort = error => error.name === 'AbortError' && error.message === 'Codex login cancelled.';
    const alreadyAborted = AbortSignal.abort(new Error('PRIVATE_AUTH_TOKEN'));
    await assert.rejects(() => codex.login(alreadyAborted), isAbort);
    assert.equal(globalThis.loginSpawns, 0);
    globalThis.loginMode = 'success';
    const successful = new AbortController();
    await codex.login(successful.signal);
    successful.abort(); // Completion must detach the listener.
    assert.equal(globalThis.loginKills, 0);
    for (const [mode, kind] of [['failure', 'failed'], ['unavailable', 'unavailable'], ['oversize', 'failed'], ['timeout', 'timeout']]) {
      globalThis.loginMode = mode;
      await assert.rejects(() => codex.login(), (error) => error instanceof CodexError && error.kind === kind && error.message === kind);
    }
    assert.equal(globalThis.loginSpawns, 5);
    assert.equal(globalThis.loginKills, 2);
    globalThis.loginMode = 'abort';
    const spawned = Promise.withResolvers();
    globalThis.spawnedLogin = spawned.resolve;
    const controller = new AbortController();
    let completed = false;
    const aborted = assert.rejects(() => codex.login(controller.signal), isAbort).then(() => { completed = true; });
    const { child, scratch } = await spawned.promise;
    controller.abort(new Error('PRIVATE_AUTH_TOKEN'));
    assert.equal(globalThis.loginKills, 3);
    assert.equal(child.stdout.destroyed && child.stderr.destroyed && child.stdin.destroyed, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false);
    assert.ok(existsSync(scratch));
    await assert.rejects(() => codex.login(), { kind: 'busy' });
    await assert.rejects(() => codex.generate('still closing'), { kind: 'busy' });
    child.emit('close', null);
    await aborted;
    assert.equal(existsSync(scratch), false);
    globalThis.loginMode = 'success';
    await codex.login();
    assert.equal(globalThis.loginSpawns, 7);
  `;
  const result = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preloader)}`, '--input-type=module', '--eval', scenario,
  ], { encoding: 'utf8', timeout: 10_000, env: {
    ...process.env, CODEX_HOME: 'test-codex-home', DISPLAY: ':7', OPENAI_API_KEY: 'test-only', CODEX_API_KEY: 'test-only',
    OPENAI_BASE_URL: 'test-only', ANTHROPIC_AUTH_TOKEN: 'test-only', BROWSER: 'test-only',
  } });
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_AUTH_(URL|TOKEN)/);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('native exec receives tone instructions and distinguishes new requests from refinements', {
  skip: !supportsNativeBinary,
}, () => {
  const baselineRecipe = { ...defaultRecipe, delay: { ...defaultRecipe.delay, enabled: false }, reverb: false, reverbMix: 0 };
  const prior = { ...baselineRecipe, name: 'Old Fuzz', fx2: { ...defaultRecipe.fx2, model: 'Big Pie' } };
  const message = 'Un tono tipo "Old Scratch Blues"';
  const nextSong = 'Ahora un limpio tipo Little Wing';
  const revision = 'Un poco menos de ganancia';
  const guitar = 'Telecaster, single-coil de poca salida';
  const memory = { target: 'Old Scratch Blues', guitar };
  const generated = { recipe: prior, memory };
  const next = { recipe: baselineRecipe, memory: { target: 'Little Wing', guitar: '' } };
  const context = [message, 'Mantén el sonido seco.\nSin delay.'];
  const preloader = `
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { PassThrough } from 'node:stream';
    childProcess.spawn = (_, args) => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      if (args.includes('login') && args.at(-1) === 'status') {
        child.stderr.end('Logged in using ChatGPT\\n');
        setImmediate(() => child.emit('close', 0));
      } else {
        let prompt = '';
        child.stdin.setEncoding('utf8');
        child.stdin.on('data', (text) => { prompt += text; });
        child.stdin.on('end', () => {
          const schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
          const { message } = JSON.parse(prompt.split('\\n').at(-1));
          const output = message === ${JSON.stringify(message)} ? ${JSON.stringify(generated)} : ${JSON.stringify(next)};
          writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(output));
          console.log(JSON.stringify({ args, schema, prompt }));
          child.emit('close', 0);
        });
      }
      return child;
    };
    syncBuiltinESMExports();
  `;
  const scenario = `
    import assert from 'node:assert/strict';
    import { createCodexAdapter } from ${JSON.stringify(entryUrl.href)};
    const codex = createCodexAdapter();
    const previous = await codex.generate(${JSON.stringify(message)}, undefined, { guitar: ${JSON.stringify(guitar)} });
    assert.deepEqual(previous, ${JSON.stringify(generated)});
    const changed = await codex.generate(${JSON.stringify(nextSong)}, previous.recipe, { guitar: '', memory: previous.memory, context: ${JSON.stringify(context)} });
    assert.deepEqual(changed, ${JSON.stringify(next)});
    const refined = await codex.generate(${JSON.stringify(revision)}, changed.recipe, { memory: changed.memory, context: ${JSON.stringify([...context, nextSong])} });
    assert.deepEqual(refined, changed);
  `;
  const result = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preloader)}`, '--input-type=module', '--eval', scenario,
  ], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  const launches = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as {
    args: string[]; schema: unknown; prompt: string;
  });
  assert.equal(launches.length, 3);
  const inputs = launches.map(({ args, schema, prompt }) => {
    assert.equal(args[0], 'exec');
    assert.equal(args.at(-1), '-');
    assert.ok(args.includes('--ephemeral'));
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    const overrides = args.flatMap((arg, index) => arg === '-c' ? [args[index + 1]] : []);
    for (const disabled of ['features.view_image=false', 'features.image_generation=false', 'web_search="disabled"',
      'features.shell_tool=false', 'mcp_servers={}', 'features.goals=false',
      'tools.experimental_request_user_input.enabled=false', 'tools.update_plan.enabled=false']) {
      assert.ok(overrides.includes(disabled), `Expected Codex override: ${disabled}`);
    }
    assert.deepEqual(schema, generatedPresetSchema);
    const lines = prompt.split('\n');
    const data = lines.pop()!;
    const instructions = lines.join('\n');
    assert.match(instructions, /Jack White's Old Scratch Blues.*Big Pie.*Face Fuzz/);
    assert.match(instructions, /Dry blues stays dry/);
    assert.match(instructions, /Don't assume pickup position/);
    assert.match(instructions, /Do not carry effects over from the previous song/);
    assert.match(instructions, /Preserve unrelated settings/);
    assert.match(instructions, /older user turns must not restore or replace its target or gear/);
    assert.match(instructions, /explicit corrections in message > explicit guitar field edit > memory\.guitar > older user turns/);
    assert.match(instructions, /explicitly empty, clear stale gear entirely/);
    assert.match(instructions, /don't guess where or how they play/);
    return JSON.parse(data);
  });
  assert.deepEqual(inputs, [
    { message, guitar, baselineRecipe },
    { message: nextSong, guitar: '', memory, priorUserPrompts: context, baselineRecipe, previousRecipe: prior },
    { message: revision, memory: next.memory, priorUserPrompts: [...context, nextSong], baselineRecipe, previousRecipe: next.recipe },
  ]);
});

test('auth entry refuses additional auth flags instead of forwarding them', () => {
  const result = spawnSync(process.execPath, [entry, 'login', '--with-api-key'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Uso: node src\/codex\.ts <login\|status>/);
});
