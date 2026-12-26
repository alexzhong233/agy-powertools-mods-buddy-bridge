/**
 * DeepSeek Harness (`dsh`) ACP bridge: binary detection (`dsh --version`),
 * model catalog discovery, and `dsh --profile acp` JSON-RPC 2.0 stdio execution
 * translated into Powertools NDJSON events. Zero external dependencies.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { checkSafetyGuard } from './safety-guard.mjs';
import { manageWorkerTermination } from './worker-process.mjs';

export const DSH_DEFAULT_MODEL = 'dsh/default';
export const DSH_PROBE_TIMEOUT_MS = 6_000;
export const DSH_SHUTDOWN_GRACE_MS = 300;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const SEMVER_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 4_000;
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
});

const WRITE_KINDS = new Set(['edit', 'write', 'delete', 'move', 'patch', 'create']);
const EXEC_KINDS = new Set(['execute', 'exec', 'bash', 'shell', 'command', 'terminal', 'powershell']);
const READ_KINDS = new Set(['read', 'search', 'glob', 'grep', 'fetch', 'list', 'inspect']);

function clean(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function toCount(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseVersion(raw) {
  const first = String(raw || '').split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
  if (!first) return '';
  const m = SEMVER_RE.exec(first);
  return m ? m[0] : first.slice(0, 120);
}

function readEnvCI(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[key] === 'string' && env[key].trim()) return env[key].trim();
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function splitPath(env, platform) {
  const val = platform === 'win32' ? readEnvCI(env, 'PATH') : (env?.PATH || '');
  return String(val)
    .split(platform === 'win32' ? ';' : ':')
    .map(p => p.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
}

function safeIsFile(filePath, { executable = false } = {}) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (executable) accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExists(filePath, existsFn) {
  try { return Boolean(existsFn(filePath)); } catch { return false; }
}

function buildDshEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  out.NO_COLOR = '1';
  return out;
}

function buildSpawnCommand(cmd, args, { platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32' && /\.ps1$/i.test(clean(cmd))) {
    return {
      command: clean(env?.POWERSHELL_BIN, 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', cmd, ...(args || [])],
      shell: false
    };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(clean(cmd))) {
    const comspec = readEnvCI(env, 'ComSpec') || 'cmd.exe';
    const quote = v => {
      const s = String(v ?? '');
      if (!s) return '""';
      return /[\s"&|<>^()]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const line = [quote(cmd), ...(args || []).map(quote)].join(' ');
    return { command: comspec, args: ['/d', '/s', '/c', `"${line}"`], shell: false, windowsVerbatimArguments: true };
  }
  return { command: cmd, args, shell: false };
}

function execCapture(cmd, args, { env = process.env, platform = process.platform, timeoutMs = DSH_PROBE_TIMEOUT_MS, spawnFn = spawn } = {}) {
  return new Promise(resolvePromise => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let child;
    const finish = res => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(res);
    };
    try {
      const launch = buildSpawnCommand(cmd, args, { platform, env });
      child = spawnFn(launch.command, launch.args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: launch.shell,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      });
    } catch (err) {
      finish({ ok: false, exitCode: -1, stdout: '', stderr: '', error: err?.message || String(err) });
      return;
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        finish({ ok: false, exitCode: -1, stdout, stderr, error: `Timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      timer.unref?.();
    }
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on?.('data', c => { if (stdout.length < 64 * 1024) stdout += String(c); });
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on?.('data', c => { if (stderr.length < MAX_STDERR_CHARS) stderr += String(c); });
    child.once('error', err => finish({ ok: false, exitCode: -1, stdout, stderr, error: err?.message || String(err) }));
    child.once('close', code => finish({ ok: code === 0, exitCode: typeof code === 'number' ? code : -1, stdout, stderr }));
  });
}

/** Detect the local `dsh` (`@deepseek-ai/dsh`) binary across platforms. */
export async function detectDshBinary({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  existsFn = existsSync,
  execFn,
  spawnFn = spawn,
  probeTimeoutMs = DSH_PROBE_TIMEOUT_MS,
  now = () => Date.now()
} = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (binPath, source, fromPath, checkExists = true) => {
    const cleaned = clean(binPath);
    if (!cleaned) return;
    const key = platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ path: cleaned, source, fromPath, checkExists });
  };

  const envBin = clean(env?.DSH_BIN || env?.DSHO_DSH_BIN);
  if (envBin) add(envBin, 'dsh-env', false, false);

  const runCmd = (cmd, args) => (typeof execFn === 'function'
    ? execFn(cmd, args, { env: buildDshEnv(env), platform, timeoutMs: probeTimeoutMs, spawnFn })
    : execCapture(cmd, args, { env: buildDshEnv(env), platform, timeoutMs: probeTimeoutMs, spawnFn }));

  if (platform === 'win32') {
    const sysRoot = readEnvCI(env, 'SystemRoot') || 'C:\\Windows';
    let whereRes = await runCmd('where.exe', ['dsh']);
    if (!whereRes?.ok && !whereRes?.stdout) {
      const absWhere = win32.join(sysRoot, 'System32', 'where.exe');
      if (pathExists(absWhere, existsFn) || execFn) whereRes = await runCmd(absWhere, ['dsh']);
    }
    if (whereRes?.ok && whereRes.stdout) {
      for (const line of String(whereRes.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        if (/\.(?:exe|com|cmd|bat|ps1)$/i.test(line)) add(line, 'dsh-cli', true, false);
      }
    }
  }

  for (const dir of splitPath(env, platform)) {
    if (platform === 'win32') {
      for (const ext of ['exe', 'cmd', 'bat', 'ps1']) add(win32.join(dir, `dsh.${ext}`), 'dsh-cli', true, true);
    } else {
      add(posix.join(dir, 'dsh'), 'dsh-cli', true, true);
    }
  }

  const homeDir = clean(home) || homedir();
  if (platform === 'win32') {
    const userProfile = readEnvCI(env, 'USERPROFILE');
    const appData = readEnvCI(env, 'APPDATA') || win32.join(userProfile || homeDir, 'AppData', 'Roaming');
    const localAppData = readEnvCI(env, 'LOCALAPPDATA') || win32.join(userProfile || homeDir, 'AppData', 'Local');
    for (const dir of [win32.join(appData, 'npm'), win32.join(localAppData, 'pnpm'), win32.join(homeDir, '.local', 'bin')]) {
      for (const ext of ['exe', 'cmd', 'bat', 'ps1']) add(win32.join(dir, `dsh.${ext}`), 'dsh-cli', false, true);
    }
  } else {
    add(posix.join(homeDir, '.local', 'bin', 'dsh'), 'dsh-cli', false, true);
    if (platform === 'darwin') add('/opt/homebrew/bin/dsh', 'dsh-cli', false, true);
    add('/usr/local/bin/dsh', 'dsh-cli', false, true);
  }

  const customExists = existsFn !== existsSync;
  for (const cand of candidates) {
    if (cand.checkExists && !pathExists(cand.path, existsFn)) continue;
    if (cand.checkExists && !customExists && !safeIsFile(cand.path, { executable: platform !== 'win32' })) continue;
    const run = await runCmd(cand.path, ['--version']);
    if (run?.ok === true && run.exitCode === 0) {
      return {
        available: true,
        path: cand.path,
        version: parseVersion(run.stdout || run.stderr),
        source: cand.source,
        fromPath: cand.fromPath,
        probedAt: now()
      };
    }
  }
  return { available: false, path: '', version: '', source: '', fromPath: false, probedAt: now() };
}

export function normalizeDshModel(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.replace(CONTROL_CHARS_RE, ' ').trim().split(/\s+/)[0] || '';
  if (value.startsWith('dsh/')) value = value.slice(4);
  value = value.replace(/::+/g, '/').replace(/^\/+|\/+$/g, '');
  if (!value || value === 'default' || value.startsWith('-')) return '';
  return `dsh/${value}`.slice(0, 160);
}

export function stripDshModelPrefix(model) {
  const raw = clean(model);
  if (!raw) return '';
  const body = raw.startsWith('dsh/') ? raw.slice(4).trim() : raw;
  return !body || body === 'dsh' || body === 'default' ? '' : body;
}

export async function listDshModels(opts = {}) {
  const detected = clean(opts.binPath)
    ? { available: true, path: clean(opts.binPath), version: '', source: 'provided', fromPath: false }
    : await detectDshBinary(opts);
  if (!detected?.available || !detected.path) {
    return { available: false, path: '', version: '', defaultModel: '', models: [] };
  }
  return {
    available: true,
    path: detected.path,
    version: clean(detected.version),
    source: clean(detected.source, 'dsh-cli'),
    fromPath: Boolean(detected.fromPath),
    defaultModel: DSH_DEFAULT_MODEL,
    models: [{ model: DSH_DEFAULT_MODEL, displayName: 'DeepSeek Harness (default)', supportedEfforts: [], defaultEffort: '' }]
  };
}

function canonicalReal(p) {
  try { return realpathSync(p); } catch {
    const parent = dirname(p);
    if (parent && parent !== p) {
      try { return join(realpathSync(parent), p.slice(parent.length).replace(/^[\\/]+/, '')); } catch {}
    }
    return p;
  }
}

function isInWorkspace(cwd, filePath) {
  if (!clean(cwd) || !clean(filePath)) return false;
  try {
    const rc = canonicalReal(resolve(cwd));
    const rt = canonicalReal(resolve(rc, clean(filePath)));
    const rel = relative(rc, rt);
    return !((rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) || isAbsolute(rel));
  } catch {
    return false;
  }
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function buildDshPromptBlocks(prompt, images = [], { cwd, home } = {}) {
  const blocks = [];
  if (typeof prompt === 'string' && prompt.length > 0) blocks.push({ type: 'text', text: prompt });
  if (!Array.isArray(images)) return blocks;
  for (const item of images) {
    if (!item) continue;
    if (typeof item === 'string') {
      const m = DATA_URL_RE.exec(item.trim());
      if (m) blocks.push({ type: 'image', mimeType: m[1].toLowerCase(), data: m[2].replace(/\s+/g, '') });
      continue;
    }
    if (typeof item !== 'object') continue;
    const rawData = clean(item.data) || clean(item.base64);
    if (rawData) {
      const mimeType = clean(item.mimeType) || clean(item.mediaType) || 'image/png';
      if (/^image\/(?:png|jpeg|webp|gif)$/i.test(mimeType)) {
        blocks.push({ type: 'image', mimeType: mimeType.toLowerCase(), data: rawData });
      }
      continue;
    }
    const fp = clean(item.path);
    if (fp) {
      const guard = checkSafetyGuard({ path: fp, cwd, home });
      if (!guard.allowed) throw Object.assign(new Error(guard.reason), { code: guard.code });
      const abs = resolve(cwd || process.cwd(), fp);
      const mimeType = MIME_BY_EXT[extname(abs).toLowerCase()];
      if (mimeType) blocks.push({ type: 'image', mimeType, data: readFileSync(abs).toString('base64') });
    }
  }
  return blocks;
}

function evaluatePermission(toolCall = {}, options = [], permission = 'read-only', cwd, home) {
  const kind = clean(toolCall?.kind).toLowerCase();
  const rawInput = toolCall?.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {};
  const paths = [];
  if (Array.isArray(toolCall?.locations)) {
    for (const l of toolCall.locations) if (clean(l?.path)) paths.push(clean(l.path));
  }
  for (const k of ['path', 'filePath', 'file_path', 'target_file']) {
    if (clean(rawInput[k])) paths.push(clean(rawInput[k]));
  }
  const command = typeof rawInput.command === 'string' ? rawInput.command : '';
  const safety = checkSafetyGuard({ ...(paths.length ? { paths } : {}), ...(command ? { command } : {}), cwd, home });
  const allowOpt = options.find(o => clean(o?.kind) === 'allow_once' || clean(o?.kind) === 'allow');
  const rejectOpt = options.find(o => clean(o?.kind) === 'reject_once' || clean(o?.kind) === 'reject');
  const deny = () => ({ outcome: rejectOpt?.optionId ? { outcome: 'selected', optionId: rejectOpt.optionId } : { outcome: 'cancelled' } });
  const allow = () => ({ outcome: allowOpt?.optionId ? { outcome: 'selected', optionId: allowOpt.optionId } : { outcome: 'cancelled' } });

  if (!safety.allowed) return deny();
  if (permission === 'full-access') return allow();
  if (WRITE_KINDS.has(kind)) {
    if (permission === 'read-only') return deny();
    if (paths.length === 0 || paths.some(p => !isInWorkspace(cwd, p))) return deny();
    return allow();
  }
  if (EXEC_KINDS.has(kind) || command) {
    return permission === 'workspace-exec' ? allow() : deny();
  }
  if (READ_KINDS.has(kind)) return allow();
  return deny();
}

/** Run a `dsh` task via official ACP stdio (`dsh --profile acp`). */
export async function runDshExec({
  binPath = '',
  prompt,
  systemPrompt = '',
  images = [],
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  sessionId = '',
  ephemeral = false,
  signal,
  emit,
  onEvent,
  registerSteer,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  existsFn = existsSync,
  detectFn
} = {}) {
  const sink = typeof emit === 'function' ? emit : (typeof onEvent === 'function' ? onEvent : null);
  let terminal = false;
  let initialized = false;
  let activeSessionId = ephemeral ? '' : clean(sessionId);
  let answerText = '';
  let usage = null;
  const steeringQueue = [];
  let steeringActive = false;
  const modelBody = stripDshModelPrefix(model);
  const sendEvent = ev => { if (!terminal) try { sink?.(ev); } catch {} };
  const emitInit = () => {
    if (initialized) return;
    initialized = true;
    sendEvent({
      type: 'init',
      ...(!ephemeral && activeSessionId ? { sessionId: activeSessionId } : {}),
      ...(clean(model) ? { model: clean(model) } : {})
    });
  };
  const fail = (code, message) => {
    if (terminal) return;
    emitInit();
    terminal = true;
    try { sink?.({ type: 'error', code, message }); } catch {}
  };

  if (typeof prompt !== 'string' || !prompt.trim()) {
    fail('prompt-required', 'Prompt must be a non-empty string');
    return { ok: false, code: 'prompt-required', error: 'Prompt must be a non-empty string' };
  }
  const guard = checkSafetyGuard({ prompt, path: cwd, cwd, home });
  if (!guard.allowed) {
    fail(guard.code, guard.reason);
    return { ok: false, code: guard.code, error: guard.reason };
  }
  if (signal?.aborted) {
    fail('ABORT_ERR', 'Operation aborted');
    return { ok: false, code: 'ABORT_ERR', error: 'Operation aborted' };
  }

  let resolvedBin = clean(binPath);
  if (!resolvedBin) {
    const det = typeof detectFn === 'function'
      ? await detectFn({ home, env, platform, existsFn })
      : await detectDshBinary({ home, env, platform, existsFn, spawnFn });
    if (!det?.available || !det.path) {
      fail('dsh-unavailable', 'DeepSeek Harness (dsh) CLI was not found on this machine');
      return { ok: false, code: 'dsh-unavailable', error: 'DeepSeek Harness (dsh) CLI was not found on this machine' };
    }
    resolvedBin = det.path;
  }

  const childEnv = buildDshEnv(env);
  const launch = buildSpawnCommand(resolvedBin, ['--profile', 'acp'], { platform, env: childEnv });
  const child = spawnFn(launch.command, launch.args, {
    cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: launch.shell,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  });

  let nextId = 1;
  let buffer = '';
  let stderr = '';
  const pending = new Map();
  const seenTools = new Set();

  const writeRpc = msg => {
    try { child.stdin?.write?.(`${JSON.stringify(msg)}\n`, 'utf8'); return true; } catch { return false; }
  };
  const rpc = (method, params = {}) => new Promise((res, rej) => {
    const id = nextId++;
    pending.set(String(id), { res, rej });
    if (!writeRpc({ jsonrpc: '2.0', id, method, params })) {
      pending.delete(String(id));
      rej(new Error(`Failed to send ${method} to dsh ACP`));
    }
  });
  const rejectAll = err => {
    for (const p of pending.values()) p.rej(err);
    pending.clear();
  };

  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on?.('data', c => { stderr = (stderr + String(c)).slice(-MAX_STDERR_CHARS); });
  child.stdin?.once?.('error', () => {});
  child.stdout?.setEncoding?.('utf8');
  child.stdout?.on?.('data', chunk => {
    buffer += String(chunk);
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line || Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && msg.id !== null && !msg.method) {
        const entry = pending.get(String(msg.id));
        if (!entry) continue;
        pending.delete(String(msg.id));
        if (msg.error) entry.rej(new Error(msg.error.message || 'dsh ACP error'));
        else entry.res(msg.result);
      } else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const out = evaluatePermission(msg.params?.toolCall, msg.params?.options || [], permission, cwd, home);
        writeRpc({ jsonrpc: '2.0', id: msg.id, result: out });
      } else if (msg.method === 'session/update') {
        const update = msg.params?.update || {};
        const kind = clean(update.sessionUpdate);
        if (kind === 'agent_thought_chunk') {
          const t = extractText(update.content);
          if (t) { emitInit(); sendEvent({ type: 'phase', phase: 'thinking' }); sendEvent({ type: 'thinking', text: t }); }
        } else if (kind === 'agent_message_chunk') {
          const t = extractText(update.content);
          if (t) { answerText += t; emitInit(); sendEvent({ type: 'phase', phase: 'answering' }); sendEvent({ type: 'delta', text: t }); }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          const id = clean(update.toolCallId, `tool_${seenTools.size + 1}`);
          if (!seenTools.has(id)) {
            seenTools.add(id);
            emitInit();
            sendEvent({ type: 'phase', phase: 'tool' });
            sendEvent({ type: 'tool_start', id, name: clean(update.title || update.kind, 'tool') });
          }
          const st = clean(update.status).toLowerCase();
          if (st === 'completed' || st === 'failed' || st === 'cancelled') {
            const output = extractText(update.content).slice(0, MAX_TOOL_OUTPUT_CHARS);
            sendEvent({ type: 'tool_end', id, ok: st === 'completed', ...(output ? { output } : {}) });
          }
        } else if (kind === 'usage_update' || kind === 'usage') {
          const u = update.usage || update;
          const inputTokens = toCount(u.inputTokens ?? u.input_tokens);
          const outputTokens = toCount(u.outputTokens ?? u.output_tokens);
          const cachedInputTokens = toCount(u.cachedInputTokens ?? u.cached_input_tokens);
          const totalTokens = Math.max(toCount(u.totalTokens ?? u.total_tokens), inputTokens + outputTokens);
          const contextWindow = toCount(update.size ?? update.contextWindow);
          if (totalTokens > 0) {
            usage = { inputTokens, outputTokens, cachedInputTokens, totalTokens };
            sendEvent({
              type: 'usage',
              ...usage,
              ...(contextWindow >= 1024 ? { contextWindow } : {})
            });
          } else if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
            const used = Math.floor(update.used);
            usage = { inputTokens: used, outputTokens: 0, cachedInputTokens: 0, totalTokens: used };
            sendEvent({
              type: 'usage',
              ...usage,
              ...(contextWindow >= 1024 ? { contextWindow } : {})
            });
          }
        }
      }
    }
  });

  const termination = manageWorkerTermination(child, () => rejectAll(new Error(stderr.trim() || 'dsh ACP exited')));
  const onAbort = () => {
    if (activeSessionId) writeRpc({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: activeSessionId } });
    rejectAll(Object.assign(new Error('Operation aborted'), { code: 'ABORT_ERR' }));
    termination.terminate();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const unregisterSteer = typeof registerSteer === 'function'
    ? registerSteer(steerMsg => {
        const steerText = clean(steerMsg?.text) || clean(steerMsg?.prompt) || clean(steerMsg?.message);
        if (!steerText) return;
        const steerGuard = checkSafetyGuard({ prompt: steerText, path: cwd, cwd, home });
        if (!steerGuard.allowed) return;
        steeringQueue.push({
          text: steerText,
          images: Array.isArray(steerMsg?.images) ? steerMsg.images : []
        });
        if (activeSessionId && !steeringActive) {
          steeringActive = true;
          writeRpc({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: activeSessionId } });
        }
      })
    : null;

  try {
    await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    });
    if (!ephemeral && activeSessionId) {
      try {
        await rpc('session/resume', { sessionId: activeSessionId, cwd, mcpServers: [] });
      } catch {
        const created = await rpc('session/new', { cwd, mcpServers: [] });
        activeSessionId = clean(created?.sessionId);
      }
    } else {
      const created = await rpc('session/new', { cwd, mcpServers: [] });
      activeSessionId = clean(created?.sessionId);
    }
    emitInit();
    if (modelBody && activeSessionId) {
      try { await rpc('session/set_config_option', { sessionId: activeSessionId, configId: 'model', value: modelBody }); } catch {}
    }
    if (clean(reasoningEffort) && clean(reasoningEffort) !== 'none' && activeSessionId) {
      try { await rpc('session/set_config_option', { sessionId: activeSessionId, configId: 'reasoning_effort', value: clean(reasoningEffort) }); } catch {}
    }

    let currentPrompt = clean(systemPrompt) ? `${clean(systemPrompt)}\n\n${prompt}` : prompt;
    let currentImages = images;
    while (true) {
      steeringActive = false;
      const blocks = buildDshPromptBlocks(currentPrompt, currentImages, { cwd, home });
      let promptResult = null;
      try {
        promptResult = await rpc('session/prompt', { sessionId: activeSessionId, prompt: blocks });
      } catch (err) {
        if (steeringQueue.length > 0 && !signal?.aborted) {
          promptResult = null;
        } else {
          throw err;
        }
      }
      const resUsage = promptResult?.usage || promptResult?._meta?.usage;
      if (resUsage && typeof resUsage === 'object') {
        const inputTokens = toCount(resUsage.inputTokens ?? resUsage.input_tokens);
        const outputTokens = toCount(resUsage.outputTokens ?? resUsage.output_tokens);
        const cachedInputTokens = toCount(resUsage.cachedInputTokens ?? resUsage.cached_input_tokens ?? resUsage.cachedReadTokens);
        const totalTokens = Math.max(toCount(resUsage.totalTokens ?? resUsage.total_tokens), inputTokens + outputTokens);
        if (totalTokens > 0) usage = { inputTokens, outputTokens, cachedInputTokens, totalTokens };
      }
      if (steeringQueue.length === 0) break;
      if (answerText && !/\s$/.test(answerText)) answerText += '\n\n';
      const nextSteer = steeringQueue.shift();
      currentPrompt = nextSteer.text;
      currentImages = nextSteer.images;
    }
    try {
      await Promise.race([
        rpc('session/close', { sessionId: activeSessionId }),
        new Promise(res => { const t = setTimeout(res, 1500); t.unref?.(); })
      ]);
    } catch {}

    terminal = true;
    const doneEvent = {
      type: 'done',
      ...(answerText ? { text: answerText } : {}),
      ...(!ephemeral && activeSessionId ? { sessionId: activeSessionId } : {}),
      ...(clean(model) ? { model: clean(model) } : {}),
      ...(usage ? { usage } : {})
    };
    try { sink?.(doneEvent); } catch {}
    return {
      ok: true,
      text: answerText,
      sessionId: ephemeral ? '' : activeSessionId,
      ...(usage ? { usage } : {})
    };
  } catch (err) {
    const code = err?.code || (signal?.aborted ? 'ABORT_ERR' : 'dsh-acp-failed');
    const message = err?.message || stderr.trim() || 'dsh ACP execution failed';
    fail(code, message);
    return { ok: false, code, error: message };
  } finally {
    unregisterSteer?.();
    signal?.removeEventListener('abort', onAbort);
    rejectAll(new Error('dsh ACP finished'));
    try { child.stdin?.end?.(); } catch {}
    termination.terminate();
    termination.dispose();
  }
}
