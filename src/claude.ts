import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { lstat, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexError, type CodexAdapter, type CodexStatus } from './codex.ts';
import { generatedPresetSchema, parseGeneratedPreset } from './preset.ts';
import { recipePrompt } from './tone-prompt.ts';

// The pinned npm package installs its platform-native executable at this path
// on every OS (including Unix). Never fall back to a PATH binary or JS shim.
const binary = fileURLToPath(new URL('../node_modules/@anthropic-ai/claude-code/bin/claude.exe', import.meta.url));
const profileEnvironment = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION', 'TERM',
]);

function childEnvironment(scratch: string): NodeJS.ProcessEnv {
  return {
    // No API keys, OAuth-token injection, CLAUDE_CONFIG_DIR, custom provider,
    // shell/browser commands, or network/runtime overrides from the parent.
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => profileEnvironment.has(key.toUpperCase()))),
    TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_ARTIFACT: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  };
}

async function isolated<T>(task: (scratch: string) => Promise<T>): Promise<T> {
  try {
    // A missing optional platform package can leave a tiny non-native stub.
    const info = await stat(binary);
    if (!info.isFile() || info.size < 4096) throw new CodexError('unavailable');
    const scratch = await mkdtemp(join(tmpdir(), 'ampero-claude-'));
    try {
      return await task(scratch);
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  } catch (error) {
    throw error instanceof CodexError ? error : new CodexError('unavailable');
  }
}

// https://code.claude.com/docs/en/managed-mcp#deploy-managed-mcp-json
// The standalone file has exclusive control; per-run MCP flags cannot replace
// it. Check the directory entry only, including links, without reading policy.
const managedMcpPaths: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '/Library/Application Support/ClaudeCode/managed-mcp.json',
  linux: '/etc/claude-code/managed-mcp.json', // Also the documented WSL path.
  // The legacy ProgramData managed-directory fallback was removed in v2.1.75.
  win32: 'C:\\Program Files\\ClaudeCode\\managed-mcp.json',
};

async function ensureNoManagedMcpConfig(): Promise<void> {
  const path = managedMcpPaths[process.platform];
  if (!path) throw new CodexError('unavailable');
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  // Fail closed on both a present entry and uncertainty (e.g. EACCES).
  throw new CodexError('unavailable');
}

function checkLoginAbort(signal?: AbortSignal): void {
  // Do not surface the caller's abort reason or any OAuth details.
  if (signal?.aborted) throw new CodexError('failed');
}

async function waitForStatusCheck(checking?: Promise<CodexStatus>, signal?: AbortSignal): Promise<void> {
  if (!checking || !signal) {
    await checking;
    return;
  }
  let listener: Disposable | undefined;
  try {
    await Promise.race([checking, new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => reject(new CodexError('failed')));
    })]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

const processLimits = {
  status: { timeoutMs: 8_000, outputBytes: 16 * 1024 },
  generate: { timeoutMs: 120_000, outputBytes: 512 * 1024 },
  login: { timeoutMs: 180_000, outputBytes: 16 * 1024 },
  terminal: { timeoutMs: 180_000, outputBytes: 0 },
};
// --bare disables subscription auth. Safe/restricted modes keep the CLI's
// account store but skip normal user/project customizations. They are not
// an OS sandbox: managed hooks (including force-enabled plugin hooks), mods
// and other admin policy can still apply and must be trusted.
const profileArgs = ['--safe-mode', '--restricted', '--setting-sources', ''];
const authLoginArgs = [...profileArgs, 'auth', 'login', '--claudeai'];
const authStatusArgs = [...profileArgs, 'auth', 'status', '--json'];

function runClaude(mode: keyof typeof processLimits, args: string[], scratch: string,
  { prompt, signal }: { prompt?: string; signal?: AbortSignal } = {}) {
  return new Promise<{ code: number | null; stdout: Buffer }>((resolve, reject) => {
    checkLoginAbort(signal);
    const terminal = mode === 'terminal';
    const { timeoutMs, outputBytes } = processLimits[mode];
    const child = spawn(binary, args, {
      cwd: scratch, env: childEnvironment(scratch), shell: false, windowsHide: !terminal,
      stdio: terminal ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: CodexError | undefined;
    const stop = (error: CodexError) => {
      if (failure) return;
      failure = error;
      try { child.kill('SIGKILL'); } catch { /* Still wait for the child's close. */ }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const timer = setTimeout(() => stop(new CodexError('timeout')), timeoutMs);
    const collect = (chunk: Buffer, retain: boolean) => {
      if (failure) return;
      size += chunk.length;
      if (size > outputBytes) stop(new CodexError('failed'));
      else if (retain) chunks.push(chunk);
    };
    child.stdout?.on('data', (chunk: Buffer) => collect(chunk, mode !== 'login'));
    child.stderr?.on('data', (chunk: Buffer) => collect(chunk, false));
    child.on('error', () => { failure ??= new CodexError('unavailable'); });
    child.stdin?.on('error', () => {}); // A process exiting while stdin is written can report EPIPE.
    const abort = signal && addAbortListener(signal, () => stop(new CodexError('failed')));
    child.once('close', (code) => {
      clearTimeout(timer);
      abort?.[Symbol.dispose]();
      if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(chunks) });
    });
    if (signal?.aborted) stop(new CodexError('failed'));
    // Keep the browser flow's stdin open without sending any credentials or
    // input. Only the explicit terminal command supports manual code entry.
    if (mode !== 'login') child.stdin?.end(prompt);
  });
}

function jsonObject(bytes: Buffer): Record<string, unknown> {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

const subscriptionPlans = new Set<unknown>(['pro', 'max', 'ultra', 'team', 'enterprise']);

async function loginStatus(scratch: string, signal?: AbortSignal): Promise<CodexStatus> {
  const { code, stdout } = await runClaude('status', authStatusArgs, scratch, { signal });
  try {
    const { loggedIn, authMethod, apiProvider, subscriptionType } = jsonObject(stdout);
    if (code === 1 && loggedIn === false) return 'login-required';
    if (code !== 0 || loggedIn !== true) return 'unavailable';
    // fail closed: firstParty by itself includes Console/API authentication.
    return authMethod === 'claude.ai' && apiProvider === 'firstParty' && subscriptionPlans.has(subscriptionType)
      ? 'connected' : 'login-required';
  } catch {
    return 'unavailable';
  }
}

// Anthropic's structured output grammar doesn't accept numeric ranges,
// multipleOf or string lengths. Retain them as descriptions on the wire;
// parseGeneratedPreset still enforces the full, shared schema locally.
const schemaHints = new Map([
  ['minimum', 'Minimum'], ['maximum', 'Maximum'], ['multipleOf', 'Multiple of'],
  ['minLength', 'Minimum length'], ['maxLength', 'Maximum length'],
]);
const claudeSchema = JSON.stringify(generatedPresetSchema, (_key, value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'type')) return value;
  const supported: Record<string, unknown> = {};
  const hints: string[] = [];
  for (const [key, field] of Object.entries(value)) {
    const hint = schemaHints.get(key);
    if (hint) hints.push(`${hint}: ${field}.`);
    else supported[key] = field;
  }
  if (hints.length) supported.description = [supported.description, ...hints].filter(Boolean).join(' ');
  return supported;
});

const generationArgs = [
  ...profileArgs, '--print', '--tools', '', '--disable-slash-commands', '--no-chrome',
  // 2.1.353: strict mode skips configured servers (including managedMcpServers
  // settings) and rejects a conflicting managed file at startup. Built-in MCP
  // is separate, so also deny all MCP tools; a deny is not a connection ban.
  // https://code.claude.com/docs/en/cli-reference#cli-flags
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disallowedTools', 'mcp__*', '--no-session-persistence',
  '--settings', '{"disableAllHooks":true}', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
  '--system-prompt', 'Design Ampero Mini guitar presets only, following the tone-design instructions and output schema. Do not use tools.',
  '--output-format', 'json', '--json-schema', claudeSchema,
];

async function signIn(scratch: string, interactive = false, signal?: AbortSignal): Promise<CodexStatus> {
  const { code } = await runClaude(interactive ? 'terminal' : 'login', authLoginArgs, scratch, { signal });
  if (code !== 0) throw new CodexError('failed');
  return await loginStatus(scratch, signal);
}

interface ClaudeAdapter extends CodexAdapter {
  login(signal?: AbortSignal): Promise<void>;
}

export function createClaudeAdapter(): ClaudeAdapter {
  let checking: Promise<CodexStatus> | undefined;
  let active: 'login' | 'generate' | undefined;
  let lastStatus: CodexStatus = 'unavailable';

  return {
    async status() {
      if (active) return lastStatus;
      if (checking) return checking;
      checking = isolated(loginStatus).catch(() => 'unavailable');
      try {
        lastStatus = await checking;
        return lastStatus;
      } finally {
        checking = undefined;
      }
    },
    async login(signal) {
      if (active) throw new CodexError('busy');
      checkLoginAbort(signal);
      active = 'login';
      try {
        await waitForStatusCheck(checking, signal);
        checkLoginAbort(signal);
        lastStatus = 'unavailable';
        const status = await isolated((scratch) => signIn(scratch, false, signal));
        checkLoginAbort(signal);
        lastStatus = status;
        if (status !== 'connected') throw new CodexError(status);
      } finally {
        active = undefined;
      }
    },
    async generate(message, previousRecipe, context) {
      if (active) throw new CodexError('busy');
      active = 'generate';
      try {
        await checking;
        lastStatus = 'unavailable';
        return await isolated(async (scratch) => {
          await ensureNoManagedMcpConfig();
          lastStatus = await loginStatus(scratch);
          if (lastStatus !== 'connected') throw new CodexError(lastStatus);
          const { code, stdout } = await runClaude('generate', generationArgs, scratch, {
            prompt: recipePrompt(message, previousRecipe, context),
          });
          if (code !== 0) throw new CodexError('failed');
          let result: Record<string, unknown>;
          try {
            result = jsonObject(stdout);
          } catch {
            throw new CodexError('invalid-recipe');
          }
          if (result.is_error === true) throw new CodexError('failed');
          if (result.type !== 'result' || result.subtype !== 'success' || result.is_error !== false) {
            throw new CodexError('invalid-recipe');
          }
          try {
            return parseGeneratedPreset(result.structured_output);
          } catch {
            throw new CodexError('invalid-recipe');
          }
        });
      } finally {
        active = undefined;
      }
    },
  };
}

async function runAuthCommand(args: string[]): Promise<number> {
  const [command] = args;
  if (args.length !== 1 || (command !== 'login' && command !== 'status')) {
    console.error('Uso: node src/claude.ts <login|status>');
    return 2;
  }
  try {
    const status = await isolated(command === 'login' ? (scratch) => signIn(scratch, true) : loginStatus);
    if (status === 'connected') {
      console.log('Claude Code está conectado a una suscripción de Claude.');
      return 0;
    }
    if (status === 'login-required') {
      console.error('No hay una sesión de suscripción en Claude Code. Ejecuta node src/claude.ts login.');
      return 1;
    }
  } catch { /* No raw subprocess or filesystem errors. */ }
  console.error('No se pudo completar la comprobación o el inicio de sesión en Claude Code.');
  return 1;
}

if (import.meta.main) {
  process.exitCode = await runAuthCommand(process.argv.slice(2));
}
