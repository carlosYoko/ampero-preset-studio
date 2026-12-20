import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClaudeAdapter } from './claude.ts';
import { createCodexAdapter, CodexError, type CodexAdapter, type CodexStatus, type ToneContext } from './codex.ts';
import {
  buildPreset, defaultRecipe, maxGuitarLength, parseGeneratedPreset, parseRecipe, parseToneMemory,
  presetFilename, validateTemplate, type GeneratedPreset, type Recipe,
} from './preset.ts';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const loopback = '127.0.0.1';
const defaultPort = 4317;
// Allow all bounded chat fields even at six JSON bytes per UTF-16 code unit.
const maxBodyBytes = 48 * 1024;
const maxMessageLength = 4000;
const maxHistoryPrompts = 4;
const maxHistoryPromptLength = 480;
const chatFields = new Set(['message', 'recipe', 'guitar', 'context', 'memory', 'provider']);
const statusCacheMs = 2_000;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Provider = 'codex' | 'claude';
const providerNames: Record<Provider, string> = { codex: 'Codex', claude: 'Claude Code' };

function clientProvider(value: unknown): Provider {
  if (value !== 'codex' && value !== 'claude') throw new HttpError(400, 'El proveedor no es válido.');
  return value;
}

function providerError(provider: Provider, error: CodexError): HttpError {
  const name = providerNames[provider];
  switch (error.kind) {
    case 'busy': return new HttpError(409, 'Ya hay una operación en curso.');
    case 'login-required': return new HttpError(503, `Inicia sesión en ${name} y vuelve a intentarlo.`);
    case 'unavailable': return new HttpError(503, `La CLI local de ${name} no está disponible.`);
    case 'timeout': return new HttpError(504, `${name} tardó demasiado en responder. Vuelve a intentarlo.`);
    case 'failed': return new HttpError(502, `${name} no pudo generar el preset.`);
    case 'invalid-recipe': return new HttpError(502, `${name} devolvió una receta de preset no válida.`);
  }
}

type ProviderState = {
  adapter: CodexAdapter;
  checkingStatus?: Promise<CodexStatus>;
  cachedStatus?: { value: CodexStatus; expiresAt: number };
  login?: { phase: 'checking' } | { phase: 'pending'; controller: AbortController };
  loginError?: boolean;
};

function securityHeaders(response: ServerResponse): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  response.end(body);
}

function requireLoopbackHost(request: IncomingMessage): string {
  const values = request.headersDistinct.host;
  const port = request.socket.localPort;
  if (!port || values?.length !== 1) throw new HttpError(403, 'La cabecera Host no es válida.');
  const host = values[0].toLowerCase();
  for (const name of [loopback, 'localhost']) {
    if (host === `${name}:${port}` || (port === 80 && host === name)) {
      return `http://${name}${port === 80 ? '' : `:${port}`}`;
    }
  }
  throw new HttpError(403, 'La cabecera Host no es válida.');
}

function requireSameOrigin(request: IncomingMessage, expected: string): void {
  const origin = request.headersDistinct.origin;
  if (origin?.length !== 1 || origin[0] !== expected) throw new HttpError(403, 'La solicitud debe proceder del mismo origen.');
}

function requireLocalStatusRequest(request: IncomingMessage, expected: string): void {
  // Ordinary same-origin GETs, direct browser visits and CLI clients can omit Origin.
  if (request.headersDistinct.origin) requireSameOrigin(request, expected);
  const site = request.headersDistinct['sec-fetch-site'];
  if (site && (site.length !== 1 || (site[0] !== 'same-origin' && site[0] !== 'none'))) {
    throw new HttpError(403, 'La solicitud debe proceder del mismo origen.');
  }
}

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const type = request.headersDistinct['content-type'];
  const encoding = request.headersDistinct['content-encoding'];
  if (type?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type[0])
    || (encoding && (encoding.length !== 1 || encoding[0].toLowerCase() !== 'identity'))) {
    throw new HttpError(415, 'Envía el cuerpo de la solicitud como application/json.');
  }
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && Number(contentLength) > maxBodyBytes) throw new HttpError(413, 'El cuerpo de la solicitud es demasiado grande.');
  const chunks: Buffer[] = [];
  let length = 0;
  // Leave the socket open on an early size rejection so the client sees the 413.
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > maxBodyBytes) throw new HttpError(413, 'El cuerpo de la solicitud es demasiado grande.');
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Envía un objeto JSON válido.');
  }
}

function clientRecipe(value: unknown): Recipe {
  try {
    return parseRecipe(value);
  } catch {
    throw new HttpError(400, 'La receta del preset no es válida.');
  }
}

function chatContext(guitar: unknown, context: unknown, memory: unknown): ToneContext | undefined {
  const tone: ToneContext = {};
  if (memory !== undefined) {
    try {
      tone.memory = parseToneMemory(memory);
    } catch {
      throw new HttpError(400, 'La memoria del tono no es válida.');
    }
  }
  if (guitar !== undefined) {
    const description = typeof guitar === 'string' ? guitar.trim() : null;
    if (description === null || description.length > maxGuitarLength) {
      throw new HttpError(400, `La descripción de la guitarra debe ser texto de hasta ${maxGuitarLength} caracteres.`);
    }
    tone.guitar = description;
  }
  if (context !== undefined) {
    if (!Array.isArray(context) || !context.every((prompt): prompt is string => typeof prompt === 'string')) {
      throw new HttpError(400, 'El contexto debe ser una lista de mensajes anteriores del usuario.');
    }
    const prompts = context.map((prompt) => prompt.trim().slice(0, maxHistoryPromptLength).replace(/[\uD800-\uDBFF]$/, '').trimEnd()).filter(Boolean);
    if (prompts.length) {
      // Only legacy callers need to keep their opening cue as a fallback.
      tone.context = !tone.memory && prompts.length > maxHistoryPrompts
        ? [prompts[0], ...prompts.slice(1 - maxHistoryPrompts)]
        : prompts.slice(-maxHistoryPrompts);
    }
  }
  return tone.guitar !== undefined || tone.context || tone.memory ? tone : undefined;
}

function chatSummary(recipe: Recipe): string {
  const extras: string[] = [];
  if (recipe.fx2.model !== 'Off') extras.push(recipe.fx2.model);
  if (recipe.fx3.model !== 'Off') extras.push(recipe.fx3.model);
  if (recipe.delay.enabled && recipe.delay.mix > 0) extras.push('delay Mag Eko');
  if (recipe.reverb && recipe.reverbMix > 0) extras.push('reverb Izumi');
  const effects = extras.length ? `Efectos: ${extras.join(', ')}.` : 'Sin efectos adicionales.';
  return `${recipe.name}: ${effects}`;
}

async function loadTemplate(templatePath: string): Promise<Buffer> {
  try {
    const base = await readFile(templatePath);
    validateTemplate(base);
    return base;
  } catch {
    throw new HttpError(503, 'No se encontró una plantilla base válida para el preset.');
  }
}

function presetResponse(base: Buffer, recipe: Recipe) {
  return { filename: presetFilename(recipe), base64: buildPreset(base, recipe).toString('base64') };
}

export function createStudioServer({
  codex = createCodexAdapter(),
  claude = createClaudeAdapter(),
  templatePath = join(projectRoot, 'presets', 'base.prst'),
  publicPath = join(projectRoot, 'public'),
}: { codex?: CodexAdapter; claude?: CodexAdapter; templatePath?: string; publicPath?: string } = {}) {
  const states: Record<Provider, ProviderState> = { codex: { adapter: codex }, claude: { adapter: claude } };
  let chatBusy = false;
  let authRevision = 0;

  function checkStatus(provider: Provider, refresh: boolean): Promise<CodexStatus> {
    const state = states[provider];
    if (state.login?.phase === 'pending') return Promise.resolve('login-required');
    if (state.checkingStatus) return state.checkingStatus;
    if (!refresh && state.cachedStatus && performance.now() < state.cachedStatus.expiresAt) {
      return Promise.resolve(state.cachedStatus.value);
    }
    state.checkingStatus = Promise.resolve().then(() => state.adapter.status()).catch(() => 'unavailable' as const).then((status) => {
      const value = status === 'connected' || status === 'login-required' ? status : 'unavailable';
      if (value === 'connected') state.loginError = false;
      state.cachedStatus = { value, expiresAt: performance.now() + statusCacheMs };
      state.checkingStatus = undefined;
      return value;
    });
    return state.checkingStatus;
  }

  function finishLogin(state: ProviderState, failed: boolean): void {
    state.loginError = failed;
    state.login = undefined;
    state.cachedStatus = undefined;
    authRevision++;
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const origin = requireLoopbackHost(request);
    const method = request.method;
    if (method !== 'GET' && method !== 'HEAD') requireSameOrigin(request, origin);
    const target = request.url ?? '';
    const queryStart = target.indexOf('?');
    const path = queryStart === -1 ? target : target.slice(0, queryStart);

    if (path === '/api/status' && method === 'GET') {
      requireLocalStatusRequest(request, origin);
      let refresh = queryStart !== -1 && new URLSearchParams(target.slice(queryStart + 1)).get('refresh') === '1';
      const templateCheck = loadTemplate(templatePath).then(() => true, () => false);
      while (true) {
        const revision = authRevision;
        const [codex, claude, template] = await Promise.all([checkStatus('codex', refresh), checkStatus('claude', refresh), templateCheck]);
        // A login may finish while checking the other provider. Never send an
        // old auth result paired with the new pending flags.
        if (revision !== authRevision) {
          refresh = false;
          continue;
        }
        sendJson(response, 200, {
          codex, claude, template, defaultRecipe,
          loginPending: { codex: states.codex.login?.phase === 'pending', claude: states.claude.login?.phase === 'pending' },
          loginError: { codex: states.codex.loginError === true, claude: states.claude.loginError === true },
        });
        return;
      }
    }

    if (path === '/api/login' && method === 'POST') {
      const body = await jsonBody(request);
      if (!Object.hasOwn(body, 'provider') || Object.keys(body).some((key) => key !== 'provider' && key !== 'reauthenticate')
        || (Object.hasOwn(body, 'reauthenticate') && typeof body.reauthenticate !== 'boolean')) {
        throw new HttpError(400, 'Envía el proveedor y, opcionalmente, reauthenticate como booleano.');
      }
      const provider = clientProvider(body.provider);
      const state = states[provider];
      const { login } = state.adapter;
      if (chatBusy || state.login) throw providerError(provider, new CodexError('busy'));
      if (!login) throw providerError(provider, new CodexError('unavailable'));
      state.login = { phase: 'checking' };
      try {
        const status = await checkStatus(provider, true);
        if (status === 'unavailable') throw providerError(provider, new CodexError(status));
        if (status === 'connected' && body.reauthenticate !== true) {
          throw new HttpError(409, `Ya hay una sesión activa en ${providerNames[provider]}.`);
        }
      } catch (error) {
        state.login = undefined;
        throw error;
      }
      const controller = new AbortController();
      state.login = { phase: 'pending', controller };
      state.loginError = false;
      state.cachedStatus = undefined;
      authRevision++;
      void Promise.resolve().then(() => login.call(state.adapter, controller.signal)).then(
        () => finishLogin(state, false),
        () => finishLogin(state, !controller.signal.aborted),
      );
      sendJson(response, 202, { provider, started: true });
      return;
    }

    if (path === '/api/login/cancel' && method === 'POST') {
      const body = await jsonBody(request);
      if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'provider')) {
        throw new HttpError(400, 'Envía únicamente el proveedor para cancelar el inicio de sesión.');
      }
      const provider = clientProvider(body.provider);
      const login = states[provider].login;
      if (login?.phase !== 'pending') throw new HttpError(409, `No hay un inicio de sesión pendiente en ${providerNames[provider]}.`);
      // Keep login pending (and generation locked) until the adapter settles.
      login.controller.abort();
      sendJson(response, 202, { provider, cancelling: true });
      return;
    }

    if (path === '/api/preset' && method === 'POST') {
      const body = await jsonBody(request);
      if (Object.keys(body).some((key) => key !== 'recipe')) throw new HttpError(400, 'La solicitud contiene campos no admitidos.');
      const recipe = clientRecipe(body.recipe);
      sendJson(response, 200, { preset: presetResponse(await loadTemplate(templatePath), recipe) });
      return;
    }

    if (path === '/api/chat' && method === 'POST') {
      const body = await jsonBody(request);
      if (Object.keys(body).some((key) => !chatFields.has(key))) throw new HttpError(400, 'La solicitud contiene campos no admitidos.');
      const provider = Object.hasOwn(body, 'provider') ? clientProvider(body.provider) : 'codex';
      if (typeof body.message !== 'string' || body.message.length > maxMessageLength || !body.message.trim()) {
        throw new HttpError(400, `El mensaje debe tener entre 1 y ${maxMessageLength} caracteres.`);
      }
      const previous = Object.hasOwn(body, 'recipe') ? clientRecipe(body.recipe) : undefined;
      const context = chatContext(body.guitar, body.context, body.memory);
      if (chatBusy || states.codex.login || states.claude.login) throw providerError(provider, new CodexError('busy'));
      chatBusy = true;
      try {
        const base = await loadTemplate(templatePath);
        const output = await states[provider].adapter.generate(body.message.trim(), previous, context);
        let generated: GeneratedPreset;
        try {
          generated = parseGeneratedPreset(output);
        } catch {
          throw new CodexError('invalid-recipe');
        }
        sendJson(response, 200, {
          ...generated, message: chatSummary(generated.recipe), preset: presetResponse(base, generated.recipe),
        });
      } catch (error) {
        throw error instanceof CodexError ? providerError(provider, error) : error;
      } finally {
        chatBusy = false;
      }
      return;
    }

    const file = staticFiles.get(path);
    if (file !== undefined && (method === 'GET' || method === 'HEAD')) {
      const [filename, contentType] = file;
      const bytes = await readFile(join(publicPath, filename)).catch(() => { throw new HttpError(404, 'Recurso no encontrado.'); });
      response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': bytes.length });
      response.end(method === 'HEAD' ? undefined : bytes);
      return;
    }

    const allow = file !== undefined ? 'GET, HEAD' : path === '/api/status' ? 'GET'
      : path === '/api/chat' || path === '/api/preset' || path === '/api/login' || path === '/api/login/cancel' ? 'POST' : undefined;
    if (allow) {
      response.setHeader('Allow', allow);
      throw new HttpError(405, 'Método no permitido.');
    }
    throw new HttpError(404, 'Recurso no encontrado.');
  }

  // Centralize Host validation above so missing Host also gets a JSON error.
  return createServer({ requireHostHeader: false, headersTimeout: 10_000, requestTimeout: 20_000,
    connectionsCheckingInterval: 1000, maxHeaderSize: 8 * 1024 },
    (request, response) => {
      securityHeaders(response);
      void handle(request, response).catch((error: unknown) => {
        if (response.destroyed || response.headersSent) return;
        if (!request.complete) response.setHeader('Connection', 'close');
        const [status, message] = error instanceof HttpError ? [error.status, error.message] as const
          : [500, 'No se pudo completar la solicitud.'] as const;
        sendJson(response, status, { error: message });
      });
    });
}

if (import.meta.main) {
  const port = process.env.PORT === undefined ? defaultPort : Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    console.error('PORT debe ser un número entero entre 1 y 65535.');
    process.exitCode = 1;
  } else {
    const server = createStudioServer();
    server.once('error', () => {
      console.error(`No se pudo iniciar el servidor en http://${loopback}:${port}.`);
      process.exitCode = 1;
    });
    server.listen(port, loopback, () => console.log(`Ampero Preset Studio: http://${loopback}:${port}`));
  }
}
