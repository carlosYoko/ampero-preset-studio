import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatedPresetSchema, parseGeneratedPreset, type GeneratedPreset, type Recipe } from './preset.ts';
import { recipePrompt, type ToneContext } from './tone-prompt.ts';

export type { ToneContext } from './tone-prompt.ts';
export type CodexStatus = 'connected' | 'login-required' | 'unavailable';
export interface CodexAdapter {
  status(): Promise<CodexStatus>;
  login?(signal?: AbortSignal): Promise<void>;
  generate(message: string, previousRecipe?: Recipe, context?: ToneContext): Promise<GeneratedPreset>;
}

export class CodexError extends Error {
  readonly kind: 'busy' | 'login-required' | 'unavailable' | 'timeout' | 'failed' | 'invalid-recipe';

  constructor(kind: CodexError['kind']) {
    super(kind);
    this.kind = kind;
  }
}

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const statusTimeoutMs = 8_000;
const loginTimeoutMs = 5 * 60_000;
const generationTimeoutMs = 120_000;
const processOutputLimit = 512 * 1024;
const resultFileLimit = 16 * 1024;

// The binaries in the pinned npm package's optional platform dependencies are
// the same ones selected by bin/codex.js. Spawn the native process directly so
// a timeout stops Codex itself, not just its Node wrapper (notably on Windows).
function localCodexBinary(): string | undefined {
  const { platform, arch } = process;
  if ((arch !== 'x64' && arch !== 'arm64') || !['win32', 'linux', 'darwin'].includes(platform)) return;
  const cpu = arch === 'x64' ? 'x86_64' : 'aarch64';
  const target = platform === 'win32' ? 'pc-windows-msvc' : platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl';
  return join(projectRoot, 'node_modules', '@openai', `codex-${platform}-${arch}`, 'vendor', `${cpu}-${target}`, 'bin',
    platform === 'win32' ? 'codex.exe' : 'codex');
}

// Allow only OS, credential-store and desktop/browser-launch variables. In
// particular no OpenAI/Codex API keys, alternate provider URLs or preload options.
const inheritedEnvironment = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'CODEX_HOME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION',
]);
function childEnvironment(scratch: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => inheritedEnvironment.has(key.toUpperCase()))),
    TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  };
}

async function isolated<T>(task: (scratch: string, cwd: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), 'ampero-studio-'));
  try {
    const cwd = join(scratch, 'work');
    await mkdir(cwd);
    return await task(scratch, cwd);
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

function loginAborted(): DOMException {
  return new DOMException('Codex login cancelled.', 'AbortError');
}

function runCodex(binary: string, args: string[], scratch: string, cwd: string, timeoutMs: number,
  { input, captureOutput = false, signal }: { input?: string; captureOutput?: boolean; signal?: AbortSignal } = {}) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    if (signal?.aborted) { reject(loginAborted()); return; }
    const child = spawn(binary, args, { cwd, env: childEnvironment(scratch), shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const outputLimit = input === undefined ? 16 * 1024 : processOutputLimit;
    let size = 0;
    let failure: Error | undefined;
    let stopping = false;
    const stop = (error: Error) => {
      if (stopping) return;
      stopping = true;
      failure ??= error;
      // Do not settle on an abort or on a failed kill: only close releases the
      // adapter lock and allows the scratch directory to be removed.
      try { child.kill('SIGKILL'); } catch { /* The process may already be exiting. */ }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const onAbort = () => stop(loginAborted());
    const timer = setTimeout(() => stop(new CodexError('timeout')), timeoutMs);
    const collect = (chunk: Buffer) => {
      if (failure) return;
      size += chunk.length;
      if (size > outputLimit) stop(new CodexError('failed'));
      else if (captureOutput) chunks.push(chunk);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', () => { failure ??= new CodexError('unavailable'); });
    child.stdin.on('error', () => {}); // On process exit an unfinished pipe can report EPIPE.
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failure) reject(failure);
      else resolve({ code, output: Buffer.concat(chunks).toString('utf8') });
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else child.stdin.end(input);
  });
}

// Use the same CLI-owned auth backend in all invocations. `auto` supports
// the usual local file and OS credential store without reading either here.
// A ChatGPT login identifies the session; OpenAI determines its Codex access
// and usage limits. The app does not check for or require a paid plan.
const authArgs = ['-c', 'cli_auth_credentials_store="auto"'];

async function loginStatus(binary: string, scratch: string, cwd: string): Promise<CodexStatus> {
  const { code, output } = await runCodex(binary, [...authArgs, 'login', 'status'], scratch, cwd, statusTimeoutMs,
    { captureOutput: true });
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  if (code === 0 && lines.includes('Logged in using ChatGPT')) return 'connected';
  if (code === 0 || (code === 1 && lines.includes('Not logged in'))) return 'login-required';
  return 'unavailable';
}

async function readResult(path: string): Promise<GeneratedPreset> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size === 0 || info.size > resultFileLimit) throw new Error();
    const file = await open(path, 'r');
    try {
      const bytes = Buffer.alloc(resultFileLimit + 1);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > resultFileLimit) throw new Error();
      return parseGeneratedPreset(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total))));
    } finally {
      await file.close();
    }
  } catch {
    throw new CodexError('invalid-recipe');
  }
}

export function createCodexAdapter(): CodexAdapter {
  const binary = localCodexBinary();
  let checking: Promise<CodexStatus> | undefined;
  let generating = false;
  let loggingIn = false;
  let lastStatus: CodexStatus = 'unavailable';

  return {
    async status() {
      if (!binary) return 'unavailable';
      if (checking) return checking;
      if (generating || loggingIn) return lastStatus;
      checking = isolated((scratch, cwd) => loginStatus(binary, scratch, cwd)).catch(() => 'unavailable');
      try {
        lastStatus = await checking;
        return lastStatus;
      } finally {
        checking = undefined;
      }
    },
    async login(signal) {
      if (signal?.aborted) throw loginAborted();
      if (!binary) throw new CodexError('unavailable');
      if (generating || loggingIn) throw new CodexError('busy');
      loggingIn = true;
      try {
        await checking;
        if (signal?.aborted) throw loginAborted();
        await isolated(async (scratch, cwd) => {
          // The official CLI owns browser launch and the callback. Consume and
          // bound its output, but do not retain authorization URLs or messages.
          const { code } = await runCodex(binary, [...authArgs, 'login'], scratch, cwd, loginTimeoutMs, { signal });
          if (code !== 0) throw new CodexError('failed');
        });
      } catch (error) {
        if (signal?.aborted) throw loginAborted();
        throw error instanceof CodexError ? error : new CodexError('unavailable');
      } finally {
        loggingIn = false;
      }
    },
    async generate(message, previousRecipe, context) {
      if (!binary) throw new CodexError('unavailable');
      if (generating || loggingIn) throw new CodexError('busy');
      generating = true;
      try {
        await checking;
        return await isolated(async (scratch, cwd) => {
          lastStatus = await loginStatus(binary, scratch, cwd);
          if (lastStatus !== 'connected') throw new CodexError(lastStatus);
          const schema = join(scratch, 'preset.schema.json');
          const result = join(scratch, 'last-message.json');
          await writeFile(schema, JSON.stringify(generatedPresetSchema), { flag: 'wx', mode: 0o600 });

          // These switches and config keys are supported by Codex CLI 0.179.0.
          // Ignore user/project rules, retain CODEX_HOME for ChatGPT auth, and
          // disable tools that could access files, contact services, or act outside the preset response.
          const args = ['exec', ...authArgs, '--ignore-user-config', '--ignore-rules', '--ephemeral',
            '--skip-git-repo-check', '--sandbox', 'read-only', '--no-subagents', '--color', 'never',
            '-c', 'approval_policy="never"', '-c', 'project_root_markers=[]', '-c', 'project_doc_max_bytes=0',
            '-c', 'model_provider="openai"', '-c', 'mcp_servers={}', '-c', 'mcp_oauth_credentials_store="disabled"',
            '-c', 'web_search="disabled"', '-c', 'tools.experimental_request_user_input.enabled=false',
            '-c', 'tools.update_plan.enabled=false', '-c', 'features.goals=false',
            '-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false', '-c', 'features.shell_snapshot=false',
            '-c', 'features.plugins=false', '-c', 'features.apps=false', '-c', 'features.hooks=false',
            '-c', 'features.browser_use=false', '-c', 'features.computer_use=false',
            '-c', 'features.view_image=false', '-c', 'features.image_generation=false',
            '-c', 'features.multi_agent_v2=false', '-c', 'features.memories=false',
            '-c', `sqlite_home=${JSON.stringify(scratch)}`, '-c', `log_dir=${JSON.stringify(scratch)}`,
            '--output-schema', schema, '--output-last-message', result, '-'];
          const prompt = recipePrompt(message, previousRecipe, context);
          const { code } = await runCodex(binary, args, scratch, cwd, generationTimeoutMs, { input: prompt });
          if (code !== 0) throw new CodexError('failed');
          return await readResult(result);
        });
      } catch (error) {
        throw error instanceof CodexError ? error : new CodexError('unavailable');
      } finally {
        generating = false;
      }
    },
  };
}

async function runAuthCommand(args: string[]): Promise<number> {
  const [command] = args;
  if (args.length !== 1 || (command !== 'login' && command !== 'status')) {
    console.error('Uso: node src/codex.ts <login|status>');
    return 2;
  }
  const binary = localCodexBinary();
  if (binary) {
    try {
      return await isolated(async (scratch, cwd) => {
        if (command === 'login') {
          // Native ChatGPT login opens a browser and owns the terminal and credentials.
          return await new Promise<number>((resolve, reject) => {
            const child = spawn(binary, [...authArgs, 'login'], {
              cwd, env: childEnvironment(scratch), shell: false, windowsHide: true, stdio: 'inherit',
            });
            child.once('error', reject);
            child.once('close', (code) => resolve(code ?? 1));
          });
        }
        const status = await loginStatus(binary, scratch, cwd);
        if (status === 'connected') {
          console.log('Codex está conectado a ChatGPT.');
          return 0;
        }
        if (status === 'login-required') {
          console.error('No hay una sesión de ChatGPT en Codex. Ejecuta npm run codex:login.');
          return 1;
        }
        throw new CodexError(status);
      });
    } catch { /* Do not print raw process or filesystem errors. */ }
  }
  console.error('La CLI local de Codex no está disponible.');
  return 1;
}

if (import.meta.main) {
  process.exitCode = await runAuthCommand(process.argv.slice(2));
}
