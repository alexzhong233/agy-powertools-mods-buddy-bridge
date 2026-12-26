/**
 * @author zhongzhaorui
 *
 * OpenCode CLI bridge: binary detection, `opencode models` catalog, and
 * `opencode run --format json` execution translated into Powertools NDJSON events.
 * Strictly Node.js built-ins only.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, posix, resolve, win32 } from 'node:path';

import { checkSafetyGuard } from './safety-guard.mjs';

export const OPENCODE_DEFAULT_MODEL = 'opencode/default';
export const OPENCODE_PROBE_TIMEOUT_MS = 6_000;
export const OPENCODE_MODELS_TIMEOUT_MS = 8_000;
export const OPENCODE_SHUTDOWN_GRACE_MS = 300;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const SEMVER_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const MAX_STDOUT_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 4_000;

const TOOL_NAME_MAP = Object.freeze({
  bash: 'run_command',
  shell: 'run_command',
  exec: 'run_command',
  read: 'read_file',
  read_file: 'read_file',
  write: 'write_file',
  write_file: 'write_file',
  edit: 'edit_file',
  edit_file: 'edit_file',
  apply_patch: 'edit_file',
  patch: 'edit_file',
  grep: 'search_files',
  search: 'search_files',
  glob: 'glob_files',
  list: 'list_files',
  web_fetch: 'web_fetch',
  webfetch: 'web_fetch'
});

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function cleanString(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function parseVersion(raw) {
  const text = String(raw || '').trim();
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  if (!firstLine) return '';
  const match = SEMVER_RE.exec(firstLine);
  return match ? match[0] : firstLine.slice(0, 120);
}

function sanitizeStderr(value) {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, MAX_STDERR_CHARS);
}

export function buildOpencodeEnv(baseEnv = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }
  out.NO_COLOR = '1';
  return out;
}

function safeIsFile(filePath, { executable = false } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (executable) accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isWindowsBatchShim(binPath, platform = process.platform) {
  return platform === 'win32' && typeof binPath === 'string' && /\.(?:cmd|bat)$/i.test(binPath.trim());
}

function isWindowsPowerShellShim(binPath, platform = process.platform) {
  return platform === 'win32' && typeof binPath === 'string' && /\.ps1$/i.test(binPath.trim());
}

export function buildSpawnCommand(cmd, args, { platform = process.platform, env = process.env } = {}) {
  if (isWindowsPowerShellShim(cmd, platform)) {
    const ps = cleanString(env?.POWERSHELL_BIN) || 'powershell.exe';
    return {
      command: ps,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', cmd, ...(args || [])],
      shell: false
    };
  }
  if (!isWindowsBatchShim(cmd, platform)) {
    return { command: cmd, args, shell: false };
  }
  const comspec = cleanString(env?.ComSpec) || cleanString(env?.COMSPEC) || 'cmd.exe';
  const quoteCmdArg = value => {
    const str = String(value ?? '');
    if (!str) return '""';
    if (!/[\s"&|<>^()]/.test(str)) return str;
    return `"${str.replace(/"/g, '""')}"`;
  };
  const commandLine = [quoteCmdArg(cmd), ...(args || []).map(quoteCmdArg)].join(' ');
  return { command: comspec, args: ['/d', '/s', '/c', `"${commandLine}"`], shell: false, windowsVerbatimArguments: true };
}

function execCapture(cmd, args, { env = process.env, cwd, platform = process.platform, timeoutMs = OPENCODE_PROBE_TIMEOUT_MS, maxBytes = 512 * 1024, spawnFn = spawn } = {}) {
  return new Promise(resolvePromise => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killTimer = null;
    let child;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise(result);
    };

    try {
      const launch = buildSpawnCommand(cmd, args, { platform, env });
      child = spawnFn(launch.command, launch.args, {
        ...(cwd ? { cwd } : {}),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: launch.shell,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      });
    } catch (error) {
      finish({ ok: false, exitCode: -1, stdout: '', stderr: '', error: error?.message || String(error) });
      return;
    }

    const terminate = () => {
      if (!child || child.killed || child.exitCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, OPENCODE_SHUTDOWN_GRACE_MS);
        killTimer.unref?.();
      }
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(terminate, timeoutMs);
      timer.unref?.();
    }

    if (child.stdout) {
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', chunk => {
        if (stdout.length < maxBytes) stdout += String(chunk).slice(0, maxBytes - stdout.length);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', chunk => {
        if (stderr.length < MAX_STDERR_CHARS) stderr += String(chunk).slice(0, MAX_STDERR_CHARS - stderr.length);
      });
    }
    child.once('error', error => {
      finish({ ok: false, exitCode: -1, stdout, stderr, error: error?.message || String(error) });
    });
    child.once('close', code => {
      const exitCode = typeof code === 'number' ? code : -1;
      finish({ ok: exitCode === 0, exitCode, stdout, stderr });
    });
  });
}

function readEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[key] === 'string' && env[key].trim()) return env[key].trim();
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return '';
}

function splitPathEntries(env, platform) {
  const pathValue = platform === 'win32'
    ? readEnvCaseInsensitive(env, 'PATH')
    : (env?.PATH || '');
  return String(pathValue)
    .split(platform === 'win32' ? ';' : ':')
    .map(entry => entry.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
}

function pathExists(filePath, existsFn) {
  try {
    return existsFn(filePath);
  } catch {
    return false;
  }
}

export async function detectOpencodeBinary({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  existsFn = existsSync,
  execFn,
  spawnFn = spawn,
  probeTimeoutMs = OPENCODE_PROBE_TIMEOUT_MS,
  now = () => Date.now()
} = {}) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (binPath, source, fromPath, checkExists = true) => {
    if (typeof binPath !== 'string' || !binPath.trim()) return;
    const cleaned = binPath.trim();
    const key = `${platform === 'win32' ? cleaned.toLowerCase() : cleaned}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ path: cleaned, source, fromPath, checkExists });
  };

  const envBin = cleanString(env?.OPENCODE_BIN);
  if (envBin) addCandidate(envBin, 'opencode-env', false, false);

  const runCmd = (cmd, args) => (typeof execFn === 'function'
    ? execFn(cmd, args, { env: buildOpencodeEnv(env), platform, timeoutMs: probeTimeoutMs, spawnFn })
    : execCapture(cmd, args, { env: buildOpencodeEnv(env), platform, timeoutMs: probeTimeoutMs, spawnFn }));

  if (platform === 'win32') {
    const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot') || readEnvCaseInsensitive(env, 'WINDIR') || 'C:\\Windows';
    let whereRes = await runCmd('where.exe', ['opencode']);
    if (!whereRes?.ok && !whereRes?.stdout) {
      const absWhere = win32.join(systemRoot, 'System32', 'where.exe');
      if (pathExists(absWhere, existsFn) || execFn) {
        whereRes = await runCmd(absWhere, ['opencode']);
      }
    }
    if (whereRes?.ok && whereRes.stdout) {
      const lines = String(whereRes.stdout)
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      lines.sort((a, b) => {
        const rank = p => (
          /\.(?:exe|com)$/i.test(p) ? 0
            : (/\.(?:cmd|bat)$/i.test(p) ? 1 : (/\.ps1$/i.test(p) ? 2 : 3))
        );
        return rank(a) - rank(b);
      });
      for (const line of lines) {
        if (/\.(?:exe|com|cmd|bat|ps1)$/i.test(line)) {
          addCandidate(line, 'opencode-cli', true, false);
        } else {
          const dir = line.includes('\\') ? win32.dirname(line) : dirname(line);
          addCandidate(win32.join(dir, 'opencode.exe'), 'opencode-cli', true, true);
          addCandidate(win32.join(dir, 'opencode.cmd'), 'opencode-cli', true, true);
          addCandidate(win32.join(dir, 'opencode.bat'), 'opencode-cli', true, true);
          addCandidate(win32.join(dir, 'opencode.ps1'), 'opencode-cli', true, true);
        }
      }
    }
  }

  for (const dir of splitPathEntries(env, platform)) {
    if (platform === 'win32') {
      addCandidate(win32.join(dir, 'opencode.exe'), 'opencode-cli', true, true);
      addCandidate(win32.join(dir, 'opencode.cmd'), 'opencode-cli', true, true);
      addCandidate(win32.join(dir, 'opencode.bat'), 'opencode-cli', true, true);
      addCandidate(win32.join(dir, 'opencode.ps1'), 'opencode-cli', true, true);
    } else {
      addCandidate(posix.join(dir, 'opencode'), 'opencode-cli', true, true);
    }
  }

  const rawHome = cleanString(home) || homedir();
  const homeDir = platform === 'win32' ? rawHome : resolve(rawHome);
  if (platform === 'win32') {
    const userProfile = readEnvCaseInsensitive(env, 'USERPROFILE');
    const homeRoots = [...new Set([homeDir, userProfile].filter(Boolean))];
    const appData = readEnvCaseInsensitive(env, 'APPDATA') || win32.join(homeRoots[0], 'AppData', 'Roaming');
    const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA') || win32.join(homeRoots[0], 'AppData', 'Local');
    const programData = readEnvCaseInsensitive(env, 'ProgramData') || 'C:\\ProgramData';
    const programFiles = readEnvCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files';
    const winDirs = [
      ...homeRoots.flatMap(root => [
        win32.join(root, '.opencode', 'bin'),
        win32.join(root, '.bun', 'bin'),
        win32.join(root, 'scoop', 'shims'),
        win32.join(root, 'scoop', 'apps', 'opencode', 'current'),
        win32.join(root, '.local', 'bin')
      ]),
      win32.join(appData, 'npm'),
      win32.join(localAppData, 'pnpm'),
      win32.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      win32.join(localAppData, 'Programs', 'opencode'),
      win32.join(localAppData, 'opencode'),
      win32.join(programFiles, 'opencode'),
      win32.join(programData, 'opencode'),
      win32.join(programData, 'chocolatey', 'bin')
    ];
    for (const dir of winDirs) {
      addCandidate(win32.join(dir, 'opencode.exe'), 'opencode-cli', false, true);
      addCandidate(win32.join(dir, 'opencode.cmd'), 'opencode-cli', false, true);
      addCandidate(win32.join(dir, 'opencode.bat'), 'opencode-cli', false, true);
      addCandidate(win32.join(dir, 'opencode.ps1'), 'opencode-cli', false, true);
    }
    addCandidate(win32.join(appData, 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'), 'opencode-cli', false, true);
    addCandidate(win32.join(appData, 'npm', 'node_modules', 'opencode-ai', 'node_modules', 'opencode-windows-x64', 'bin', 'opencode.exe'), 'opencode-cli', false, true);
    addCandidate(win32.join(appData, 'npm', 'node_modules', 'opencode-ai', 'node_modules', 'opencode-windows-x64-baseline', 'bin', 'opencode.exe'), 'opencode-cli', false, true);
  } else {
    addCandidate(posix.join(homeDir, '.opencode', 'bin', 'opencode'), 'opencode-cli', false, true);
    addCandidate(posix.join(homeDir, '.bun', 'bin', 'opencode'), 'opencode-cli', false, true);
    addCandidate(posix.join(homeDir, '.local', 'bin', 'opencode'), 'opencode-cli', false, true);
    if (platform === 'darwin') {
      addCandidate('/opt/homebrew/bin/opencode', 'opencode-cli', false, true);
    }
    addCandidate('/usr/local/bin/opencode', 'opencode-cli', false, true);
  }

  const useCustomExists = existsFn !== existsSync;
  let lastError = '';
  for (const candidate of candidates) {
    if (candidate.checkExists && !pathExists(candidate.path, existsFn)) continue;
    if (candidate.checkExists && !useCustomExists && !safeIsFile(candidate.path, { executable: platform !== 'win32' })) continue;
    const run = await runCmd(candidate.path, ['--version']);
    if (run?.ok === true && run.exitCode === 0) {
      return {
        available: true,
        path: candidate.path,
        version: parseVersion(run.stdout || run.stderr),
        source: candidate.source,
        fromPath: candidate.fromPath,
        probedAt: now()
      };
    }
    if (run?.error || run?.stderr) {
      lastError = sanitizeStderr(`${candidate.path}: ${run.error || run.stderr}`);
    }
  }

  return {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false,
    probedAt: now(),
    ...(lastError ? { error: lastError } : {})
  };
}

/** Normalize an OpenCode model line into `opencode/<provider/model>` (<=160 chars, no `::`). */
export function normalizeOpencodeModel(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.replace(CONTROL_CHARS_RE, ' ').trim();
  if (!value) return '';
  value = value.split(/\s+/)[0];
  if (value.startsWith('opencode/')) value = value.slice('opencode/'.length);
  value = value.replace(/::+/g, '/').replace(/^\/+|\/+$/g, '');
  if (!value || value === 'default' || value.startsWith('-')) return '';
  const prefix = 'opencode/';
  const maxBody = 160 - prefix.length;
  if (value.length > maxBody) value = value.slice(0, maxBody);
  return `${prefix}${value}`;
}

export function stripOpencodeModelPrefix(model) {
  const raw = cleanString(model);
  if (!raw) return '';
  let value = raw.startsWith('opencode/') ? raw.slice('opencode/'.length) : raw;
  value = value.trim();
  if (!value || value === 'opencode' || value === 'default') return '';
  return value;
}

export function isValidOpencodeSessionId(sessionId) {
  return typeof sessionId === 'string'
    && SAFE_SESSION_ID_RE.test(sessionId.trim())
    && !CONTROL_CHARS_RE.test(sessionId);
}

export async function listOpencodeModels({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  binPath = '',
  force = false,
  existsFn = existsSync,
  execFn,
  spawnFn = spawn,
  probeTimeoutMs = OPENCODE_PROBE_TIMEOUT_MS,
  modelTimeoutMs = OPENCODE_MODELS_TIMEOUT_MS
} = {}) {
  let detected;
  if (cleanString(binPath)) {
    detected = { available: true, path: cleanString(binPath), version: '', source: 'provided', fromPath: false };
  } else {
    detected = await detectOpencodeBinary({ home, env, platform, existsFn, execFn, spawnFn, probeTimeoutMs });
  }
  if (!detected?.available || !detected.path) {
    return {
      available: false,
      path: '',
      version: '',
      source: '',
      fromPath: false,
      defaultModel: '',
      models: []
    };
  }

  const defaultEntry = {
    model: OPENCODE_DEFAULT_MODEL,
    displayName: 'OpenCode (default)',
    description: '',
    supportedEfforts: [],
    defaultEffort: ''
  };
  const models = [defaultEntry];
  const seen = new Set([OPENCODE_DEFAULT_MODEL]);

  let run;
  if (typeof execFn === 'function') {
    run = await execFn(detected.path, ['models'], { env: buildOpencodeEnv(env), platform, timeoutMs: modelTimeoutMs, spawnFn });
  } else {
    run = await execCapture(detected.path, ['models'], { env: buildOpencodeEnv(env), platform, timeoutMs: modelTimeoutMs, spawnFn });
  }

  const lines = run?.ok ? String(run.stdout || '').split(/\r?\n/) : [];
  for (const line of lines) {
    const normalized = normalizeOpencodeModel(line);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    models.push({
      model: normalized,
      displayName: normalized.slice('opencode/'.length),
      description: '',
      supportedEfforts: [],
      defaultEffort: ''
    });
  }

  return {
    available: true,
    path: detected.path,
    version: cleanString(detected.version),
    source: cleanString(detected.source, 'opencode-cli'),
    fromPath: Boolean(detected.fromPath),
    catalogSource: run?.ok ? 'cli-models' : '',
    ...(run?.ok ? {} : { error: sanitizeStderr(run?.stderr || run?.error || 'opencode models failed') }),
    defaultModel: OPENCODE_DEFAULT_MODEL,
    models
  };
}

export function buildOpencodeExecArgs({
  prompt = '',
  systemPrompt = '',
  cwd = '',
  permission = 'read-only',
  model = '',
  sessionId = '',
  ephemeral = false
} = {}) {
  const args = ['run', '--format', 'json'];
  const normalizedPermission = cleanString(permission, 'read-only');
  if (normalizedPermission === 'workspace-exec' || normalizedPermission === 'full-access') {
    args.push('--auto');
  }
  const cleanSession = cleanString(sessionId);
  if (cleanSession && !ephemeral) args.push('--session', cleanSession);
  const modelBody = stripOpencodeModelPrefix(model);
  if (modelBody) args.push('--model', modelBody);
  const fullPrompt = cleanString(systemPrompt)
    ? `${cleanString(systemPrompt)}\n\n${String(prompt ?? '')}`
    : String(prompt ?? '');
  args.push(fullPrompt);
  return args;
}

function appendDelta(previous, next) {
  const before = typeof previous === 'string' ? previous : '';
  const after = typeof next === 'string' ? next : '';
  if (!after || after === before) return '';
  if (after.startsWith(before)) return after.slice(before.length);
  return after;
}

function normalizeToolName(rawName) {
  const name = cleanString(rawName, 'tool') || 'tool';
  return TOOL_NAME_MAP[name.toLowerCase()] || name;
}

function toolPathFromInput(input = {}) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['filePath', 'file_path', 'path', 'target_file', 'notebook_path', 'directory']) {
    if (typeof input[key] === 'string' && input[key].trim()) return input[key].trim();
  }
  return '';
}

function normalizeUsageFrom(tokens = {}) {
  if (!tokens || typeof tokens !== 'object') return null;
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  const input = Math.max(0, Math.floor(Number(tokens.input ?? tokens.inputTokens ?? tokens.input_tokens ?? 0) || 0));
  const output = Math.max(0, Math.floor(Number(tokens.output ?? tokens.outputTokens ?? tokens.output_tokens ?? 0) || 0));
  const reasoning = Math.max(0, Math.floor(Number(tokens.reasoning ?? 0) || 0));
  const cached = Math.max(0, Math.floor(Number(
    cache.read ?? tokens.cachedInputTokens ?? tokens.cached_input_tokens ?? tokens.cacheRead ?? 0
  ) || 0));
  if (!input && !output && !reasoning && !cached) return null;
  return {
    inputTokens: input,
    outputTokens: output + reasoning,
    cachedInputTokens: Math.min(input || cached, cached),
    totalTokens: input + output + reasoning
  };
}

/**
 * Run `opencode run --format json` and translate its JSON stream into Powertools NDJSON events.
 * Guarantees an explicit `error` event on safety denial, spawn failure, non-zero exit, timeout or abort.
 */
export async function runOpencodeExec({
  binPath = '',
  fromPath = false,
  prompt,
  systemPrompt = '',
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  sessionId = '',
  ephemeral = false,
  timeoutMs = 1_800_000,
  idleTimeoutMs = 900_000,
  signal,
  onEvent,
  emit,
  onStepUpdate,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  existsFn = existsSync,
  detectFn,
  now = () => Date.now()
} = {}) {
  const eventSink = typeof emit === 'function' ? emit : (typeof onEvent === 'function' ? onEvent : null);
  let terminal = false;
  let initialized = false;
  let lastPhase = '';
  let resolvedSessionId = cleanString(sessionId);
  let resolvedModel = cleanString(model);
  let answerText = '';
  let lastUsageKey = '';
  const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
  const textStates = new Map();
  const thinkingStates = new Map();
  const toolStates = new Map();
  const stepStates = [];

  const writeEvent = (event, force = false) => {
    if (terminal && !force) return;
    try {
      eventSink?.(event);
    } catch {
      // Ignore a broken stdout during event emission.
    }
    if (typeof onStepUpdate === 'function') {
      try {
        onStepUpdate({
          sessionId: resolvedSessionId,
          codebuddySessionId: resolvedSessionId,
          resolvedModel,
          phase: lastPhase || 'starting',
          finalText: answerText,
          usage: { ...usage },
          steps: stepStates.map(step => ({
            index: step.index,
            thinking: step.thinking,
            text: step.text,
            toolCalls: step.toolCalls.map(tool => ({ ...tool }))
          }))
        });
      } catch {
        // Snapshot observers must never break the run.
      }
    }
  };

  const emitInit = (force = false) => {
    if (initialized) return;
    initialized = true;
    const event = { type: 'init' };
    if (!ephemeral && resolvedSessionId) event.sessionId = resolvedSessionId;
    if (resolvedModel) event.model = resolvedModel;
    writeEvent(event, force);
  };

  const emitPhase = phase => {
    if (!phase || phase === lastPhase) return;
    lastPhase = phase;
    emitInit();
    writeEvent({ type: 'phase', phase });
  };

  const fail = ({ code = 'opencode-exec-failed', message = 'OpenCode execution failed' } = {}) => {
    if (terminal) return;
    emitInit(true);
    terminal = true;
    const safeCode = /^[a-z0-9_-]{1,48}$/i.test(String(code)) ? String(code) : 'opencode-exec-failed';
    writeEvent({ type: 'error', code: safeCode, message: String(message || 'OpenCode execution failed') }, true);
  };

  const done = ({ text = answerText, session = resolvedSessionId } = {}) => {
    if (terminal) return;
    emitInit();
    terminal = true;
    const event = { type: 'done' };
    if (text) event.text = text;
    if (!ephemeral) {
      if (session) event.sessionId = session;
      if (session) event.resumeCommand = `opencode run --session ${session}`;
    }
    if (resolvedModel) event.model = resolvedModel;
    if (usage.totalTokens > 0) event.usage = { ...usage };
    writeEvent(event, true);
  };

  // Validate input before spawning.
  if (typeof prompt !== 'string' || !prompt.trim()) {
    fail({ code: 'prompt-required', message: 'Prompt must be a non-empty string' });
    return { ok: false, code: 'prompt-required', error: 'Prompt must be a non-empty string' };
  }

  const cleanCwd = cleanString(cwd, process.cwd());
  const cleanPermission = cleanString(permission, 'read-only');
  const guard = checkSafetyGuard({ prompt, path: cleanCwd, cwd: cleanCwd, home });
  if (!guard.allowed) {
    fail({ code: guard.code, message: guard.reason });
    return { ok: false, code: guard.code, error: guard.reason };
  }

  if (signal?.aborted) {
    fail({ code: 'ABORT_ERR', message: 'Operation aborted' });
    return { ok: false, code: 'ABORT_ERR', error: 'Operation aborted', name: 'AbortError' };
  }

  const cleanSessionId = ephemeral ? '' : cleanString(sessionId);
  if (cleanSessionId && !isValidOpencodeSessionId(cleanSessionId)) {
    const message = `Invalid OpenCode session ID: ${cleanSessionId}`;
    fail({ code: 'invalid-session-id', message });
    return { ok: false, code: 'invalid-session-id', error: message };
  }
  if (cleanSessionId) resolvedSessionId = cleanSessionId.trim();

  const effectiveModel = stripOpencodeModelPrefix(model) ? cleanString(model) : '';
  if (effectiveModel) resolvedModel = effectiveModel;

  let detectedPath = cleanString(binPath);
  let detectedFromPath = Boolean(fromPath);
  if (!detectedPath) {
    const detected = typeof detectFn === 'function'
      ? await detectFn({ home, env, platform, existsFn })
      : await detectOpencodeBinary({ home, env, platform, existsFn, spawnFn });
    if (!detected?.available || !detected.path) {
      const message = 'OpenCode CLI was not found on this machine';
      fail({ code: 'opencode-unavailable', message });
      return { ok: false, code: 'opencode-unavailable', error: message };
    }
    detectedPath = detected.path;
    detectedFromPath = Boolean(detected.fromPath);
    if (!resolvedModel && detected.version) resolvedModel = '';
  }

  const args = buildOpencodeExecArgs({
    prompt,
    systemPrompt,
    cwd: cleanCwd,
    permission: cleanPermission,
    model,
    sessionId: cleanSessionId,
    ephemeral
  });

  return await new Promise(resolvePromise => {
    let settled = false;
    let timer = null;
    let idleTimer = null;
    let killTimer = null;
    let stdoutBuffer = '';
    let stderrText = '';
    let streamError = '';
    let exitCode = null;
    let child;
    let abortHandler = null;

    const settle = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (killTimer) clearTimeout(killTimer);
      if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
      resolvePromise(result);
    };

    const terminateChild = () => {
      if (!child || child.killed || child.exitCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, OPENCODE_SHUTDOWN_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const resetIdle = () => {
      if (!(Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail({ code: 'opencode-idle-timeout', message: `OpenCode produced no output for ${idleTimeoutMs}ms` });
        terminateChild();
        settle({ ok: false, code: 'opencode-idle-timeout', error: `OpenCode produced no output for ${idleTimeoutMs}ms` });
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const safetyViolation = result => {
      if (settled) return;
      fail({ code: result.code, message: result.reason });
      terminateChild();
      settle({ ok: false, code: result.code, error: result.reason, text: answerText });
    };

    const handleToolEvent = (part, raw) => {
      const tool = part.tool || part.name || raw.tool || raw.name || 'tool';
      const callId = cleanString(part.callID || part.callId || part.id || raw.callID || raw.id, '') || `tool_${toolStates.size + 1}`;
      const state = part.state && typeof part.state === 'object' ? part.state : part;
      const input = state.input && typeof state.input === 'object'
        ? state.input
        : (part.input && typeof part.input === 'object' ? part.input : {});
      const status = cleanString(state.status || part.status || raw.status, 'running').toLowerCase();
      const toolGuess = checkSafetyGuard({
        command: input.command ?? input.cmd ?? input.script,
        paths: [toolPathFromInput(input)].filter(Boolean),
        cwd: cleanCwd,
        home
      });
      if (!toolGuess.allowed) {
        safetyViolation(toolGuess);
        return false;
      }

      let toolState = toolStates.get(callId);
      if (!toolState) {
        toolState = {
          id: callId.slice(0, 64),
          name: normalizeToolName(tool),
          path: toolPathFromInput(input),
          ended: false
        };
        toolStates.set(callId, toolState);
        const startEvent = { type: 'tool_start', id: toolState.id, name: toolState.name };
        if (toolState.path) startEvent.path = toolState.path;
        emitPhase('tool');
        writeEvent(startEvent);
        stepStates.push({ index: stepStates.length + 1, thinking: '', text: '', toolCalls: [{ id: toolState.id, name: toolState.name, status: 'running' }] });
      }
      const endedLike = status === 'completed' || status === 'complete' || status === 'success'
        || status === 'error' || status === 'failed' || status === 'cancelled' || status === 'canceled';
      if (endedLike && !toolState.ended) {
        toolState.ended = true;
        const ok = status === 'completed' || status === 'complete' || status === 'success';
        for (const step of stepStates) {
          const call = step.toolCalls.find(tc => tc.id === toolState.id);
          if (call) call.status = ok ? 'completed' : 'failed';
        }
        const output = typeof state.output === 'string'
          ? state.output.slice(0, MAX_TOOL_OUTPUT_CHARS)
          : (typeof part.output === 'string' ? part.output.slice(0, MAX_TOOL_OUTPUT_CHARS) : '');
        const endEvent = { type: 'tool_end', id: toolState.id, ok };
        if (toolState.path) endEvent.path = toolState.path;
        if (output) endEvent.output = output;
        writeEvent(endEvent);
      }
      return true;
    };

    const handleUsage = tokens => {
      const parsed = normalizeUsageFrom(tokens);
      if (!parsed) return;
      usage.inputTokens += parsed.inputTokens;
      usage.outputTokens += parsed.outputTokens;
      usage.cachedInputTokens += parsed.cachedInputTokens;
      usage.totalTokens += parsed.totalTokens;
      const key = `${usage.inputTokens}:${usage.outputTokens}:${usage.cachedInputTokens}:${usage.totalTokens}`;
      if (key !== lastUsageKey) {
        lastUsageKey = key;
        emitInit();
        writeEvent({ type: 'usage', ...usage });
      }
    };

    const handleEventObject = raw => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return true;
      const part = raw.part && typeof raw.part === 'object' ? raw.part : (raw.properties?.part && typeof raw.properties.part === 'object' ? raw.properties.part : null);
      const eventSession = raw.sessionID || raw.sessionId || raw.session_id
        || part?.sessionID || part?.sessionId || raw.properties?.sessionID;
      if (typeof eventSession === 'string' && eventSession.trim()) {
        resolvedSessionId = eventSession.trim();
        if (!initialized) emitInit();
      }
      const eventModel = raw.model || part?.model || raw.properties?.model;
      if (typeof eventModel === 'string' && eventModel.trim()) resolvedModel = eventModel.trim();

      const type = cleanString(raw.type).toLowerCase();
      const partType = cleanString(part?.type || raw.properties?.type).toLowerCase();

      if (type === 'error' || raw.error && !type) {
        const errObj = raw.error && typeof raw.error === 'object' ? raw.error : {};
        streamError = cleanString(
          errObj.message || errObj.data?.message || raw.message || (typeof raw.error === 'string' ? raw.error : ''),
          'OpenCode reported an error'
        );
        return true;
      }

      if (type === 'step_start' || partType === 'step-start') {
        emitInit();
        emitPhase('thinking');
        return true;
      }
      if (type === 'step_finish' || partType === 'step-finish') {
        const reason = cleanString(part?.reason || raw.reason).toLowerCase();
        const tokens = part?.tokens || raw.tokens || raw.properties?.tokens || part?.usage || raw.usage;
        if (tokens) handleUsage(tokens);
        if (part?.cost !== undefined && typeof onStepUpdate === 'function') {
          // Cost is ignored by the protocol but retained in onStepUpdate snapshots if needed.
        }
        if (reason === 'stop' || reason === 'end') emitPhase('finishing');
        else emitPhase('thinking');
        return true;
      }
      if (type === 'reasoning' || type === 'thinking' || partType === 'reasoning' || partType === 'thinking') {
        const chunk = part?.text ?? raw.text ?? part?.content ?? raw.properties?.text ?? '';
        if (typeof chunk === 'string' && chunk) {
          const key = cleanString(part?.id || raw.id, 'reasoning');
          const prev = thinkingStates.get(key) || '';
          let delta;
          if (chunk.startsWith(prev) && chunk.length >= prev.length) {
            delta = chunk.slice(prev.length);
            thinkingStates.set(key, chunk);
          } else {
            delta = chunk;
            thinkingStates.set(key, prev + chunk);
          }
          if (delta) {
            emitInit();
            emitPhase('thinking');
            writeEvent({ type: 'thinking', text: delta });
          }
        }
        return true;
      }
      if (type === 'text' || type === 'message' || partType === 'text') {
        const chunk = part?.text ?? raw.text ?? raw.properties?.text ?? (typeof raw.content === 'string' ? raw.content : '');
        if (typeof chunk === 'string' && chunk) {
          const key = cleanString(part?.id || raw.id, 'text');
          const prev = textStates.get(key) || '';
          let delta;
          if (chunk.startsWith(prev) && chunk.length >= prev.length) {
            delta = chunk.slice(prev.length);
            textStates.set(key, chunk);
          } else {
            delta = chunk;
            textStates.set(key, prev + chunk);
          }
          if (delta) {
            answerText += delta;
            emitInit();
            emitPhase('answering');
            writeEvent({ type: 'delta', text: delta });
          }
        }
        return true;
      }
      if (type === 'tool' || type === 'tool_use' || type === 'tool_start' || type === 'tool_call' || partType === 'tool') {
        return handleToolEvent(part || raw, raw);
      }
      if (type === 'done' || type === 'result') {
        const textValue = typeof raw.text === 'string' ? raw.text : (typeof raw.result === 'string' ? raw.result : '');
        if (textValue) answerText = textValue;
        return true;
      }
      if (Array.isArray(raw.parts)) {
        for (const nested of raw.parts) {
          if (!handleEventObject(nested)) return false;
        }
      }
      return true;
    };

    const consumeLine = line => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return true;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return true;
      }
      return handleEventObject(parsed);
    };

    const consumeStdout = chunk => {
      stdoutBuffer += String(chunk);
      let newlineIndex;
      while ((newlineIndex = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (!consumeLine(line)) return;
      }
      if (Buffer.byteLength(stdoutBuffer, 'utf8') > MAX_STDOUT_LINE_BYTES) {
        stdoutBuffer = stdoutBuffer.slice(-MAX_STDOUT_LINE_BYTES);
      }
    };

    try {
      const childEnv = buildOpencodeEnv(env);
      const launch = buildSpawnCommand(detectedPath, args, { platform, env: childEnv });
      child = spawnFn(launch.command, launch.args, {
        cwd: cleanCwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: launch.shell,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      });
    } catch (error) {
      const message = error?.message || String(error);
      fail({ code: 'opencode-spawn-failed', message });
      settle({ ok: false, code: 'opencode-spawn-failed', error: message });
      return;
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        const message = `Timed out after ${timeoutMs}ms`;
        fail({ code: 'opencode-timeout', message });
        terminateChild();
        settle({ ok: false, code: 'opencode-timeout', error: message, text: answerText });
      }, timeoutMs);
      timer.unref?.();
    }
    resetIdle();

    if (signal) {
      abortHandler = () => {
        if (settled) return;
        const message = 'Operation aborted';
        fail({ code: 'ABORT_ERR', message });
        terminateChild();
        settle({ ok: false, code: 'ABORT_ERR', error: message, name: 'AbortError', text: answerText });
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    if (child.stdout) {
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', chunk => {
        resetIdle();
        consumeStdout(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', chunk => {
        resetIdle();
        if (stderrText.length < MAX_STDERR_CHARS) {
          stderrText += String(chunk).slice(0, MAX_STDERR_CHARS - stderrText.length);
        }
      });
    }

    const completeWithExit = code => {
      if (settled) return;
      if (stdoutBuffer.trim()) {
        const rest = stdoutBuffer;
        stdoutBuffer = '';
        consumeLine(rest);
        if (settled) return;
      }
      exitCode = typeof code === 'number' ? code : -1;
      if (streamError) {
        const message = streamError;
        fail({ code: 'opencode-error', message });
        settle({ ok: false, code: 'opencode-error', error: message, text: answerText });
        return;
      }
      if (exitCode !== 0) {
        const message = sanitizeStderr(stderrText) || `OpenCode exited with code ${exitCode}`;
        fail({ code: 'opencode-exec-failed', message });
        settle({ ok: false, code: 'opencode-exec-failed', error: message, exitCode, text: answerText });
        return;
      }
      done({ text: answerText, session: resolvedSessionId });
      settle({
        ok: true,
        text: answerText,
        sessionId: resolvedSessionId,
        resumeCommand: (!ephemeral && resolvedSessionId) ? `opencode run --session ${resolvedSessionId}` : '',
        resolvedModel,
        model: resolvedModel,
        usage: { ...usage },
        exitCode: 0
      });
    };

    let exitFallback = null;
    child.once('error', error => {
      if (settled) return;
      const message = error?.message || String(error);
      fail({ code: 'opencode-spawn-failed', message });
      settle({ ok: false, code: 'opencode-spawn-failed', error: message, text: answerText });
    });
    child.once('close', code => {
      if (exitFallback) clearTimeout(exitFallback);
      completeWithExit(code);
    });
    child.once('exit', code => {
      // Some spawn fakes emit only `exit`; give `close` a brief chance to win first.
      if (!exitFallback) {
        exitFallback = setTimeout(() => completeWithExit(code), 20);
        exitFallback.unref?.();
      }
    });
  });
}
