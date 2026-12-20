export {};

type Recipe = {
  name: string;
  fx2: { model: 'Off' | 'Green Drive' | 'Big Pie' | 'Face Fuzz' | 'Comprosso'; drive: number; tone: number; level: number };
  amp: { gain: number; presence: number; master: number; bass: number; middle: number; treble: number };
  cab: { model: 'UK Trad 4x12' | 'UK Green 4x12' | 'Black Twin 2x12'; mic: 'Dyn421' | 'Dyn57'; lowCutHz: number; highCutHz: number };
  fx3: { model: 'Off' | 'Aozora Chorus' | 'Pulser'; depth: number; rate: number; tone: number };
  delay: { enabled: boolean; mix: number; feedback: number; timeMs: number };
  reverb: boolean;
  reverbMix: number;
};

type Provider = 'codex' | 'claude';
type Connection = 'connected' | 'login-required' | 'unavailable';
type ProviderFlags = Record<Provider, boolean>;
type Status = Record<Provider, Connection> & { template: boolean; defaultRecipe: Recipe; loginPending: ProviderFlags; loginError: ProviderFlags };
type StatusCheck = 'initial' | 'manual' | 'poll';
type Candidate = { recipe: Recipe; filename: string; blob: Blob; demo: boolean };
type ToneMemory = { target: string; guitar: string };
type ChatBody = { message: string; provider?: Provider; recipe?: Recipe; guitar?: string; context?: string[]; memory?: ToneMemory };
type LoginBody = { provider: Provider; reauthenticate?: true };
type LoginRequest = { provider: Provider; action: 'start' | 'cancel' };

const providers = { codex: 'Codex', claude: 'Claude' } as const;
const maxLoginPolls = 14; // Roughly two minutes of backoff, plus the time spent in the status checks.

// Keep these in sync with the API schemas (the browser build is standalone).
const maxTargetLength = 480;
const maxGuitarLength = 240;
const namePattern = /^ *[A-Za-z0-9_-][A-Za-z0-9 _-]*$/;
const presetSize = 510;
const presetBase64Size = 4 * Math.ceil(presetSize / 3);

function element<T extends HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Falta un elemento de la interfaz: ${selector}`);
  return node;
}

const connection = element('#connection-status');
const statusNote = element('#status-note');
const loginNote = element('#login-note');
const loginInstruction = element('#login-instruction');
const loginCommand = element('#login-command');
const providerField = element<HTMLSelectElement>('#provider');
const login = element<HTMLButtonElement>('#login');
const cancelLogin = element<HTMLButtonElement>('#cancel-login');
const refresh = element<HTMLButtonElement>('#refresh');
const chatForm = element<HTMLFormElement>('#chat-form');
const guitarField = element<HTMLInputElement>('#guitar');
const promptField = element<HTMLTextAreaElement>('#prompt');
const send = element<HTMLButtonElement>('#send');
const exampleButtons = document.querySelectorAll<HTMLButtonElement>('[data-prompt]');
const conversation = element('#conversation');
const welcome = element('#conversation-intro');
const newTone = element<HTMLButtonElement>('#new-tone');
const demo = element<HTMLButtonElement>('#demo');
const activity = element('#activity');
const recipeSource = element('#recipe-source');
const recipeName = element('#recipe-name');
const fx2 = element('#fx2');
const amp = element('#amp');
const cab = element('#cab');
const fx3 = element('#fx3');
const delay = element('#delay');
const reverb = element('#reverb');
const download = element<HTMLButtonElement>('#download');
const exportNote = element('#export-note');

let status: Status | null = null;
let selectedProvider: Provider = 'codex';
let loginRequest: LoginRequest | null = null;
const loginRequestError: ProviderFlags = { codex: false, claude: false };
const cancelRequestError: ProviderFlags = { codex: false, claude: false };
const cancelAccepted: ProviderFlags = { codex: false, claude: false };
let pollTimer: number | undefined;
let pollAttempts = 0;
let candidate: Candidate | null = null;
// A demo may replace the downloadable candidate, but it never becomes the tone being refined.
let tone: { recipe: Recipe; context: string[] } | null = null;
let memory: ToneMemory | undefined;
let guitarEdited = false;
let lastGuitarValue = '';
let statusCheck: StatusCheck | null = null;
let generating = false;
let statusError = '';

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalidResponse();
  return value as Record<string, unknown>;
}

function invalidResponse(): never {
  throw new Error('El servidor devolvió una respuesta no válida.');
}

function finiteNumbers(...values: unknown[]): boolean {
  return values.every((value) => typeof value === 'number' && Number.isFinite(value));
}

function percentages(...values: unknown[]): boolean {
  return values.every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100);
}

function readRecipe(value: unknown): Recipe {
  const { name, amp: ampBlock, cab: cabBlock, fx2: driveBlock, fx3: modBlock, delay: delayBlock, reverb: reverbOn, reverbMix } = asObject(value);
  const { gain, presence, master, bass, middle, treble } = asObject(ampBlock);
  const { model, mic, lowCutHz, highCutHz } = asObject(cabBlock);
  const { model: driveModel, drive, tone: driveTone, level } = asObject(driveBlock);
  const { model: modModel, depth, rate, tone: modTone } = asObject(modBlock);
  const { enabled, mix, feedback, timeMs } = asObject(delayBlock);
  if (typeof name !== 'string' || name.length > 10 || !namePattern.test(name)
    || !finiteNumbers(gain, presence, master, bass, middle, treble, lowCutHz, highCutHz, mix, feedback, timeMs)
    || !percentages(drive, driveTone, level, depth, rate, modTone, reverbMix)
    || (model !== 'UK Trad 4x12' && model !== 'UK Green 4x12' && model !== 'Black Twin 2x12')
    || (mic !== 'Dyn421' && mic !== 'Dyn57')
    || (driveModel !== 'Off' && driveModel !== 'Green Drive' && driveModel !== 'Big Pie' && driveModel !== 'Face Fuzz' && driveModel !== 'Comprosso')
    || (modModel !== 'Off' && modModel !== 'Aozora Chorus' && modModel !== 'Pulser')
    || typeof enabled !== 'boolean' || typeof reverbOn !== 'boolean') {
    invalidResponse();
  }
  return value as Recipe;
}

function readMemory(value: unknown): ToneMemory {
  const fields = asObject(value);
  const { target, guitar } = fields;
  if (Object.keys(fields).length !== 2 || typeof target !== 'string' || target.length > maxTargetLength
    || typeof guitar !== 'string' || guitar.length > maxGuitarLength) invalidResponse();
  return { target, guitar };
}

function readCandidate(value: unknown, recipe: Recipe, isDemo: boolean): Candidate {
  const { filename, base64 } = asObject(value);
  // Accept only a .prst basename and a canonical, 510-byte TSRP payload; never use a server-supplied URL.
  if (typeof filename !== 'string' || !/^[a-z0-9_-]{1,100}\.prst$/i.test(filename)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])\./i.test(filename)
    || typeof base64 !== 'string' || base64.length !== presetBase64Size) invalidResponse();
  let raw: string;
  try { raw = atob(base64); } catch { invalidResponse(); }
  if (raw.length !== presetSize || !raw.startsWith('TSRP') || btoa(raw) !== base64) invalidResponse();
  const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  return { recipe, filename, blob: new Blob([bytes], { type: 'application/octet-stream' }), demo: isDemo };
}

async function requestJson(path: string, timeoutMs: number, body?: ChatBody | LoginBody | { recipe: Recipe }): Promise<unknown> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) throw error;
      throw new Error('No se pudo conectar con el servidor local. Comprueba que esté en ejecución.');
    }
    let payload: unknown;
    try { payload = await response.json(); } catch {
      if (response.ok && !controller.signal.aborted) invalidResponse();
    }
    if (controller.signal.aborted) throw new Error();
    if (!response.ok) {
      // Never show raw errors from auth/status (they could contain CLI login details).
      const message = path === '/api/chat' || path === '/api/preset'
        ? (payload as { error?: unknown } | null | undefined)?.error : undefined;
      throw new Error(typeof message === 'string' && message.trim() ? message : `El servidor local no pudo completar la solicitud (${response.status}).`);
    }
    if ((path === '/api/login' || path === '/api/login/cancel') && response.status !== 202) invalidResponse();
    return payload;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Se agotó el tiempo de espera del servidor local.');
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function showNote(node: HTMLElement, text: string): void {
  setText(node, text);
  node.hidden = text === '';
}

function isBusy(): boolean {
  return statusCheck !== null || loginRequest !== null || generating;
}

function hasPendingLogin(): boolean {
  return status !== null && (status.loginPending.codex || status.loginPending.claude);
}

function awaitingCancellation(): boolean {
  return status !== null && ((status.loginPending.codex && cancelAccepted.codex) || (status.loginPending.claude && cancelAccepted.claude));
}

function canChat(): boolean {
  return status?.[selectedProvider] === 'connected' && !hasPendingLogin() && status.template;
}

function renderControls(): void {
  const working = isBusy();
  const assistantReady = canChat();
  const state = status?.[selectedProvider];
  const pending = status?.loginPending[selectedProvider] === true;
  login.hidden = pending;
  login.disabled = working || pending || (state !== 'login-required' && state !== 'connected');
  cancelLogin.hidden = !pending;
  cancelLogin.disabled = working || !pending || cancelAccepted[selectedProvider];
  refresh.disabled = working;
  newTone.disabled = working;
  demo.disabled = working || !status?.template;
  guitarField.readOnly = generating || statusCheck === 'initial' || statusCheck === 'manual';
  promptField.disabled = !assistantReady;
  promptField.readOnly = guitarField.readOnly;
  send.disabled = working || !assistantReady || !promptField.value.trim();
  exampleButtons.forEach((button) => { button.disabled = working || !assistantReady; });
}

function renderStatus(): void {
  const provider = selectedProvider;
  const name = providers[provider];
  const state = status?.[provider];
  const checking = statusCheck === 'initial' || statusCheck === 'manual';
  const opening = loginRequest?.provider === provider && loginRequest.action === 'start';
  const pending = status?.loginPending[provider] === true;
  const cancelling = (loginRequest?.provider === provider && loginRequest.action === 'cancel') || (pending && cancelAccepted[provider]);
  const failed = !opening && !pending && (loginRequestError[provider]
    || (state !== 'connected' && !cancelAccepted[provider] && status?.loginError[provider]));
  const captions: Record<Connection, string> = {
    connected: `${name} conectado`,
    'login-required': `${name}: inicia sesión`,
    unavailable: `${name} no disponible`,
  };
  connection.dataset.state = checking || opening || pending ? 'waiting' : state ?? 'error';
  setText(connection, checking ? `Comprobando ${name}…` : opening ? `Abriendo el acceso a ${name}…`
    : cancelling ? `Cancelando el inicio de sesión de ${name}…`
    : pending ? `${name}: inicio de sesión pendiente` : state ? captions[state] : 'Servidor sin respuesta');
  setText(login, state === 'connected' ? 'Volver a iniciar sesión' : 'Iniciar sesión');
  setText(loginInstruction, state === 'connected' ? 'Si tu sesión ya no funciona, ejecuta' : 'Si el navegador no se abre, ejecuta');
  setText(loginCommand, `npm run ${provider}:login`);
  loginNote.hidden = checking || opening || pending || (!failed && !cancelAccepted[provider] && state !== 'connected' && state !== 'login-required');

  const notes: string[] = [];
  if (statusError) notes.push(statusError);
  if (!cancelling && (opening || pending)) notes.push(`Completa el inicio de sesión de ${name} en su página oficial.`);
  if (pending && cancelRequestError[provider]) notes.push(`No se pudo solicitar la cancelación de ${name}. Pulsa Actualizar estado.`);
  if (pending && !awaitingCancellation() && pollAttempts >= maxLoginPolls && statusCheck === null) {
    notes.push('Terminó la comprobación automática. Cuando hayas iniciado sesión, pulsa Actualizar estado.');
  }
  if (failed) notes.push(`No se pudo completar el inicio de sesión de ${name}. Pulsa Actualizar estado.`);
  if (state === 'unavailable') notes.push(`Comprueba que la CLI de ${name} esté instalada y actualiza el estado.`);
  if (status && !status.template) notes.push('Falta una plantilla válida en presets/base.prst. Revisa la plantilla y pulsa Actualizar estado.');
  else if (state && state !== 'connected' && !opening && !pending) notes.push('Puedes generar un preset de prueba sin iniciar sesión.');
  if (hasPendingLogin()) notes.push('El chat no está disponible mientras haya un inicio de sesión pendiente.');
  showNote(statusNote, checking ? '' : notes.join(' '));
}

const number = new Intl.NumberFormat('es', { maximumFractionDigits: 2 });
const format = (value: number): string => number.format(value);
const cut = (value: number): string => value === 0 ? 'sin corte' : `${format(value)} Hz`;

function describeFx2({ model, drive, tone, level }: Recipe['fx2']): string {
  if (model === 'Off') return 'Desactivado';
  const driveLabel = model === 'Green Drive' ? 'Ganancia' : model === 'Face Fuzz' ? 'Fuzz' : 'Sustain';
  const toneNote = model === 'Green Drive' || model === 'Big Pie' ? ` · Tono ${format(tone)}` : '';
  return `${model} · ${driveLabel} ${format(drive)}${toneNote} · Nivel ${format(level)}`;
}

function describeFx3({ model, depth, rate, tone }: Recipe['fx3']): string {
  if (model === 'Off') return 'Desactivado';
  const toneNote = model === 'Aozora Chorus' ? ` · Tono ${format(tone)}` : '';
  return `${model} · Profundidad ${format(depth)} · Velocidad ${format(rate)}${toneNote}`;
}

function renderSummary(): void {
  const recipe = candidate?.recipe ?? status?.defaultRecipe;
  recipeSource.hidden = !recipe;
  recipeSource.textContent = candidate ? (candidate.demo ? 'De prueba' : 'Generado') : recipe ? 'Preset base' : '';
  recipeSource.dataset.state = candidate ? 'ready' : 'waiting';
  recipeName.textContent = recipe?.name ?? 'Sin preset';
  if (recipe) {
    const { gain, presence, master, bass, middle, treble } = recipe.amp;
    const { model, mic, lowCutHz, highCutHz } = recipe.cab;
    const { enabled, mix, feedback, timeMs } = recipe.delay;
    fx2.textContent = describeFx2(recipe.fx2);
    amp.textContent = `Ganancia ${format(gain)} · Presencia ${format(presence)} · Máster ${format(master)} · Graves ${format(bass)} · Medios ${format(middle)} · Agudos ${format(treble)}`;
    cab.textContent = `${model} · ${mic} · Pasaaltos: ${cut(lowCutHz)} · Pasabajos: ${cut(highCutHz)}`;
    fx3.textContent = describeFx3(recipe.fx3);
    delay.textContent = enabled ? `${format(timeMs)} ms · Mezcla ${format(mix)} % · Regeneración ${format(feedback)} %` : 'Desactivado';
    reverb.textContent = recipe.reverb ? `Activada · Mezcla ${format(recipe.reverbMix)} %` : 'Desactivada';
  } else {
    for (const block of [fx2, amp, cab, fx3, delay, reverb]) block.textContent = '—';
  }
  download.disabled = !candidate;
  exportNote.dataset.state = '';
  exportNote.textContent = candidate?.filename ?? 'No hay un archivo para descargar.';
}

function reportActivity(text: string, error = false): void {
  activity.dataset.state = error ? 'error' : '';
  activity.textContent = text;
}

function appendMessage(role: 'user' | 'studio', text: string, provider?: Provider): void {
  const message = document.createElement('article');
  message.className = `message message-${role}`;
  const name = document.createElement('div');
  name.className = 'speaker';
  name.textContent = role === 'user' ? 'Tú' : provider ? `Studio · ${providers[provider]}` : 'Studio';
  const copy = document.createElement('p');
  copy.textContent = text;
  message.append(name, copy);
  welcome.hidden = true;
  conversation.append(message);
  conversation.scrollTop = conversation.scrollHeight;
}

function readConnection(value: unknown): Connection {
  if (value !== 'connected' && value !== 'login-required' && value !== 'unavailable') invalidResponse();
  return value;
}

function readProviderFlags(value: unknown): ProviderFlags {
  const { codex, claude } = asObject(value);
  if (typeof codex !== 'boolean' || typeof claude !== 'boolean') invalidResponse();
  return { codex, claude };
}

function resetLoginPoll(): void {
  if (pollTimer !== undefined) window.clearTimeout(pollTimer);
  pollTimer = undefined;
  pollAttempts = 0;
}

function scheduleLoginPoll(): void {
  // An accepted cancellation is not completion; keep checking until the lock actually clears.
  if (pollTimer !== undefined || isBusy() || !hasPendingLogin() || (pollAttempts >= maxLoginPolls && !awaitingCancellation())) return;
  const delayMs = Math.min(2_000 * 2 ** pollAttempts, 10_000);
  pollTimer = window.setTimeout(() => {
    pollTimer = undefined;
    if (hasPendingLogin()) void refreshStatus('poll');
  }, delayMs);
}

async function refreshStatus(check: StatusCheck): Promise<void> {
  if (isBusy()) return;
  if (check === 'manual') resetLoginPoll();
  else if (check === 'poll') pollAttempts++;
  statusCheck = check;
  renderControls();
  if (check !== 'poll') renderStatus();
  try {
    const path = check === 'manual' ? '/api/status?refresh=1' : '/api/status';
    const { codex, claude, template, defaultRecipe, loginPending, loginError } = asObject(await requestJson(path, 15_000));
    if (typeof template !== 'boolean') invalidResponse();
    const previous = status;
    status = { codex: readConnection(codex), claude: readConnection(claude), template, defaultRecipe: readRecipe(defaultRecipe),
      loginPending: readProviderFlags(loginPending), loginError: readProviderFlags(loginError) };
    statusError = '';
    if (!hasPendingLogin()) pollAttempts = 0;
    for (const provider of ['codex', 'claude'] as const) {
      if (status[provider] === 'connected' || status.loginPending[provider]) loginRequestError[provider] = false;
      if (!status.loginPending[provider]) cancelRequestError[provider] = false;
      // A new flow (e.g. started in another tab) is not covered by the previous cancellation.
      if (status.loginPending[provider] && !previous?.loginPending[provider]) cancelAccepted[provider] = false;
    }
  } catch (error) {
    // A transient check must not unlock a pending login or silently stop checking it.
    if (!hasPendingLogin()) status = null;
    statusError = error instanceof Error ? error.message : 'No se pudo consultar el estado del servidor local.';
  } finally {
    statusCheck = null;
    renderStatus();
    renderControls();
    renderSummary();
    scheduleLoginPoll();
  }
}

async function startLogin(): Promise<void> {
  const provider = selectedProvider;
  const state = status?.[provider];
  if (isBusy() || !status || status.loginPending[provider] || (state !== 'login-required' && state !== 'connected')) return;
  loginRequest = { provider, action: 'start' };
  loginRequestError[provider] = false;
  renderControls();
  renderStatus();
  try {
    const body: LoginBody = state === 'connected' ? { provider, reauthenticate: true } : { provider };
    const result = asObject(await requestJson('/api/login', 15_000, body));
    if (result.provider !== provider || result.started !== true) invalidResponse();
    status.loginPending[provider] = true;
    cancelAccepted[provider] = false;
    resetLoginPoll();
  } catch {
    loginRequestError[provider] = true;
  } finally {
    loginRequest = null;
    renderStatus();
    renderControls();
    scheduleLoginPoll();
  }
}

async function requestLoginCancellation(): Promise<void> {
  const provider = selectedProvider;
  if (isBusy() || !status?.loginPending[provider] || cancelAccepted[provider]) return;
  loginRequest = { provider, action: 'cancel' };
  cancelRequestError[provider] = false;
  renderControls();
  renderStatus();
  try {
    const result = asObject(await requestJson('/api/login/cancel', 15_000, { provider }));
    if (result.provider !== provider || result.cancelling !== true) invalidResponse();
    cancelAccepted[provider] = true;
    resetLoginPoll();
  } catch {
    cancelRequestError[provider] = true;
  } finally {
    loginRequest = null;
    renderStatus();
    renderControls();
    scheduleLoginPoll();
  }
}

function clipText(value: string, limit: number): string {
  // Count JS code units like the API, without leaving half of a truncated surrogate pair.
  return value.length <= limit ? value : value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

async function generate(message: string | null): Promise<void> {
  if (isBusy() || !status?.template || (message !== null && (!message || !canChat()))) return;
  const provider = selectedProvider;
  generating = true;
  renderControls();
  reportActivity(message === null ? 'Generando el preset de prueba…' : `Generando preset con ${providers[provider]}…`);
  try {
    if (message === null) {
      const recipe = status.defaultRecipe;
      const { preset } = asObject(await requestJson('/api/preset', 15_000, { recipe }));
      candidate = readCandidate(preset, recipe, true);
    } else {
      const body: ChatBody = { message, provider };
      const context = tone?.context ?? [];
      // Only a field edit overrides the learned profile. Send explicit clears too.
      if (guitarEdited || guitarField.value !== lastGuitarValue) body.guitar = clipText(guitarField.value.trim(), maxGuitarLength);
      if (memory) body.memory = memory;
      if (tone) body.recipe = tone.recipe;
      if (context.length) body.context = context;
      const { recipe, preset, memory: updatedMemory, message: reply } = asObject(await requestJson('/api/chat', 150_000, body));
      if (typeof reply !== 'string' || !reply.trim()) invalidResponse();
      const nextMemory = readMemory(updatedMemory);
      candidate = readCandidate(preset, readRecipe(recipe), false);
      memory = nextMemory;
      guitarField.value = memory.guitar.replace(/[\r\n]+/g, ' ');
      lastGuitarValue = guitarField.value;
      guitarEdited = false;
      tone = { recipe: candidate.recipe, context: [...context, clipText(message, 480)].slice(-4) };
      appendMessage('user', message);
      appendMessage('studio', reply, provider);
      promptField.value = '';
    }
    renderSummary();
    reportActivity(message === null ? 'Preset de prueba disponible para descargar.' : 'Preset disponible para descargar.');
  } catch (error) {
    const text = error instanceof Error ? error.message : 'No se pudo generar el preset.';
    reportActivity(candidate ? `${text} Puedes descargar el preset anterior.` : text, true);
  } finally {
    generating = false;
    renderControls();
    scheduleLoginPoll();
  }
}

providerField.value = selectedProvider;
providerField.addEventListener('change', () => {
  const provider = providerField.value;
  if (provider === 'codex' || provider === 'claude') selectedProvider = provider;
  else providerField.value = selectedProvider;
  renderStatus();
  renderControls();
});
login.addEventListener('click', () => { void startLogin(); });
cancelLogin.addEventListener('click', () => { void requestLoginCancellation(); });
refresh.addEventListener('click', () => { void refreshStatus('manual'); });
newTone.addEventListener('click', () => {
  if (isBusy()) return;
  candidate = null;
  tone = null;
  if (memory) memory = { target: '', guitar: memory.guitar };
  promptField.value = '';
  welcome.hidden = false;
  conversation.replaceChildren(welcome);
  conversation.scrollTop = 0;
  reportActivity('');
  renderSummary();
  renderControls();
});
chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void generate(promptField.value.trim());
});
guitarField.addEventListener('input', () => { guitarEdited = true; });
promptField.addEventListener('input', renderControls);
promptField.addEventListener('keydown', (event) => {
  if (!event.isComposing && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    if (!send.disabled) chatForm.requestSubmit();
  }
});
exampleButtons.forEach((button) => {
  button.addEventListener('click', () => {
    promptField.value = button.dataset.prompt ?? '';
    renderControls();
    promptField.focus();
  });
});
demo.addEventListener('click', () => { void generate(null); });
download.addEventListener('click', () => {
  if (!candidate) return;
  const link = document.createElement('a');
  let url: string | null = null;
  try {
    url = URL.createObjectURL(candidate.blob);
    link.href = url;
    link.download = candidate.filename;
    document.body.append(link);
    link.click();
    exportNote.dataset.state = '';
    exportNote.textContent = candidate.filename;
  } catch {
    exportNote.dataset.state = 'error';
    exportNote.textContent = 'No se pudo iniciar la descarga.';
  } finally {
    link.remove();
    if (url !== null) {
      const downloadUrl = url;
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
    }
  }
});

void refreshStatus('initial');
