import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';
import { defaultRecipe, parseRecipe } from '../src/preset.ts';

// Run the standalone browser script against a minimal DOM and stubbed HTTP responses.
const app = new Script(ts.transpileModule(readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { filename: 'app.js' });

class Element {
  textContent = '';
  dataset: Record<string, string> = {};
  disabled = false;
  hidden = false;
  readOnly = false;
  value = '';
  children: Element[] = [];
  handlers = new Map<string, (event: { preventDefault(): void }) => void>();
  addEventListener(type: string, handler: (event: { preventDefault(): void }) => void) { this.handlers.set(type, handler); }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  emit(type: string) { this.handlers.get(type)?.({ preventDefault() {} }); }
  click() { if (!this.disabled) this.emit('click'); }
}

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const selectors = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => `#${id}`));
const baseRecipe = {
  ...defaultRecipe,
  fx2: { model: 'Off', drive: 0, tone: 50, level: 50 },
  fx3: { model: 'Off', depth: 0, rate: 50, tone: 50 },
  reverb: false,
  reverbMix: 18,
};
const activeRecipe = {
  ...baseRecipe, name: 'Fuzz Riff',
  fx2: { model: 'Big Pie', drive: 71, tone: 43, level: 55 },
  fx3: { model: 'Aozora Chorus', depth: 31, rate: 24, tone: 51 },
  reverb: true,
};

function statusResponse(patch: Record<string, unknown> = {}) {
  return Response.json({
    codex: 'login-required', claude: 'login-required', template: true, defaultRecipe: baseRecipe,
    loginPending: { codex: false, claude: false }, loginError: { codex: false, claude: false }, ...patch,
  });
}

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { due: number; callback: () => void }>();
  return {
    window: {
      setTimeout(callback: () => void, delay: number) {
        const id = ++nextId;
        timers.set(id, { due: now + delay, callback });
        return id;
      },
      clearTimeout(id: number) { timers.delete(id); },
    },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const next = [...timers.entries()].sort(([, a], [, b]) => a.due - b.due)[0];
        if (!next || next[1].due > target) break;
        const [id, { due, callback }] = next;
        now = due;
        timers.delete(id);
        callback();
      }
      now = target;
    },
  };
}

function startApp({ recipe = baseRecipe, base64 = prst(510, 'TSRP'), connected = false, chat = () => chatReply(),
  status = () => statusResponse({ codex: connected ? 'connected' : 'login-required', defaultRecipe: recipe }),
  login = () => assert.fail('Unexpected login request'),
  cancel = () => assert.fail('Unexpected cancel request'),
  preset = () => Response.json({ preset: { filename: 'Sweet_Lead.prst', base64 } }),
}: {
  recipe?: unknown;
  base64?: string;
  connected?: boolean;
  chat?: () => Response | Promise<Response>;
  status?: () => Response | Promise<Response>;
  login?: () => Response | Promise<Response>;
  cancel?: () => Response | Promise<Response>;
  preset?: () => Response | Promise<Response>;
} = {}) {
  const clock = fakeClock();
  const elements = new Map<string, Element>();
  const paths: string[] = [];
  const requests: { method: string; body: unknown }[] = [];
  const element = (selector: string) => {
    assert.ok(selectors.has(selector), `${selector} is missing in public/index.html`);
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector)!;
  };
  element('#conversation').append(element('#conversation-intro'));
  const examples = [...html.matchAll(/\bdata-prompt="([^"]+)"/g)].map(([, prompt]) => {
    const example = new Element();
    example.dataset.prompt = prompt;
    return example;
  });
  app.runInNewContext({
    exports: {}, AbortController, atob, btoa, Blob,
    window: clock.window,
    document: { querySelector: element, querySelectorAll: () => examples, createElement: () => new Element() },
    async fetch(path: string, init: { method: string; body?: string }) {
      paths.push(path);
      if (path.startsWith('/api/status')) {
        assert.equal(init.method, 'GET');
        assert.equal(init.body, undefined);
        return status();
      }
      requests.push({ method: init.method, body: init.body === undefined ? undefined : JSON.parse(init.body) });
      if (path === '/api/login') return login();
      if (path === '/api/login/cancel') return cancel();
      if (path === '/api/chat') return chat();
      assert.equal(path, '/api/preset');
      return preset();
    },
  });
  const submit = (value: string) => {
    element('#prompt').value = value;
    element('#prompt').emit('input');
    assert.equal(element('#send').disabled, false);
    element('#chat-form').emit('submit');
  };
  const select = (provider: string) => {
    element('#provider').value = provider;
    element('#provider').emit('change');
  };
  return { element, examples, paths, requests, submit, select, advance: clock.advance };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const invalid = 'El servidor devolvió una respuesta no válida.';
const loginPollDelays = [2_000, 4_000, 8_000, ...Array<number>(11).fill(10_000)];

test('browser and parser agree on names, and manual refresh explicitly bypasses the status cache', async () => {
  for (const [name, valid] of [
    ['A', true], [' Lead-2_A ', true], [' _ ', true], ['', false], [' '.repeat(10), false],
    ['0123456789A', false], ['Café', false], ['Sweet\n', false], ['Bad/Name', false],
  ] as const) {
    const { element, paths } = startApp({ recipe: { ...baseRecipe, name } });
    await settle();
    const recipe = { ...defaultRecipe, name };
    if (valid) {
      assert.equal(parseRecipe(recipe).name, name);
      assert.equal(element('#recipe-name').textContent, name);
      assert.equal(element('#demo').disabled, false);
    } else {
      assert.throws(() => parseRecipe(recipe), /name/);
      assert.equal(element('#demo').disabled, true, JSON.stringify(name));
      assert.ok(element('#status-note').textContent.includes(invalid));
    }
    assert.deepEqual(paths, ['/api/status']);
    element('#refresh').click();
    await settle();
    assert.deepEqual(paths, ['/api/status', '/api/status?refresh=1']);
  }
});

function prst(size: number, header: string) {
  const bytes = Buffer.alloc(size);
  bytes.write(header);
  return bytes.toString('base64');
}

function chatReply(recipe: unknown = activeRecipe, memory: unknown = { target: 'Fuzz', guitar: '' }) {
  return Response.json({ recipe, memory, message: 'Listo.', preset: { filename: 'Fuzz_Riff.prst', base64: prst(510, 'TSRP') } });
}

test('browser offers a download only for canonical base64 decoding to exactly 510 TSRP bytes', async () => {
  const valid = prst(510, 'TSRP');
  for (const payload of [prst(509, 'TSRP'), prst(511, 'TSRP'), prst(510, 'PRST'), valid.replace(/.$/, ' '), valid]) {
    const { element, paths } = startApp({ base64: payload });
    await settle();
    assert.equal(element('#download').disabled, true);
    element('#demo').click();
    await settle();
    assert.deepEqual(paths, ['/api/status', '/api/preset']);
    assert.equal(element('#download').disabled, payload !== valid);
    if (payload === valid) assert.equal(element('#export-note').textContent, 'Sweet_Lead.prst');
    else assert.ok(element('#activity').textContent.includes(invalid));
  }
});

test('browser parses the required effects and renders the active settings and bypass states', async () => {
  const { element, submit } = startApp({ connected: true });
  await settle();
  assert.equal(element('#fx2').textContent, 'Desactivado');
  assert.equal(element('#fx3').textContent, 'Desactivado');
  assert.equal(element('#reverb').textContent, 'Desactivada');
  submit('Quiero fuzz y un poco de modulación');
  await settle();
  assert.equal(element('#fx2').textContent, 'Big Pie · Sustain 71 · Tono 43 · Nivel 55');
  assert.equal(element('#fx3').textContent, 'Aozora Chorus · Profundidad 31 · Velocidad 24 · Tono 51');
  assert.equal(element('#reverb').textContent, 'Activada · Mezcla 18 %');
  assert.equal(element('#download').disabled, false);

  const other = startApp({ recipe: { ...activeRecipe,
    fx2: { ...activeRecipe.fx2, model: 'Face Fuzz' }, fx3: { ...activeRecipe.fx3, model: 'Pulser' },
  } });
  await settle();
  assert.equal(other.element('#fx2').textContent, 'Face Fuzz · Fuzz 71 · Nivel 55');
  assert.equal(other.element('#fx3').textContent, 'Pulser · Profundidad 31 · Velocidad 24');

  for (const patch of [
    { fx2: undefined }, { fx3: undefined }, { reverbMix: undefined },
    { fx2: { ...baseRecipe.fx2, model: 'Unknown Drive' } }, { fx3: { ...baseRecipe.fx3, model: 'Unknown Chorus' } },
    { fx2: { ...baseRecipe.fx2, drive: '20' } }, { fx3: { ...baseRecipe.fx3, rate: null } }, { reverbMix: '18' },
    { fx2: { ...baseRecipe.fx2, level: -1 } }, { fx3: { ...baseRecipe.fx3, depth: 0.5 } }, { reverbMix: 101 },
  ]) {
    const { element } = startApp({ recipe: { ...baseRecipe, ...patch }, connected: true });
    await settle();
    assert.ok(element('#status-note').textContent.includes(invalid));
    assert.equal(element('#fx2').textContent, '—');
    assert.equal(element('#fx3').textContent, '—');
    assert.equal(element('#reverb').textContent, '—');
    assert.equal(element('#demo').disabled, true);
  }
});

test('changed song and corrected guitar survive five refinements and rolling context', async () => {
  assert.match(html, /<input id="guitar"[^>]*\bmaxlength="240"/);
  let response = Response.json({ error: 'Solicitud fallida.' }, { status: 500 });
  const { element, requests, submit } = startApp({ connected: true, chat: () => response });
  const guitarField = element('#guitar');
  await settle();
  submit('Primera solicitud fallida');
  await settle();
  assert.deepEqual(requests[0], { method: 'POST', body: { message: 'Primera solicitud fallida', provider: 'codex' } });

  const initialMemory = { target: 'Old Scratch Blues', guitar: 'Telecaster, single-coil puente' };
  guitarField.value = `  ${initialMemory.guitar}  `;
  guitarField.emit('input');
  const clipped = '🎸'.repeat(239) + 'X'; // 479 code units, with the next emoji crossing the limit.
  const initial = `${clipped}🎸 y un tono tipo Old Scratch Blues`;
  response = chatReply(activeRecipe, initialMemory);
  submit(initial);
  await settle();
  assert.deepEqual(requests[1].body, { message: initial, provider: 'codex', guitar: initialMemory.guitar });
  assert.equal(guitarField.value, initialMemory.guitar);
  assert.equal(element('#prompt').value, '');

  const nextSong = 'Ahora un limpio tipo Little Wing';
  const nextRecipe = { ...baseRecipe, name: 'LittleWing' };
  const nextMemory = { ...initialMemory, target: 'Little Wing' };
  response = chatReply({ ...nextRecipe, fx3: undefined }, nextMemory);
  submit('Este ajuste no produjo una receta válida');
  await settle();
  assert.match(element('#activity').textContent, /respuesta no válida/);
  assert.equal(element('#recipe-name').textContent, activeRecipe.name);

  response = chatReply(nextRecipe, nextMemory);
  submit(nextSong);
  await settle();
  assert.deepEqual(requests.at(-1)?.body, { message: nextSong, provider: 'codex', recipe: activeRecipe, memory: initialMemory, context: [clipped] });

  const correction = 'Corrijo: uso una SG con humbucker en mástil';
  const correctedMemory = { ...nextMemory, guitar: 'SG con humbucker en mástil' };
  const guitarLimit = '🎸'.repeat(120);
  guitarField.value = `${guitarLimit} demasiado largo`;
  guitarField.emit('input');
  response = chatReply(nextRecipe, correctedMemory);
  submit(correction);
  await settle();
  assert.deepEqual(requests.at(-1)?.body, {
    message: correction, provider: 'codex', guitar: guitarLimit, recipe: nextRecipe, memory: nextMemory, context: [clipped, nextSong],
  });
  assert.equal(guitarField.value, correctedMemory.guitar);

  const prompts = [clipped, nextSong, correction];
  for (const message of ['Ajuste 1', 'Ajuste 2', 'Ajuste 3', 'Ajuste 4', 'Ajuste 5']) {
    response = chatReply(nextRecipe, correctedMemory);
    submit(message);
    await settle();
    assert.deepEqual(requests.at(-1)?.body, {
      message, provider: 'codex', recipe: nextRecipe, memory: correctedMemory, context: prompts.slice(-4),
    });
    prompts.push(message);
  }

  guitarField.value = '';
  guitarField.emit('input');
  const blankGear = { ...correctedMemory, guitar: '' };
  response = chatReply(nextRecipe, blankGear);
  submit('Ajusta el ataque');
  await settle();
  assert.deepEqual(requests.at(-1)?.body, {
    message: 'Ajusta el ataque', provider: 'codex', guitar: '', recipe: nextRecipe, memory: correctedMemory, context: prompts.slice(-4),
  });
  response = chatReply(nextRecipe, blankGear);
  submit('Menos medios');
  await settle();
  assert.deepEqual(requests.at(-1)?.body, {
    message: 'Menos medios', provider: 'codex', recipe: nextRecipe, memory: blankGear, context: [...prompts.slice(-3), 'Ajusta el ataque'],
  });
});

test('browser rejects invalid returned memory without replacing the current preset or context', async () => {
  const memory = { target: 'Fuzz', guitar: '' };
  let response = chatReply(activeRecipe, memory);
  const { element, requests, submit } = startApp({ connected: true, chat: () => response });
  await settle();
  submit('Fuzz para un riff');
  await settle();
  for (const bad of [null, {}, { target: '', guitar: '', extra: true }, { target: '', guitar: 'a'.repeat(241) }]) {
    response = chatReply({ ...baseRecipe, name: 'Untrusted' }, bad);
    submit('Ajuste con respuesta incorrecta');
    await settle();
    assert.match(element('#activity').textContent, /respuesta no válida/);
    assert.equal(element('#recipe-name').textContent, activeRecipe.name);
    assert.deepEqual(requests.at(-1)?.body, {
      message: 'Ajuste con respuesta incorrecta', provider: 'codex', recipe: activeRecipe, memory, context: ['Fuzz para un riff'],
    });
  }
});

test('demos do not become refinement intent and Nuevo tono resets the tone while retaining guitar', async () => {
  let reply: (response: Response) => void = () => assert.fail('No chat request is pending');
  const { element, paths, requests, submit } = startApp({ connected: true, chat: () => new Promise((resolve) => { reply = resolve; }) });
  assert.equal(element('#new-tone').disabled, true); // Initial status request.
  await settle();
  element('#guitar').value = 'Les Paul humbucker';
  element('#demo').click();
  await settle();
  assert.equal(paths.at(-1), '/api/preset');
  assert.deepEqual(requests.at(-1), { method: 'POST', body: { recipe: baseRecipe } });
  assert.equal(element('#recipe-source').textContent, 'De prueba');
  assert.deepEqual(element('#conversation').children, [element('#conversation-intro')]);

  submit('Fuzz para un riff');
  assert.deepEqual(requests.at(-1)?.body, { message: 'Fuzz para un riff', provider: 'codex', guitar: 'Les Paul humbucker' });
  assert.equal(element('#new-tone').disabled, true);
  element('#new-tone').emit('click'); // Even a synthetic event cannot reset a pending request.
  assert.equal(element('#recipe-source').textContent, 'De prueba');
  assert.equal(element('#prompt').value, 'Fuzz para un riff');
  const memory = { target: 'Fuzz para un riff', guitar: 'Les Paul humbucker' };
  reply(chatReply(activeRecipe, memory));
  await settle();

  element('#demo').click();
  await settle();
  assert.equal(element('#recipe-source').textContent, 'De prueba');
  assert.equal(element('#conversation').children.length, 3);
  assert.equal(element('#conversation-intro').hidden, true);
  submit('Baja la ganancia');
  assert.deepEqual(requests.at(-1)?.body, {
    message: 'Baja la ganancia', provider: 'codex', memory, recipe: activeRecipe, context: ['Fuzz para un riff'],
  });
  reply(chatReply(activeRecipe, memory));
  await settle();
  assert.equal(element('#download').disabled, false);
  assert.ok(element('#conversation').children.length > 1);
  element('#prompt').value = 'Borrador';
  element('#prompt').emit('input');
  assert.equal(element('#new-tone').disabled, false);
  element('#new-tone').click();
  assert.equal(element('#guitar').value, 'Les Paul humbucker');
  assert.equal(element('#prompt').value, '');
  assert.equal(element('#send').disabled, true);
  assert.equal(element('#download').disabled, true);
  assert.equal(element('#recipe-source').textContent, 'Preset base');
  assert.equal(element('#recipe-name').textContent, baseRecipe.name);
  assert.deepEqual(element('#conversation').children, [element('#conversation-intro')]);
  assert.equal(element('#conversation-intro').hidden, false);
  assert.equal(element('#activity').textContent, '');

  submit('Limpio para arpegios');
  assert.equal(paths.at(-1), '/api/chat');
  assert.deepEqual(requests.at(-1)?.body, {
    message: 'Limpio para arpegios', provider: 'codex', memory: { target: '', guitar: 'Les Paul humbucker' },
  });
  reply(chatReply(activeRecipe, { ...memory, target: 'Limpio para arpegios' }));
  await settle();
});

test('provider selection is explicit and shows each provider’s state, command and chat availability', async () => {
  assert.match(html, /<h1 id="page-title">Presets para Ampero Mini<\/h1>/);
  assert.match(html, /<h2 id="tone-title">Cadena de señal<\/h2>/);
  assert.match(html, /claves API/);
  let fields: Record<string, unknown> = { claude: 'connected' };
  const { element, paths, select, advance } = startApp({ status: () => statusResponse(fields) });
  await settle();
  assert.equal(element('#provider').value, 'codex');
  assert.equal(element('#connection-status').textContent, 'Codex: inicia sesión');
  assert.equal(element('#login').textContent, 'Iniciar sesión');
  assert.equal(element('#login').disabled, false);
  assert.equal(element('#login-note').hidden, false);
  assert.equal(element('#login-instruction').textContent, 'Si el navegador no se abre, ejecuta');
  assert.equal(element('#login-command').textContent, 'npm run codex:login');
  assert.equal(element('#prompt').disabled, true);
  assert.equal(element('#demo').disabled, false);

  select('claude');
  assert.equal(element('#connection-status').textContent, 'Claude conectado');
  assert.equal(element('#login').textContent, 'Volver a iniciar sesión');
  assert.equal(element('#login').disabled, false);
  assert.equal(element('#login-note').hidden, false);
  assert.match(element('#login-instruction').textContent, /Si tu sesión ya no funciona/);
  assert.equal(element('#login-command').textContent, 'npm run claude:login');
  assert.equal(element('#prompt').disabled, false);
  assert.equal(element('#cancel-login').hidden, true);
  element('#cancel-login').emit('click');
  select('other');
  assert.equal(element('#provider').value, 'claude');
  advance(300_000);
  assert.deepEqual(paths, ['/api/status']);

  fields = { codex: 'connected', claude: 'unavailable' };
  element('#refresh').click();
  await settle();
  assert.equal(element('#provider').value, 'claude');
  assert.equal(element('#connection-status').textContent, 'Claude no disponible');
  assert.match(element('#status-note').textContent, /CLI de Claude/);
  assert.equal(element('#login').disabled, true);
  assert.equal(element('#prompt').disabled, true);
  element('#login').emit('click');
  assert.deepEqual(paths, ['/api/status', '/api/status?refresh=1']);
});

test('either pending provider locks chat for both providers without blocking demo or refresh', async () => {
  for (const pendingProvider of ['codex', 'claude'] as const) {
    let pending = true;
    const { element, examples, paths, select, advance } = startApp({ status: () => statusResponse({
      codex: 'connected', claude: 'connected',
      loginPending: { codex: pending && pendingProvider === 'codex', claude: pending && pendingProvider === 'claude' },
    }) });
    await settle();
    element('#prompt').value = 'Quiero un limpio';
    for (const provider of ['codex', 'claude']) {
      select(provider);
      assert.equal(element('#cancel-login').hidden, provider !== pendingProvider);
      assert.equal(element('#prompt').disabled, true);
      assert.equal(element('#send').disabled, true);
      assert.ok(examples.length > 0 && examples.every((example) => example.disabled));
      assert.equal(element('#demo').disabled, false);
      assert.equal(element('#refresh').disabled, false);
      assert.match(element('#status-note').textContent, /El chat no está disponible/);
      element('#chat-form').emit('submit'); // A synthetic submit cannot bypass the lock.
    }
    assert.deepEqual(paths, ['/api/status']);
    pending = false;
    advance(2_000);
    await settle();
    for (const provider of ['codex', 'claude']) {
      select(provider);
      assert.equal(element('#prompt').disabled, false);
      assert.equal(element('#send').disabled, false);
      assert.equal(element('#prompt').value, 'Quiero un limpio');
      assert.ok(examples.every((example) => !example.disabled));
    }
    assert.deepEqual(paths, ['/api/status', '/api/status']);
  }
});

test('connected reauthentication is explicit and stays tied to the clicked provider', async () => {
  let accept: (response: Response) => void = () => assert.fail('No reauthentication is pending');
  const { element, paths, requests, select, advance } = startApp({
    status: () => statusResponse({ codex: 'connected', claude: 'connected' }),
    login: () => new Promise((resolve) => { accept = resolve; }),
  });
  await settle();
  select('claude');
  advance(300_000);
  assert.deepEqual(paths, ['/api/status']);
  assert.equal(element('#login').textContent, 'Volver a iniciar sesión');
  element('#login').click();
  select('codex');
  element('#login').emit('click');
  assert.equal(element('#login').disabled, true);
  assert.deepEqual(requests, [{ method: 'POST', body: { provider: 'claude', reauthenticate: true } }]);
  accept(Response.json({ provider: 'claude', started: true }, { status: 202 }));
  await settle();
  assert.equal(element('#prompt').disabled, true);
  assert.equal(element('#cancel-login').hidden, true);
  select('claude');
  assert.equal(element('#cancel-login').hidden, false);
  assert.equal(element('#login-note').hidden, true);
  advance(2_000);
  await settle();
  assert.equal(element('#connection-status').textContent, 'Claude conectado');
  assert.equal(element('#login').textContent, 'Volver a iniciar sesión');
  assert.equal(element('#login-note').hidden, false);
  advance(300_000);
  assert.deepEqual(paths, ['/api/status', '/api/login', '/api/status']);
});

test('browser validates both providers and flags in the status contract', async () => {
  for (const patch of [
    { claude: 'ready' }, { loginPending: undefined }, { loginError: [] },
    { loginPending: { codex: true } }, { loginError: { codex: false, claude: 'false' } },
  ]) {
    const { element, paths, advance } = startApp({ status: () => statusResponse(patch) });
    await settle();
    assert.match(element('#status-note').textContent, /respuesta no válida/);
    assert.equal(element('#login').disabled, true);
    advance(300_000);
    assert.deepEqual(paths, ['/api/status']);
  }
});

test('a confirmed login stays tied to the clicked provider and checks pending state even when switched away', async () => {
  let accept: (response: Response) => void = () => assert.fail('No login is pending');
  let respond: (response: Response) => void = () => assert.fail('No status check is pending');
  let holdStatus = false;
  const { element, paths, requests, select, advance } = startApp({
    status: () => holdStatus ? new Promise((resolve) => { respond = resolve; }) : statusResponse(),
    login: () => new Promise((resolve) => { accept = resolve; }),
  });
  await settle();
  select('claude');
  assert.equal(element('#login-command').textContent, 'npm run claude:login');
  element('#login').click();
  element('#login').emit('click');
  assert.equal(element('#login').disabled, true);
  assert.match(element('#connection-status').textContent, /Abriendo.*Claude/);
  assert.deepEqual(requests, [{ method: 'POST', body: { provider: 'claude' } }]);
  assert.deepEqual(paths, ['/api/status', '/api/login']);
  advance(5_000);
  assert.equal(paths.length, 2); // POST has not been acknowledged: no polling.
  select('codex');
  assert.equal(element('#connection-status').textContent, 'Codex: inicia sesión');
  accept(Response.json({ provider: 'claude', started: true, url: 'https://example.test/private' }, { status: 202 }));
  await settle();
  select('claude');
  assert.equal(element('#login').disabled, true);
  assert.equal(element('#connection-status').textContent, 'Claude: inicio de sesión pendiente');
  assert.equal(element('#cancel-login').hidden, false);
  assert.equal(element('#cancel-login').disabled, false);
  assert.equal(element('#login-note').hidden, true);
  assert.doesNotMatch(element('#status-note').textContent, /example\.test/);
  select('codex');
  assert.equal(element('#login').disabled, false);
  holdStatus = true;
  advance(1_999);
  assert.equal(paths.length, 2);
  advance(1);
  assert.deepEqual(paths, ['/api/status', '/api/login', '/api/status']);
  element('#refresh').emit('click');
  element('#login').emit('click');
  advance(10_000);
  assert.equal(paths.length, 3); // A held status request cannot overlap another request.
  respond(Response.json({ error: 'Do not render https://example.test/private' }, { status: 503 }));
  await settle();
  select('claude');
  assert.equal(element('#login').disabled, true);
  assert.doesNotMatch(element('#status-note').textContent, /example\.test/);
  advance(3_999);
  assert.equal(paths.length, 3);
  advance(1);
  assert.equal(paths.length, 4);
  select('codex');
  respond(statusResponse({ claude: 'connected' }));
  await settle();
  assert.equal(element('#provider').value, 'codex');
  assert.equal(element('#prompt').disabled, true);
  select('claude');
  assert.equal(element('#prompt').disabled, false);
  assert.equal(element('#login').disabled, false);
  assert.equal(element('#login').textContent, 'Volver a iniciar sesión');
  assert.equal(element('#connection-status').textContent, 'Claude conectado');
  advance(300_000);
  assert.equal(paths.length, 4);
});

test('failed login acknowledgments do not poll or expose untrusted login details', async () => {
  for (const [status, payload] of [
    [200, { provider: 'codex', started: true }], [202, { provider: 'claude', started: true }],
    [202, { provider: 'codex', started: 'true' }], [503, { error: 'Open https://example.test/private' }],
  ] as const) {
    const { element, paths, requests, advance } = startApp({ login: () => Response.json(payload, { status }) });
    await settle();
    element('#login').click();
    await settle();
    assert.deepEqual(requests, [{ method: 'POST', body: { provider: 'codex' } }]);
    assert.equal(element('#connection-status').textContent, 'Codex: inicia sesión');
    assert.equal(element('#login').disabled, false);
    assert.equal(element('#login-command').textContent, 'npm run codex:login');
    assert.match(element('#status-note').textContent, /No se pudo completar el inicio de sesión de Codex/);
    assert.doesNotMatch(element('#status-note').textContent, /example\.test/);
    advance(300_000);
    assert.deepEqual(paths, ['/api/status', '/api/login']);
  }
});

test('an accepted cancellation is scoped to the clicked provider and waits for pending to clear', async () => {
  let accept: (response: Response) => void = () => assert.fail('No cancellation is pending');
  let pending = { codex: true, claude: true };
  const { element, paths, requests, select, advance } = startApp({
    status: () => statusResponse({ loginPending: pending, loginError: { codex: !pending.codex, claude: !pending.claude } }),
    cancel: () => new Promise((resolve) => { accept = resolve; }),
  });
  await settle();
  select('claude');
  assert.match(html, /id="cancel-login"[^>]*>Cancelar inicio<\/button>/);
  element('#cancel-login').click();
  element('#cancel-login').emit('click');
  assert.equal(element('#cancel-login').disabled, true);
  assert.match(element('#connection-status').textContent, /Cancelando.*Claude/);
  select('codex');
  element('#cancel-login').emit('click');
  advance(5_000);
  assert.deepEqual(paths, ['/api/status', '/api/login/cancel']);
  assert.deepEqual(requests, [{ method: 'POST', body: { provider: 'claude' } }]);

  accept(Response.json({ provider: 'claude', cancelling: true, url: 'https://example.test/private' }, { status: 202 }));
  await settle();
  assert.equal(element('#connection-status').textContent, 'Codex: inicio de sesión pendiente');
  assert.equal(element('#cancel-login').disabled, false);
  pending = { codex: false, claude: true };
  advance(2_000);
  await settle();
  assert.match(element('#status-note').textContent, /No se pudo completar el inicio de sesión de Codex/);
  select('claude');
  assert.match(element('#connection-status').textContent, /Cancelando.*Claude/);
  assert.equal(element('#cancel-login').disabled, true);
  assert.equal(element('#login-note').hidden, true);
  assert.doesNotMatch(element('#status-note').textContent, /example\.test|Completa el inicio/);
  element('#cancel-login').emit('click');
  element('#login').emit('click');
  pending = { codex: false, claude: false };
  advance(4_000);
  await settle();
  assert.equal(element('#connection-status').textContent, 'Claude: inicia sesión');
  assert.equal(element('#cancel-login').hidden, true);
  assert.equal(element('#login').disabled, false);
  assert.equal(element('#login-note').hidden, false);
  assert.equal(element('#login-instruction').textContent, 'Si el navegador no se abre, ejecuta');
  assert.equal(element('#login-command').textContent, 'npm run claude:login');
  assert.doesNotMatch(element('#status-note').textContent, /No se pudo completar el inicio/);
  advance(300_000);
  assert.deepEqual(paths, ['/api/status', '/api/login/cancel', '/api/status', '/api/status']);

  pending = { codex: false, claude: true }; // A later login started outside this tab.
  element('#refresh').click();
  await settle();
  assert.equal(element('#cancel-login').disabled, false);
  pending = { codex: false, claude: false };
  advance(2_000);
  await settle();
  assert.match(element('#status-note').textContent, /No se pudo completar el inicio de sesión de Claude/);
  assert.deepEqual(paths.slice(4), ['/api/status?refresh=1', '/api/status']);
});

test('invalid cancellation acknowledgments leave the pending flow active and are sanitized', async () => {
  for (const [status, payload] of [
    [200, { provider: 'codex', cancelling: true }], [202, { provider: 'claude', cancelling: true }],
    [202, { provider: 'codex', cancelling: 'true' }], [503, { error: 'Do not render https://example.test/private' }],
  ] as const) {
    const { element, paths, requests, advance } = startApp({
      status: () => statusResponse({ loginPending: { codex: true, claude: false } }),
      cancel: () => Response.json(payload, { status }),
    });
    await settle();
    element('#cancel-login').click();
    await settle();
    assert.deepEqual(requests, [{ method: 'POST', body: { provider: 'codex' } }]);
    assert.equal(element('#connection-status').textContent, 'Codex: inicio de sesión pendiente');
    assert.equal(element('#cancel-login').disabled, false);
    assert.equal(element('#login-note').hidden, true);
    assert.match(element('#status-note').textContent, /No se pudo solicitar la cancelación de Codex/);
    assert.doesNotMatch(element('#status-note').textContent, /example\.test/);
    advance(2_000);
    await settle();
    assert.deepEqual(paths, ['/api/status', '/api/login/cancel', '/api/status']);
  }
});

test('accepted cancellation resumes exhausted polling and keeps checking until reported complete', async () => {
  let pending = true;
  let statusUnavailable = false;
  const { element, paths, select, advance } = startApp({
    status: () => statusUnavailable ? Response.json({}, { status: 503 }) : statusResponse({
      claude: 'connected', loginPending: { codex: pending, claude: false },
    }),
    cancel: () => Response.json({ provider: 'codex', cancelling: true }, { status: 202 }),
  });
  await settle();
  for (const delay of loginPollDelays) {
    advance(delay);
    await settle();
  }
  assert.match(element('#status-note').textContent, /Terminó la comprobación automática/);
  element('#cancel-login').click();
  await settle();
  for (const delay of loginPollDelays) {
    advance(delay);
    await settle();
  }
  assert.doesNotMatch(element('#status-note').textContent, /Terminó la comprobación automática/);
  const attempt = paths.length;
  statusUnavailable = true;
  advance(10_000);
  await settle();
  assert.equal(paths.length, attempt + 1);
  assert.match(element('#connection-status').textContent, /Cancelando.*Codex/);
  assert.equal(element('#login-note').hidden, true);
  select('claude');
  assert.equal(element('#prompt').disabled, true);
  statusUnavailable = false;
  pending = false;
  advance(10_000);
  await settle();
  assert.equal(paths.length, attempt + 2);
  assert.ok(paths.slice(attempt).every((path) => path === '/api/status'));
  assert.equal(element('#prompt').disabled, false);
  select('codex');
  assert.equal(element('#login-note').hidden, false);
  advance(300_000);
  assert.equal(paths.length, attempt + 2);
});

test('pending login polling is bounded and status errors and manual refresh remain provider-specific', async () => {
  let pending = true;
  const { element, paths, select, advance } = startApp({ status: () => statusResponse({
    loginPending: { codex: false, claude: pending }, loginError: { codex: false, claude: !pending },
  }) });
  await settle();
  select('claude');
  assert.equal(element('#login').disabled, true);
  for (const [attempt, delay] of loginPollDelays.entries()) {
    advance(delay - 1);
    assert.equal(paths.length, attempt + 1);
    advance(1);
    await settle();
    assert.equal(paths.length, attempt + 2);
  }
  assert.match(element('#status-note').textContent, /Terminó la comprobación automática/);
  assert.equal(element('#login').disabled, true);
  advance(300_000);
  assert.equal(paths.length, 15);
  pending = false;
  element('#refresh').click();
  await settle();
  assert.equal(paths.at(-1), '/api/status?refresh=1');
  assert.equal(element('#login').disabled, false);
  assert.match(element('#status-note').textContent, /No se pudo completar el inicio de sesión de Claude/);
  select('codex');
  assert.doesNotMatch(element('#status-note').textContent, /Claude/);
  advance(300_000);
  assert.equal(paths.length, 16);
});

test('manual refresh replaces an already scheduled poll and stops it once pending clears', async () => {
  let pending = true;
  const { element, paths, advance } = startApp({ status: () => statusResponse({
    codex: pending ? 'login-required' : 'connected', loginPending: { codex: pending, claude: false },
  }) });
  await settle();
  assert.equal(element('#login').disabled, true);
  advance(1_000);
  pending = false;
  element('#refresh').click();
  await settle();
  assert.equal(element('#connection-status').textContent, 'Codex conectado');
  advance(300_000);
  assert.deepEqual(paths, ['/api/status', '/api/status?refresh=1']);
});

test('switching providers preserves tone and guitar and labels a late reply with the provider used', async () => {
  let reply: (response: Response) => void = () => assert.fail('No chat request is pending');
  const { element, paths, requests, select, submit } = startApp({
    status: () => statusResponse({ codex: 'connected', claude: 'connected' }),
    chat: () => new Promise((resolve) => { reply = resolve; }),
  });
  await settle();
  select('claude');
  element('#guitar').value = 'SG con P-90';
  submit('Quiero un fuzz');
  assert.deepEqual(requests[0], { method: 'POST', body: { message: 'Quiero un fuzz', provider: 'claude', guitar: 'SG con P-90' } });
  assert.match(element('#activity').textContent, /Claude/);
  select('codex');
  assert.equal(element('#connection-status').textContent, 'Codex conectado');
  assert.equal(element('#send').disabled, true);
  const memory = { target: 'Fuzz', guitar: 'SG con P-90' };
  reply(chatReply(activeRecipe, memory));
  await settle();
  assert.equal(element('#conversation').children.at(-1)?.children[0].textContent, 'Studio · Claude');
  assert.equal(element('#guitar').value, memory.guitar);
  assert.equal(element('#download').disabled, false);
  submit('Menos ganancia');
  assert.deepEqual(requests[1].body, {
    message: 'Menos ganancia', provider: 'codex', recipe: activeRecipe, memory, context: ['Quiero un fuzz'],
  });
  reply(chatReply(activeRecipe, memory));
  await settle();
  assert.equal(element('#conversation').children.at(-1)?.children[0].textContent, 'Studio · Codex');
  assert.deepEqual(paths, ['/api/status', '/api/chat', '/api/chat']);
});

test('an in-flight demo remains available during login and defers the poll without losing it', async () => {
  let reply: (response: Response) => void = () => assert.fail('No preset request is pending');
  let pending = true;
  const { element, paths, advance } = startApp({
    status: () => statusResponse({ codex: 'connected', loginPending: { codex: false, claude: pending } }),
    preset: () => new Promise((resolve) => { reply = resolve; }),
  });
  await settle();
  element('#demo').click();
  advance(10_000);
  assert.deepEqual(paths, ['/api/status', '/api/preset']);
  pending = false;
  reply(Response.json({ preset: { filename: 'Sweet_Lead.prst', base64: prst(510, 'TSRP') } }));
  await settle();
  assert.equal(element('#download').disabled, false);
  advance(1_999);
  assert.equal(paths.length, 2);
  advance(1);
  await settle();
  assert.deepEqual(paths, ['/api/status', '/api/preset', '/api/status']);
});
