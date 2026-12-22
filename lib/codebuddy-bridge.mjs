import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { gunzipSync } from 'node:zlib';
/** @author zhongzhaorui */
import { manageWorkerTermination } from './worker-process.mjs';
import { checkSafetyGuard } from './safety-guard.mjs';

function hasProxyEnv(env = {}) {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    if (typeof env[key] === 'string' && env[key].trim()) return true;
  }
  return false;
}

export const CODEBUDDY_BINARY_CACHE_TTL_MS = 120_000;
export const CODEBUDDY_MODELS_CACHE_TTL_MS = 300_000;
export const CODEBUDDY_REASONING_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const CODEBUDDY_MODELS_DEGRADED_CACHE_TTL_MS = 15_000;
const CODEBUDDY_PROBE_TIMEOUT_MS = 8_000;
const CODEBUDDY_HELP_TIMEOUT_MS = 8_000;
const CODEBUDDY_SHUTDOWN_GRACE_MS = 300;
const MAX_PROBE_BYTES = 512 * 1024;
const MAX_HELP_BYTES = 1024 * 1024;
const MAX_SETTINGS_BYTES = 1024 * 1024;
const MAX_LOCAL_STORAGE_BYTES = 4 * 1024 * 1024;
const MAX_LOCAL_STORAGE_FILES = 32;
const MAX_TOOL_OUTPUT_PREVIEW_CHARS = 12 * 1024;
const MAX_TOOL_ARG_PREVIEW_CHARS = 4096;
const MAX_THINKING_CHARS = 24 * 1024;
const MAX_STEP_TEXT_CHARS = 64 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;
const MAX_STDOUT_LINE_BYTES = 4 * 1024 * 1024;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_CODEBUDDY_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{3,127}$/;
const SEMVER_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;
const REASONING_EFFORT_SET = new Set(CODEBUDDY_REASONING_EFFORTS);

const TOOL_NAME_MAP = Object.freeze({
  Bash: 'run_command',
  PowerShell: 'run_command',
  Edit: 'edit_file',
  Write: 'write_file',
  NotebookEdit: 'edit_file',
  Read: 'read_file',
  Glob: 'glob_files',
  Grep: 'search_files'
});

const WRITE_TOOL_NAMES = new Set(['Edit', 'Write', 'NotebookEdit']);

const binaryCache = new Map();
const modelsCache = new Map();

export function clearCodebuddyCaches() {
  binaryCache.clear();
  modelsCache.clear();
}

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function truncateText(value, maxChars) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars);
}

function redactProxyCredentials(value) {
  return String(value).replace(/((?:https?|socks5h?):\/\/)[^/?#\s]*@/gi, '$1***@');
}

export function isValidCodebuddyModel(model) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim();
  return Boolean(trimmed)
    && trimmed.length <= 200
    && !trimmed.startsWith('-')
    && !CONTROL_CHARS_RE.test(trimmed);
}

export function isValidCodebuddyEffort(effort) {
  if (typeof effort !== 'string') return false;
  return REASONING_EFFORT_SET.has(effort.trim());
}

export function isValidCodebuddySessionId(sessionId) {
  if (typeof sessionId !== 'string') return false;
  return SAFE_CODEBUDDY_SESSION_ID_RE.test(sessionId.trim());
}

export async function buildCodebuddyChildEnv(baseEnv = process.env, options) {
  return resolveCodebuddyChildEnv(baseEnv, options);
}

function resolveCodebuddyChildEnv(baseEnv, { proxyUrl = '', proxyBypass = 'localhost,127.0.0.1,::1', readSystemProxies } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    const upper = key.toUpperCase();
    // Never inherit unsafe sandbox bypass or parent session IDs.
    if (upper === 'CODEBUDDY_IS_SANDBOX' || upper === 'CODEBUDDY_SESSION_ID') continue;
    out[key] = String(value);
  }
  out.NO_COLOR = '1';
  if (hasProxyEnv(out)) return out;
  const bypass = typeof proxyBypass === 'string' && proxyBypass.trim() ? proxyBypass.trim() : 'localhost,127.0.0.1,::1';
  const applyProxy = url => {
    const clean = typeof url === 'string' ? url.trim() : '';
    if (!clean) return out;
    if (/^socks5h?:/.test(clean)) out.ALL_PROXY = clean;
    else out.HTTPS_PROXY = out.HTTP_PROXY = clean;
    out.NO_PROXY = bypass;
    if (Object.hasOwn(out, 'no_proxy')) out.no_proxy = bypass;
    return out;
  };
  if (typeof proxyUrl === 'string' && proxyUrl.trim()) return applyProxy(proxyUrl);
  if (typeof readSystemProxies !== 'function') return out;
  const urls = readSystemProxies();
  return Array.isArray(urls) ? applyProxy(urls[0]) : Promise.resolve(urls).then(list => applyProxy(Array.isArray(list) ? list[0] : ''));
}

function resolveCodebuddyHome({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const fromEnv = typeof env?.CODEBUDDY_HOME === 'string' ? env.CODEBUDDY_HOME.trim() : '';
  return fromEnv || (platform === 'win32' ? win32 : posix).join(home, '.codebuddy');
}

function buildCacheKey({ platform = process.platform, arch = process.arch, home = homedir(), env = process.env } = {}) {
  const pathVal = env?.PATH || env?.Path || '';
  const localAppData = env?.LOCALAPPDATA || '';
  const appData = env?.APPDATA || '';
  const cbHome = env?.CODEBUDDY_HOME || '';
  return `${platform}\0${arch}\0${home}\0${cbHome}\0${localAppData}\0${appData}\0${pathVal}`;
}

function safeExists(existsFn, targetPath) {
  if (!targetPath) return false;
  try {
    return Boolean(existsFn(targetPath));
  } catch {
    return false;
  }
}

function parseVersionString(stdout, stderr) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const firstLine = combined
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  const match = SEMVER_RE.exec(firstLine);
  return match ? match[0] : firstLine.slice(0, 120);
}

function isWindowsBatchShim(binPath, platform = process.platform) {
  return platform === 'win32' && typeof binPath === 'string' && /\.(?:cmd|bat)$/i.test(binPath.trim());
}

function buildSpawnCommand(cmd, args, { platform = process.platform, env = process.env } = {}) {
  if (!isWindowsBatchShim(cmd, platform)) {
    return { command: cmd, args, shell: false };
  }
  const comspec = (typeof env?.ComSpec === 'string' && env.ComSpec.trim())
    || (typeof env?.COMSPEC === 'string' && env.COMSPEC.trim())
    || 'cmd.exe';
  const quoteCmdArg = value => {
    const str = String(value ?? '');
    if (!str) return '""';
    if (!/[\s"&|<>^()]/.test(str)) return str;
    return `"${str.replace(/"/g, '""')}"`;
  };
  const commandLine = [quoteCmdArg(cmd), ...(args || []).map(quoteCmdArg)].join(' ');
  return { command: comspec, args: ['/d', '/s', '/c', `"${commandLine}"`], shell: false, windowsVerbatimArguments: true };
}

function execProcess(cmd, args, { env = process.env, cwd, platform = process.platform, timeoutMs = CODEBUDDY_PROBE_TIMEOUT_MS, maxBytes = MAX_PROBE_BYTES, spawnFn = spawn } = {}) {
  return new Promise(resolvePromise => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killTimer = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise(result);
    };

    let child;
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
    } catch (err) {
      finish({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: err?.message || String(err),
        ...(typeof err?.code === 'string' && err.code ? { errorCode: err.code } : {})
      });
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
        }, CODEBUDDY_SHUTDOWN_GRACE_MS);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (stdout.length < maxBytes) {
          stdout += chunk.slice(0, maxBytes - stdout.length);
        }
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (stderr.length < MAX_STDERR_CHARS) {
          stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
        }
      });
    }

    child.once('error', err => {
      finish({
        ok: false,
        exitCode: -1,
        stdout,
        stderr,
        timedOut,
        error: err?.message || String(err),
        ...(typeof err?.code === 'string' && err.code ? { errorCode: err.code } : {})
      });
    });

    child.once('close', code => {
      const exitCode = typeof code === 'number' ? code : -1;
      finish({
        ok: !timedOut && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
        error: timedOut ? `Timed out after ${timeoutMs}ms` : ''
      });
    });
  });
}

function addWindowsShimCandidates(shimDir, { fromPath = false, addCandidate }) {
  if (!shimDir) return;
  addCandidate(win32.join(shimDir, 'codebuddy.exe'), 'codebuddy-cli', fromPath, true);
  addCandidate(
    win32.join(shimDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy.exe'),
    'codebuddy-cli',
    fromPath,
    true
  );
  addCandidate(
    win32.join(shimDir, 'node_modules', '@tencent', 'codebuddy', 'bin', 'codebuddy.exe'),
    'codebuddy-cli',
    fromPath,
    true
  );
  addCandidate(win32.join(shimDir, 'codebuddy.cmd'), 'codebuddy-cli', fromPath, true);
}

export async function detectCodebuddyBinary(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    existsFn = existsSync,
    execFn = execProcess,
    spawnFn = spawn,
    probeTimeoutMs = CODEBUDDY_PROBE_TIMEOUT_MS,
    now = () => Date.now()
  } = opts;

  const cacheKey = buildCacheKey({ platform, arch, home, env });
  if (!force) {
    const cached = binaryCache.get(cacheKey);
    if (cached && now() - cached.at < CODEBUDDY_BINARY_CACHE_TTL_MS) {
      return { ...cached.value };
    }
  }

  const codebuddyHome = resolveCodebuddyHome({ home, env, platform });
  const hasCodebuddyHome = safeExists(existsFn, codebuddyHome);
  const childEnv = await buildCodebuddyChildEnv(env, { home });
  const runCmd = (cmd, args, cmdOpts = {}) => execFn(cmd, args, {
    env: childEnv,
    platform,
    spawnFn,
    ...cmdOpts
  });

  const candidates = [];
  const seen = new Set();
  const addCandidate = (binPath, source, fromPath, checkExists) => {
    const trimmed = typeof binPath === 'string' ? binPath.trim() : '';
    if (!trimmed) return;
    const dedupKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    candidates.push({ path: trimmed, source, fromPath, checkExists });
  };

  const probeCandidate = async cand => {
    if (cand.checkExists && !safeExists(existsFn, cand.path)) return null;
    const probe = await runCmd(cand.path, ['--version'], { timeoutMs: probeTimeoutMs });
    if (probe && probe.ok === true && probe.exitCode === 0) {
      const detected = {
        available: true,
        path: cand.path,
        version: parseVersionString(probe.stdout, probe.stderr),
        source: cand.source,
        fromPath: cand.fromPath,
        hasCodebuddyHome
      };
      binaryCache.set(cacheKey, { at: now(), value: detected });
      return { ...detected };
    }
    return null;
  };

  if (platform === 'win32') {
    const whereRes = await runCmd('where.exe', ['codebuddy'], { timeoutMs: probeTimeoutMs });
    if (whereRes?.ok && whereRes.stdout) {
      const lines = whereRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      lines.sort((a, b) => {
        const aExe = a.toLowerCase().endsWith('.exe') ? 0 : 1;
        const bExe = b.toLowerCase().endsWith('.exe') ? 0 : 1;
        return aExe - bExe;
      });
      for (const line of lines) {
        const lower = line.toLowerCase();
        if (lower.endsWith('.exe') || lower.endsWith('.com') || lower.endsWith('.cmd') || lower.endsWith('.bat')) {
          addCandidate(line, 'codebuddy-cli', true, false);
          continue;
        }
        const shimDir = line.includes('\\') ? win32.dirname(line) : dirname(line);
        addWindowsShimCandidates(shimDir, { fromPath: true, addCandidate });
      }
      while (candidates.length) {
        const hit = await probeCandidate(candidates.shift());
        if (hit) return hit;
      }
    }

    const localAppData = (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : win32.join(home, 'AppData', 'Local');
    addCandidate(win32.join(localAppData, 'codebuddy', 'codebuddy.exe'), 'codebuddy-cli', false, true);
    addCandidate(win32.join(localAppData, 'Programs', 'codebuddy', 'codebuddy.exe'), 'codebuddy-cli', false, true);
    addCandidate(win32.join(home, '.local', 'bin', 'codebuddy.exe'), 'codebuddy-cli', false, true);
    const appData = (typeof env?.APPDATA === 'string' && env.APPDATA.trim())
      ? env.APPDATA.trim()
      : win32.join(home, 'AppData', 'Roaming');
    addWindowsShimCandidates(win32.join(appData, 'npm'), { fromPath: false, addCandidate });
  } else {
    const whichRes = await runCmd('which', ['codebuddy'], { timeoutMs: probeTimeoutMs });
    if (whichRes?.ok && whichRes.stdout) {
      const lines = whichRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      for (const line of lines) {
        addCandidate(line, 'codebuddy-cli', true, false);
      }
    }

    addCandidate(posix.join(home, '.local', 'bin', 'codebuddy'), 'codebuddy-cli', false, true);
    if (platform === 'darwin') {
      addCandidate('/opt/homebrew/bin/codebuddy', 'codebuddy-cli', false, true);
    }
    addCandidate('/usr/local/bin/codebuddy', 'codebuddy-cli', false, true);
    addCandidate(posix.join(home, '.npm-global', 'bin', 'codebuddy'), 'codebuddy-cli', false, true);
  }

  for (const cand of candidates) {
    const hit = await probeCandidate(cand);
    if (hit) return hit;
  }

  const unavailable = {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false,
    hasCodebuddyHome
  };
  binaryCache.set(cacheKey, { at: now(), value: unavailable });
  return { ...unavailable };
}

export function parseCodebuddyHelpModels(helpText) {
  if (typeof helpText !== 'string' || !helpText) return [];
  const modelLineIdx = helpText.search(/--model\s+<[^>]+>/);
  const scope = modelLineIdx >= 0 ? helpText.slice(modelLineIdx, modelLineIdx + 4096) : helpText;
  const match = /Currently supported:\s*\(([\s\S]*?)\)/i.exec(scope);
  if (!match) return [];
  const seen = new Set();
  const out = [];
  for (const raw of match[1].split(',')) {
    const slug = raw.trim();
    if (!slug || !isValidCodebuddyModel(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

export function readCodebuddyConfigDefaultModel({
  home = homedir(),
  proxyUrl = '',
  proxyBypass = '',
  env = process.env,
  existsFn = existsSync,
  readFileFn = readFileSync,
  statFn
} = {}) {
  const settingsPath = join(resolveCodebuddyHome({ home, env }), 'settings.json');
  if (!safeExists(existsFn, settingsPath)) return '';
  try {
    if (typeof statFn === 'function' || readFileFn === readFileSync) {
      const stat = typeof statFn === 'function' ? statFn : statSync;
      if (stat(settingsPath).size > MAX_SETTINGS_BYTES) return '';
    }
    const raw = String(readFileFn(settingsPath, 'utf8') || '');
    if (Buffer.byteLength(raw, 'utf8') > MAX_SETTINGS_BYTES) return '';
    const parsed = JSON.parse(raw);
    const candidate = typeof parsed?.model === 'string' ? parsed.model.trim() : '';
    return isValidCodebuddyModel(candidate) ? candidate : '';
  } catch {
    return '';
  }
}

function sanitizeCodebuddyText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s*[\u00b7\u2022\u2027\u30fb]\s*/gu, ' - ').trim();
}

function normalizePositiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseCodebuddyModelReasoning(raw) {
  const reasoning = raw?.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : null;
  const rawDefault = typeof reasoning?.defaultEffort === 'string'
    ? reasoning.defaultEffort.trim()
    : (typeof reasoning?.effort === 'string' ? reasoning.effort.trim() : '');
  const defaultReasoningEffort = isValidCodebuddyEffort(rawDefault) ? rawDefault : '';

  if (Array.isArray(reasoning?.supportedEfforts)) {
    const seen = new Set();
    const list = [];
    for (const item of reasoning.supportedEfforts) {
      const slug = typeof item === 'string' ? item.trim() : '';
      if (!slug || !isValidCodebuddyEffort(slug) || seen.has(slug)) continue;
      seen.add(slug);
      list.push({ reasoningEffort: slug, description: '' });
    }
    if (defaultReasoningEffort && !seen.has(defaultReasoningEffort)) {
      list.push({ reasoningEffort: defaultReasoningEffort, description: '' });
    }
    return {
      supportsReasoning: list.length > 0,
      defaultReasoningEffort,
      supportedReasoningEfforts: list
    };
  }

  if (defaultReasoningEffort) {
    return {
      supportsReasoning: true,
      defaultReasoningEffort,
      supportedReasoningEfforts: [{ reasoningEffort: defaultReasoningEffort, description: '' }]
    };
  }

  if (raw?.supportsReasoning === false) {
    return {
      supportsReasoning: false,
      defaultReasoningEffort: '',
      supportedReasoningEfforts: []
    };
  }

  return {
    supportsReasoning: null,
    defaultReasoningEffort: '',
    supportedReasoningEfforts: null
  };
}

export function readCodebuddyLocalStorageMetadata({
  home = homedir(),
  proxyUrl = '',
  proxyBypass = '',
  env = process.env,
  existsFn = existsSync,
  readdirFn = readdirSync,
  readFileFn = readFileSync,
  statFn
} = {}) {
  const storageDir = join(resolveCodebuddyHome({ home, env }), 'local_storage');
  if (!safeExists(existsFn, storageDir)) return { slugs: [], metaByModel: new Map() };
  let entries = [];
  try {
    entries = readdirFn(storageDir);
  } catch {
    return { slugs: [], metaByModel: new Map() };
  }

  const statReader = typeof statFn === 'function' ? statFn : (readFileFn === readFileSync ? statSync : null);
  const candidates = entries
    .map(entry => (typeof entry === 'string' ? entry : entry?.name))
    .filter(name => typeof name === 'string' && name.endsWith('.info'))
    .map(name => {
      const filePath = join(storageDir, name);
      let mtimeMs = 0;
      let size = -1;
      if (statReader) {
        try {
          const st = statReader(filePath);
          size = Number(st?.size);
          mtimeMs = Number(st?.mtimeMs) || 0;
        } catch {}
      }
      return { name, filePath, mtimeMs, size };
    })
    .filter(item => item.size < 0 || item.size <= MAX_LOCAL_STORAGE_BYTES)
    .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.name.localeCompare(b.name)))
    .slice(0, MAX_LOCAL_STORAGE_FILES);

  const seen = new Set();
  const slugs = [];
  const metaByModel = new Map();

  const addSlug = rawSlug => {
    const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
    if (!slug || !isValidCodebuddyModel(slug) || seen.has(slug)) return;
    seen.add(slug);
    slugs.push(slug);
  };

  const collectAgentModels = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.data?.agents)) {
      for (const agent of node.data.agents) {
        if (!agent || !Array.isArray(agent.models)) continue;
        for (const m of agent.models) addSlug(m);
      }
    }
  };

  const collectGzippedModels = payload => {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.models)) return;
    for (const rawModel of payload.models) {
      if (!rawModel || typeof rawModel !== 'object') continue;
      const id = typeof rawModel.id === 'string' ? rawModel.id.trim() : '';
      if (!id || id === 'default' || !isValidCodebuddyModel(id)) continue;
      const maxInputTokens = normalizePositiveInt(rawModel.maxInputTokens);
      const maxAllowedSize = normalizePositiveInt(rawModel.maxAllowedSize);
      // Skip image/video/auxiliary entries that lack a text token window.
      if (!maxInputTokens && !maxAllowedSize) continue;

      addSlug(id);
      if (metaByModel.has(id)) continue;

      const displayName = sanitizeCodebuddyText(rawModel.name) || id;
      const credits = sanitizeCodebuddyText(rawModel.credits);
      const descEn = sanitizeCodebuddyText(rawModel.descriptionEn);
      const description = [credits, descEn].filter(Boolean).join(' - ');
      const reasoningInfo = parseCodebuddyModelReasoning(rawModel);

      metaByModel.set(id, {
        model: id,
        displayName,
        credits,
        description,
        contextWindow: maxAllowedSize || maxInputTokens || null,
        isDefault: Boolean(rawModel.isDefault || rawModel.default),
        supportsReasoning: reasoningInfo.supportsReasoning,
        defaultReasoningEffort: reasoningInfo.defaultReasoningEffort,
        supportedReasoningEfforts: reasoningInfo.supportedReasoningEfforts
      });
    }
  };

  for (const { filePath } of candidates) {
    try {
      const raw = String(readFileFn(filePath, 'utf8') || '').trim();
      if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_LOCAL_STORAGE_BYTES) continue;
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string' && parsed.startsWith('H4sI')) {
        const unzipped = gunzipSync(Buffer.from(parsed, 'base64'), { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8');
        const decoded = JSON.parse(unzipped);
        collectGzippedModels(decoded);
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      collectAgentModels(parsed);
      if (!Array.isArray(parsed)) {
        for (const val of Object.values(parsed)) {
          collectAgentModels(val);
        }
      }
    } catch {
      // Ignore malformed/unreadable storage files
    }
  }
  return { slugs, metaByModel };
}

export function readCodebuddyLocalStorageCatalog(opts = {}) {
  return readCodebuddyLocalStorageMetadata(opts).slugs;
}

// Fallback credit multipliers for known CodeBuddy models. Local storage metadata
// always wins; this map only fills gaps when metadata is missing.
const CODEBUDDY_MODEL_CREDITS_FALLBACK = Object.freeze({
  'hy4std': '0.29',
  'hy4flash-free': '0.00',
  'hy4flash': '0.03',
  'minimax-m4': '0.35',
  'deepseek-v4.1-flash': '0.11',
  'glm-5.4': '0.69',
  'glm-5.3': '0.69',
  'glm-5.3-flash': '0.08',
  'glm-5.3-flashx': '0.19',
  'glm-5.2': '0.79',
  'space-bunny': '0.08',
  'minimax-m3.1-flash': '0.08',
  'minimax-m3-pay': '0.25',
  'kimi-k3.1-pro-highspeed': '1.56',
  'kimi-k3.1-pro': '0.97',
  'kimi-k3-2': '1.62',
  'kimi-k2.8-preview': '0.77',
  'deepseek-v4-pro': '0.51',
  'step-5': '0.33',
  'mimo-v2.6-pro': '0.13',
  'deepseek-v4-flash': '0.17',
  'deepseek-v3-2-volc': '0.29',
  'minimax-m2.5': '0.18',
  'glm-5.0': '0.80',
  'glm-5.0-turbo': '0.95',
  'glm-4.7': '0.23',
  'glm-4.6': '0.23',
  'glm-4.6v': '0.11',
  'kimi-k2.5': '0.45',
  'kimi-k2-thinking': '0.54',
  'hy4-preview-x': '0.29',
  'hunyuan-chat': '0.10',
  'minimax-m2.7': '0.26',
  'step-5-preview': '0.33'
});

function fallbackCodebuddyCredits(slug) {
  const key = String(slug || '').trim().toLowerCase();
  if (!key || !Object.hasOwn(CODEBUDDY_MODEL_CREDITS_FALLBACK, key)) return '';
  return `x${CODEBUDDY_MODEL_CREDITS_FALLBACK[key]} credits`;
}

function normalizeCodebuddyModelEntry(slug, defaultModel, meta = null) {
  const fallbackCredits = fallbackCodebuddyCredits(slug);
  const credits = meta?.credits || fallbackCredits;
  const description = meta?.description || fallbackCredits;
  const supported = Array.isArray(meta?.supportedReasoningEfforts)
    ? meta.supportedReasoningEfforts.map(e => ({ reasoningEffort: e.reasoningEffort, description: e.description || '' }))
    : CODEBUDDY_REASONING_EFFORTS.map(effort => ({ reasoningEffort: effort, description: '' }));
  const entry = {
    model: slug,
    displayName: meta?.displayName || slug,
    description,
    ...(credits ? { credits } : {}),
    isDefault: Boolean(defaultModel && slug === defaultModel),
    defaultReasoningEffort: meta?.defaultReasoningEffort || '',
    supportedReasoningEfforts: supported,
    contextWindow: meta?.contextWindow ?? null
  };
  if (meta?.supportsReasoning === false) {
    entry.supportsReasoning = false;
  }
  return entry;
}

export async function listCodebuddyModels(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    existsFn = existsSync,
    readdirFn = readdirSync,
    readFileFn = readFileSync,
    statFn,
    execFn = execProcess,
    spawnFn = spawn,
    detectFn,
    probeTimeoutMs = CODEBUDDY_PROBE_TIMEOUT_MS,
    helpTimeoutMs = CODEBUDDY_HELP_TIMEOUT_MS,
    now = () => Date.now()
  } = opts;

  const cacheKey = buildCacheKey({ platform, arch, home, env });
  if (!force) {
    const cached = modelsCache.get(cacheKey);
    const ttl = cached?.ttlMs || CODEBUDDY_MODELS_CACHE_TTL_MS;
    if (cached && now() - cached.at < ttl) {
      return structuredClone(cached.value);
    }
  }

  const detected = typeof detectFn === 'function'
    ? await detectFn({ force, home, env, platform, arch, existsFn, execFn, spawnFn, probeTimeoutMs, now })
    : await detectCodebuddyBinary({ force, home, env, platform, arch, existsFn, execFn, spawnFn, probeTimeoutMs, now });

  if (!detected?.available) {
    const unavailable = {
      available: false,
      path: '',
      version: '',
      source: '',
      fromPath: false,
      hasCodebuddyHome: Boolean(detected?.hasCodebuddyHome),
      catalogSource: '',
      defaultModel: '',
      defaultEffort: '',
      models: []
    };
    modelsCache.set(cacheKey, { at: now(), ttlMs: CODEBUDDY_MODELS_CACHE_TTL_MS, value: unavailable });
    return structuredClone(unavailable);
  }

  const childEnv = await buildCodebuddyChildEnv(env, { home });
  let slugs = [];
  let catalogSource = '';

  const helpRes = await execFn(detected.path, ['--help'], {
    env: childEnv,
    timeoutMs: helpTimeoutMs,
    maxBytes: MAX_HELP_BYTES,
    spawnFn
  });
  if (helpRes?.ok && helpRes.stdout) {
    slugs = parseCodebuddyHelpModels(helpRes.stdout);
    if (slugs.length > 0) catalogSource = 'cli-help';
  }

  const localStorageMeta = readCodebuddyLocalStorageMetadata({ home, env, existsFn, readdirFn, readFileFn, statFn });
  if (slugs.length === 0) {
    slugs = localStorageMeta.slugs;
    if (slugs.length > 0) catalogSource = 'local-storage';
  }

  let defaultModel = readCodebuddyConfigDefaultModel({ home, env, existsFn, readFileFn, statFn });
  if (!defaultModel) {
    for (const slug of slugs) {
      if (localStorageMeta.metaByModel.get(slug)?.isDefault) {
        defaultModel = slug;
        break;
      }
    }
  }
  if (defaultModel && !slugs.includes(defaultModel)) {
    slugs = [defaultModel, ...slugs];
  }

  const models = slugs.map(slug => normalizeCodebuddyModelEntry(slug, defaultModel, localStorageMeta.metaByModel.get(slug) || null));
  const defaultEntry = defaultModel ? models.find(m => m.model === defaultModel) : null;
  const payload = {
    available: true,
    path: detected.path,
    version: detected.version,
    source: detected.source || 'codebuddy-cli',
    fromPath: Boolean(detected.fromPath),
    hasCodebuddyHome: Boolean(detected.hasCodebuddyHome),
    catalogSource,
    defaultModel,
    defaultEffort: defaultEntry?.defaultReasoningEffort || '',
    models
  };
  const ttlMs = models.length === 0 ? CODEBUDDY_MODELS_DEGRADED_CACHE_TTL_MS : CODEBUDDY_MODELS_CACHE_TTL_MS;
  modelsCache.set(cacheKey, { at: now(), ttlMs, value: payload });
  return structuredClone(payload);
}

export function buildCodebuddyPermissionArgs(permission = 'read-only', { disableAllTools = false } = {}) {
  if (disableAllTools) {
    return ['--permission-mode', 'dontAsk', '--tools', ''];
  }
  if (permission === 'full-access') {
    return ['--permission-mode', 'bypassPermissions'];
  }
  if (permission === 'workspace-exec') {
    return ['--permission-mode', 'auto'];
  }
  if (permission === 'workspace-write') {
    return [
      '--permission-mode', 'acceptEdits',
      '--tools', 'Read,Glob,Grep,Edit,Write,NotebookEdit,LSP',
      '--disallowedTools', 'Bash,PowerShell'
    ];
  }
  return [
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Glob,Grep,LSP',
    '--disallowedTools', 'Write,Edit,NotebookEdit,Bash,PowerShell,Agent,WebFetch,WebSearch'
  ];
}

function quoteCommandExe(binPath, platform = process.platform) {
  const cleanBin = typeof binPath === 'string' ? binPath.trim() : '';
  if (!cleanBin) return 'codebuddy';
  if (platform === 'win32') {
    return `"${cleanBin.replaceAll('"', '\\"')}"`;
  }
  if (/^[a-zA-Z0-9_./:-]+$/.test(cleanBin)) return cleanBin;
  return `'${cleanBin.replaceAll("'", "'\\''")}'`;
}

export function buildCodebuddyResumeCommand({ binPath = '', fromPath = false, sessionId = '', platform = process.platform } = {}) {
  const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleanId || !isValidCodebuddySessionId(cleanId)) return '';
  const exe = fromPath ? 'codebuddy' : quoteCommandExe(binPath, platform);
  return `${exe} --resume ${cleanId}`;
}

function canonicalRealPath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    const parent = dirname(targetPath);
    if (parent && parent !== targetPath) {
      try {
        return join(realpathSync(parent), targetPath.slice(parent.length).replace(/^[\\/]+/, ''));
      } catch {
        return targetPath;
      }
    }
    return targetPath;
  }
}

function isPathWithinWorkspace(cwd, filePath) {
  if (typeof cwd !== 'string' || !cwd.trim() || typeof filePath !== 'string' || !filePath.trim()) {
    return false;
  }
  try {
    const realCwd = canonicalRealPath(resolve(cwd));
    const target = canonicalRealPath(resolve(realCwd, filePath.trim()));
    const rel = relative(realCwd, target);
    return !(/^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel));
  } catch {
    return false;
  }
}

function normalizeRelativeFilePath(cwd, filePath) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return '';
  if (isAbsolute(raw) && cwd) {
    try {
      const rel = relative(resolve(cwd), resolve(raw)).replaceAll('\\', '/');
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
    } catch {}
  }
  return raw.replaceAll('\\', '/').replace(/^\.\//, '');
}

function splitDiffLines(text) {
  if (!text) return [];
  const normalized = String(text).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function computeSimpleLineDiff(beforeText = '', afterText = '') {
  if (beforeText === afterText) return { added: 0, removed: 0 };
  const a = splitDiffLines(beforeText);
  const b = splitDiffLines(afterText);
  if (a.length === 0) return { added: b.length, removed: 0 };
  if (b.length === 0) return { added: 0, removed: a.length };

  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start += 1;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length === 0) return { added: midB.length, removed: 0 };
  if (midB.length === 0) return { added: 0, removed: midA.length };

  const counts = new Map();
  for (const line of midA) counts.set(line, (counts.get(line) || 0) + 1);
  let common = 0;
  for (const line of midB) {
    const c = counts.get(line) || 0;
    if (c > 0) {
      common += 1;
      counts.set(line, c - 1);
    }
  }
  return {
    added: Math.max(0, midB.length - common),
    removed: Math.max(0, midA.length - common)
  };
}

function sanitizeToolArgs(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [key, val] of Object.entries(input)) {
    if (typeof val === 'string') {
      out[key] = truncateText(val, MAX_TOOL_ARG_PREVIEW_CHARS);
    } else if (Array.isArray(val)) {
      out[key] = val.slice(0, 50).map(item => (typeof item === 'string' ? truncateText(item, 512) : item));
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function unwrapToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string' && part) parts.push(part);
      else if (part && typeof part === 'object' && typeof part.text === 'string' && part.text) {
        parts.push(part.text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return content !== undefined && content !== null ? JSON.stringify(content) : '';
}

function normalizeUsageFields(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Math.max(0, Math.round(Number(raw.input_tokens ?? raw.inputTokens ?? 0) || 0));
  const cachedInputTokens = Math.max(
    0,
    Math.round(Number(raw.cache_read_input_tokens ?? raw.cached_input_tokens ?? raw.cachedInputTokens ?? 0) || 0)
  );
  const outputTokens = Math.max(0, Math.round(Number(raw.output_tokens ?? raw.outputTokens ?? 0) || 0));
  const totalTokens = Math.max(
    inputTokens + outputTokens,
    Math.round(Number(raw.total_tokens ?? raw.totalTokens ?? 0) || 0)
  );
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens };
}

function extractContextWindowFromModelUsage(modelUsage) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  for (const entry of Object.values(modelUsage)) {
    if (!entry || typeof entry !== 'object') continue;
    const cw = entry.contextWindow ?? entry.context_window ?? entry.maxContextWindow;
    if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) {
      return Math.floor(cw);
    }
  }
  return null;
}

export async function runCodebuddyExec({
  binPath,
  fromPath = false,
  prompt,
  systemPrompt = '',
  cwd = process.cwd(),
  permission = 'read-only',
  disableAllTools = false,
  model = '',
  reasoningEffort = '',
  ephemeral = false,
  maxSteps = 0,
  sessionId = '',
  timeoutMs = 1_800_000,
  idleTimeoutMs = 900_000,
  maxStdoutLineBytes = MAX_STDOUT_LINE_BYTES,
  signal,
  onStepUpdate,
  home = homedir(),
  proxyUrl = '',
  proxyBypass = '',
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  now = () => Date.now()
} = {}) {
  if (typeof binPath !== 'string' || !binPath.trim() || CONTROL_CHARS_RE.test(binPath)) {
    throw makeCodedError('invalid-codebuddy-binary', 'Valid CodeBuddy binary path is required');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeCodedError('prompt-required', 'Prompt must be a non-empty string');
  }

  const cleanBin = binPath.trim();
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && !isValidCodebuddyModel(cleanModel)) {
    throw makeCodedError('invalid-model', `Invalid CodeBuddy model slug: ${cleanModel}`);
  }

  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  if (cleanEffort && !isValidCodebuddyEffort(cleanEffort)) {
    throw makeCodedError('invalid-reasoning-effort', `Invalid reasoning effort: ${cleanEffort}`);
  }

  const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (cleanSessionId && !isValidCodebuddySessionId(cleanSessionId)) {
    throw makeCodedError('invalid-session-id', `Invalid CodeBuddy session ID: ${cleanSessionId}`);
  }

  const isEphemeral = Boolean(ephemeral);
  const cleanSystemPrompt = typeof systemPrompt === 'string' ? systemPrompt.trim() : '';
  const cleanMaxTurns = (Number.isFinite(Number(maxSteps)) && Number(maxSteps) > 0)
    ? Math.floor(Number(maxSteps))
    : 0;

  const promptSafety = checkSafetyGuard({ prompt, path: cwd, cwd, home });
  if (!promptSafety.allowed) {
    throw makeCodedError(promptSafety.code, promptSafety.reason);
  }

  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--strict-mcp-config',
    ...buildCodebuddyPermissionArgs(permission, { disableAllTools }),
    ...(isEphemeral ? ['--no-session-persistence'] : []),
    ...(cleanSessionId ? ['--resume', cleanSessionId] : []),
    ...(cleanModel ? ['--model', cleanModel] : []),
    ...(cleanEffort ? ['--effort', cleanEffort] : []),
    ...(cleanSystemPrompt ? ['--append-system-prompt', cleanSystemPrompt] : []),
    ...(cleanMaxTurns > 0 ? ['--max-turns', String(cleanMaxTurns)] : [])
  ];

  if (signal?.aborted) throw createAbortError(signal.reason);
  const pendingEnv = resolveCodebuddyChildEnv(env, { home, proxyUrl, proxyBypass });
  const childEnv = pendingEnv instanceof Promise ? await pendingEnv : pendingEnv;

  return await new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(createAbortError(signal.reason));
      return;
    }

    const startedAt = now();
    let settled = false;
    let timedOut = false;
    let stalledOut = false;
    let aborted = false;
    let timer = null;
    let idleTimer = null;
    let termination;
    let stdinWriteError = null;
    let stdoutBuf = '';
    let discardingOversizedLine = false;
    let boundaryViolation = null;
    let stderrText = '';

    let codebuddySessionId = cleanSessionId;
    let resolvedModel = cleanModel;
    let resumeCommand = (!isEphemeral && codebuddySessionId)
      ? buildCodebuddyResumeCommand({ binPath: cleanBin, fromPath, sessionId: codebuddySessionId, platform })
      : '';
    let finalText = '';
    let phase = 'starting';
    let resultReceived = false;
    let resultError = '';
    let eventContextWindow = null;
    let lastInputTokens = 0;
    let lastCachedTokens = 0;
    let completedUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let durationApiMs = 0;

    const steps = [];
    const pendingToolMap = new Map();
    const touchedMap = new Map();
    let toolCounter = 0;

    const getOrCreateStep = ({ startNew = false } = {}) => {
      if (startNew || steps.length === 0) {
        const next = { index: steps.length + 1, thinking: '', text: '', toolCalls: [] };
        steps.push(next);
        return next;
      }
      return steps[steps.length - 1];
    };

    const recordTouched = (relPath, added = 0, removed = 0) => {
      if (!relPath) return;
      const prev = touchedMap.get(relPath) || { path: relPath, added: 0, removed: 0 };
      touchedMap.set(relPath, {
        path: relPath,
        added: prev.added + (Number(added) || 0),
        removed: prev.removed + (Number(removed) || 0)
      });
    };

    const buildTouchedSummary = () => {
      const touchedFiles = [];
      let totalAdded = 0;
      let totalRemoved = 0;
      for (const entry of touchedMap.values()) {
        touchedFiles.push({ ...entry });
        totalAdded += entry.added;
        totalRemoved += entry.removed;
      }
      return { touchedFiles, totalAdded, totalRemoved };
    };

    const getTelemetryFields = durationMs => {
      const resolvedMax = eventContextWindow;
      let codebuddyContextWindow = null;
      if (lastInputTokens > 0 || (resolvedMax && resolvedMax > 0)) {
        const usedTokens = Math.max(0, lastInputTokens);
        const cachedTokens = usedTokens > 0 ? Math.min(usedTokens, Math.max(0, lastCachedTokens)) : 0;
        const newInputTokens = Math.max(0, usedTokens - cachedTokens);
        const usedPercent = (resolvedMax && resolvedMax > 0 && usedTokens > 0)
          ? Math.min(100, Math.round((usedTokens / resolvedMax) * 1000) / 10)
          : 0;
        const cacheHitPercent = (usedTokens > 0 && cachedTokens > 0)
          ? Math.min(100, Math.round((cachedTokens / usedTokens) * 1000) / 10)
          : 0;
        if (usedTokens > 0) {
          codebuddyContextWindow = {
            usedTokens,
            cachedTokens,
            newInputTokens,
            ...(resolvedMax ? { maxTokens: resolvedMax } : {}),
            usedPercent,
            cacheHitPercent
          };
        }
      }

      const speedDenomMs = durationApiMs > 0 ? durationApiMs : durationMs;
      const speedTps = (speedDenomMs >= 500 && completedUsage.outputTokens > 0)
        ? Math.round((completedUsage.outputTokens / (speedDenomMs / 1000)) * 10) / 10
        : null;

      return {
        usage: { ...completedUsage },
        lastInputTokens,
        lastCachedTokens,
        contextWindow: resolvedMax,
        codebuddyContextWindow,
        speedTps
      };
    };

    const emitUpdate = (eventType, { includeSteps = true, dirtyStepIndex = -1 } = {}) => {
      if (typeof onStepUpdate !== 'function') return;
      const touch = buildTouchedSummary();
      const durationMs = Math.max(0, now() - startedAt);
      const tel = getTelemetryFields(durationMs);
      const startIndex = dirtyStepIndex >= 0 ? dirtyStepIndex : 0;
      const payloadSteps = includeSteps
        ? (dirtyStepIndex >= 0
          ? steps.slice(startIndex).map(s => ({
              index: s.index,
              thinking: s.thinking,
              text: s.text,
              toolCalls: s.toolCalls.map(tc => ({ ...tc }))
            }))
          : steps.map(s => ({
              index: s.index,
              thinking: s.thinking,
              text: s.text,
              toolCalls: s.toolCalls.map(tc => ({ ...tc }))
            })))
        : [];
      try {
        onStepUpdate({
          eventType,
          sessionId: codebuddySessionId,
          codebuddySessionId,
          resolvedModel,
          resumeCommand,
          phase,
          steps: payloadSteps,
          ...(dirtyStepIndex >= 0 ? { dirtyStepIndex } : {}),
          finalText,
          usage: tel.usage,
          lastInputTokens: tel.lastInputTokens,
          lastCachedTokens: tel.lastCachedTokens,
          contextWindow: tel.contextWindow,
          codebuddyContextWindow: tel.codebuddyContextWindow,
          speedTps: tel.speedTps,
          touchedFiles: touch.touchedFiles,
          totalAdded: touch.totalAdded,
          totalRemoved: touch.totalRemoved,
          durationMs
        });
      } catch {}
    };

    const handleEvent = ev => {
      if (!ev || typeof ev !== 'object') return;
      const evType = typeof ev.type === 'string' ? ev.type : '';
      const evSubtype = typeof ev.subtype === 'string' ? ev.subtype : '';

      if (typeof ev.session_id === 'string' && isValidCodebuddySessionId(ev.session_id)) {
        codebuddySessionId = ev.session_id.trim();
        resumeCommand = isEphemeral
          ? ''
          : buildCodebuddyResumeCommand({ binPath: cleanBin, fromPath, sessionId: codebuddySessionId, platform });
      }

      if (evType === 'system' && evSubtype === 'init') {
        if (typeof ev.model === 'string' && ev.model.trim()) {
          resolvedModel = ev.model.trim();
        }
        phase = 'thinking';
        emitUpdate('system.init');
        return;
      }

      if (evType === 'system' && evSubtype === 'usage_update') {
        const meta = (ev._meta && typeof ev._meta === 'object') ? ev._meta : {};
        const contextUsed = Number(meta['codebuddy.ai/contextUsed']);
        if (Number.isFinite(contextUsed) && contextUsed > 0) {
          lastInputTokens = Math.round(contextUsed);
        }
        const turnUsage = meta['codebuddy.ai/turnUsage'];
        if (turnUsage && typeof turnUsage === 'object') {
          const tot = normalizeUsageFields(turnUsage.total?.usage);
          if (tot) {
            completedUsage = tot;
          }
          const latestStage = turnUsage.stage?.usage
            || (Array.isArray(turnUsage.stages) && turnUsage.stages.length > 0
              ? turnUsage.stages[turnUsage.stages.length - 1]?.usage
              : null);
          const stageNorm = normalizeUsageFields(latestStage);
          if (stageNorm) {
            if (!(Number.isFinite(contextUsed) && contextUsed > 0) && stageNorm.inputTokens > 0) {
              lastInputTokens = stageNorm.inputTokens;
            }
            lastCachedTokens = stageNorm.cachedInputTokens;
          }
        }
        emitUpdate('system.usage_update', { includeSteps: false });
        return;
      }

      if (evType === 'assistant') {
        const msg = (ev.message && typeof ev.message === 'object') ? ev.message : {};
        if (typeof msg.model === 'string' && msg.model.trim() && !resolvedModel) {
          resolvedModel = msg.model.trim();
        }
        const msgUsage = normalizeUsageFields(msg.usage);
        if (msgUsage && msgUsage.inputTokens > 0) {
          lastInputTokens = msgUsage.inputTokens;
          lastCachedTokens = msgUsage.cachedInputTokens;
        }

        const blocks = Array.isArray(msg.content) ? msg.content : [];
        let changed = false;
        const firstDirtyIndex = Math.max(0, steps.length - 1);
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'thinking') {
            const thinkingText = typeof block.thinking === 'string' ? block.thinking : '';
            if (thinkingText) {
              const prev = steps[steps.length - 1];
              const startNew = Boolean(prev && (prev.toolCalls.length > 0 || prev.text));
              const step = getOrCreateStep({ startNew });
              step.thinking = truncateText(
                step.thinking ? `${step.thinking}\n\n${thinkingText}` : thinkingText,
                MAX_THINKING_CHARS
              );
              phase = 'thinking';
              changed = true;
            }
          } else if (block.type === 'tool_use') {
            toolCounter += 1;
            const rawName = String(block.name || 'tool');
            const mappedName = TOOL_NAME_MAP[rawName] || rawName;
            const input = (block.input && typeof block.input === 'object' && !Array.isArray(block.input))
              ? block.input
              : {};
            const rawPath = typeof input.file_path === 'string'
              ? input.file_path
              : (typeof input.path === 'string'
                ? input.path
                : (typeof input.notebook_path === 'string' ? input.notebook_path : ''));
            const toolCommand = typeof input.command === 'string'
              ? input.command
              : (typeof input.cmd === 'string' ? input.cmd : '');
            const toolSafety = checkSafetyGuard({
              command: toolCommand,
              paths: rawPath ? [rawPath] : [],
              cwd,
              home
            });
            if (!toolSafety.allowed) {
              boundaryViolation = {
                code: toolSafety.code,
                error: toolSafety.reason
              };
              phase = 'failed';
              termination?.terminate();
              return;
            }
            if ((permission === 'workspace-write' || permission === 'workspace-exec') && WRITE_TOOL_NAMES.has(rawName) && (!rawPath || !isPathWithinWorkspace(cwd, rawPath))) {
              boundaryViolation = {
                code: 'workspace-boundary-violation',
                error: `Blocked ${rawName} outside workspace cwd: ${rawPath || '(empty path)'}`
              };
              phase = 'failed';
              termination?.terminate();
              return;
            }
            const relPath = rawPath ? normalizeRelativeFilePath(cwd, rawPath) : '';

            let added = 0;
            let removed = 0;
            if (rawName === 'Edit' || rawName === 'NotebookEdit') {
              const oldStr = typeof input.old_string === 'string' ? input.old_string : '';
              const newStr = typeof input.new_string === 'string'
                ? input.new_string
                : (typeof input.new_source === 'string' ? input.new_source : '');
              const stats = computeSimpleLineDiff(oldStr, newStr);
              added = stats.added;
              removed = stats.removed;
            } else if (rawName === 'Write' && typeof input.content === 'string') {
              added = splitDiffLines(input.content).length;
            }

            const summaryTarget = relPath
              || (typeof input.command === 'string' ? input.command : '')
              || (typeof input.pattern === 'string' ? input.pattern : '')
              || (typeof input.query === 'string' ? input.query : '')
              || mappedName;

            const tcId = String(block.id || `codebuddy_tool_${toolCounter}`);
            const prev = steps[steps.length - 1];
            const step = getOrCreateStep({ startNew: Boolean(prev && prev.text) });
            const toolCall = {
              id: tcId,
              name: mappedName,
              args: sanitizeToolArgs(input),
              status: 'running',
              ok: undefined,
              summary: truncateText(summaryTarget, 200),
              output: '',
              path: relPath,
              added,
              removed,
              durationMs: 0
            };
            step.toolCalls.push(toolCall);
            pendingToolMap.set(tcId, {
              toolCall,
              startedAt: now(),
              rawName,
              filePath: relPath,
              added,
              removed
            });
            phase = 'tool';
            changed = true;
          } else if (block.type === 'text') {
            const msgText = typeof block.text === 'string' ? block.text : '';
            if (msgText) {
              finalText = msgText;
              const prev = steps[steps.length - 1];
              const step = getOrCreateStep({ startNew: Boolean(prev && prev.text) });
              step.text = truncateText(msgText, MAX_STEP_TEXT_CHARS);
              changed = true;
            }
          }
        }
        if (changed) emitUpdate('assistant', { dirtyStepIndex: firstDirtyIndex });
        return;
      }

      if (evType === 'user') {
        const msg = (ev.message && typeof ev.message === 'object') ? ev.message : {};
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        let changed = false;
        let minDirtyStepIndex = steps.length;
        for (const block of blocks) {
          if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
          const entry = pendingToolMap.get(String(block.tool_use_id || ''));
          if (!entry) continue;
          const ok = block.is_error !== true;
          const rawOut = unwrapToolResultText(block.content);
          const durationMs = Math.max(0, now() - entry.startedAt);
          entry.toolCall.status = ok ? 'completed' : 'failed';
          entry.toolCall.ok = ok;
          entry.toolCall.durationMs = durationMs;
          entry.toolCall.output = truncateText(rawOut, MAX_TOOL_OUTPUT_PREVIEW_CHARS);

          if (ok && WRITE_TOOL_NAMES.has(entry.rawName) && entry.filePath) {
            recordTouched(entry.filePath, entry.added, entry.removed);
            entry.toolCall.summary = `${entry.filePath} (+${entry.added} -${entry.removed})`;
          } else if (!ok) {
            entry.toolCall.summary = truncateText(rawOut || 'Tool call failed', 200);
          } else if (entry.rawName === 'Bash' || entry.rawName === 'PowerShell') {
            entry.toolCall.summary = `exit 0 (${durationMs}ms)`;
          }
          const ownerIdx = steps.findIndex(s => s.toolCalls.includes(entry.toolCall));
          if (ownerIdx >= 0 && ownerIdx < minDirtyStepIndex) minDirtyStepIndex = ownerIdx;
          pendingToolMap.delete(String(block.tool_use_id || ''));
          changed = true;
        }
        if (changed) emitUpdate('user.tool_result', { dirtyStepIndex: minDirtyStepIndex < steps.length ? minDirtyStepIndex : -1 });
        return;
      }

      if (evType === 'result') {
        resultReceived = true;
        const isErr = ev.is_error === true || (evSubtype && evSubtype !== 'success');
        if (isErr) {
          const errorsArr = Array.isArray(ev.errors)
            ? ev.errors.map(item => (typeof item === 'string' ? item.trim() : (item?.message ? String(item.message).trim() : ''))).filter(Boolean)
            : [];
          const explicitDetail = (typeof ev.result === 'string' && ev.result.trim())
            ? ev.result.trim()
            : (ev.error?.message
              || (typeof ev.error === 'string' && ev.error.trim() ? ev.error.trim() : '')
              || errorsArr.join('; '));
          const fallbackDetail = `CodeBuddy ended with ${evSubtype || 'error'}`;
          resultError = redactProxyCredentials(explicitDetail || fallbackDetail);
          if (!explicitDetail && stderrText.trim()) {
            resultError = redactProxyCredentials(`${fallbackDetail}: ${stderrText.trim()}`);
          }
          phase = 'failed';
        } else {
          if (typeof ev.result === 'string' && ev.result.trim()) {
            finalText = ev.result;
          }
          phase = 'completed';
        }

        const resUsage = normalizeUsageFields(ev.usage);
        if (resUsage) completedUsage = resUsage;

        const cw = extractContextWindowFromModelUsage(ev.modelUsage);
        if (cw !== null) eventContextWindow = cw;

        const metaCtxUsed = Number(ev._meta?.['codebuddy.ai/contextUsed']);
        if (Number.isFinite(metaCtxUsed) && metaCtxUsed > 0) {
          lastInputTokens = Math.round(metaCtxUsed);
        }
        const apiDur = Number(ev.duration_api_ms ?? ev.duration_ms);
        if (Number.isFinite(apiDur) && apiDur > 0) durationApiMs = apiDur;

        emitUpdate('result');
      }
    };

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      termination?.dispose();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    const onAbort = () => {
      aborted = true;
      termination.terminate();
    };

    let child;
    try {
      const launch = buildSpawnCommand(cleanBin, args, { platform, env: childEnv });
      child = spawnFn(launch.command, launch.args, {
        cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
        shell: launch.shell,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      });
    } catch (err) {
      finish(makeCodedError(err?.code || 'codebuddy-spawn-failed', `Failed to spawn CodeBuddy: ${redactProxyCredentials(err?.message || err)}`));
      return;
    }

    termination = manageWorkerTermination(child, completeChild);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        termination.terminate();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    const useIdleWatchdog = Number.isFinite(idleTimeoutMs)
      && idleTimeoutMs > 0
      && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || idleTimeoutMs < timeoutMs);
    const resetIdleTimer = () => {
      if (!useIdleWatchdog || settled || timedOut || aborted || stalledOut) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (timedOut || aborted) return;
        stalledOut = true;
        termination.terminate();
      }, idleTimeoutMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };
    resetIdleTimer();

    if (child.stdin) {
      child.stdin.on('error', err => {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') {
          termination.terminate();
        }
      });
      try {
        child.stdin.end(String(prompt), 'utf8', err => {
          if (err && !stdinWriteError) {
            stdinWriteError = err;
            if (err.code !== 'EPIPE') termination.terminate();
          }
        });
      } catch (err) {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') termination.terminate();
      }
    }

    const effectiveMaxStdoutLineBytes = (Number.isFinite(Number(maxStdoutLineBytes)) && Number(maxStdoutLineBytes) > 0)
      ? Math.floor(Number(maxStdoutLineBytes))
      : MAX_STDOUT_LINE_BYTES;

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      resetIdleTimer();
      let text = String(chunk || '');
      if (discardingOversizedLine) {
        const nlIdx = text.indexOf('\n');
        if (nlIdx < 0) return;
        text = text.slice(nlIdx + 1);
        discardingOversizedLine = false;
      }
      stdoutBuf += text;
      if (!stdoutBuf.includes('\n')) {
        if (Buffer.byteLength(stdoutBuf, 'utf8') > effectiveMaxStdoutLineBytes) {
          stdoutBuf = '';
          discardingOversizedLine = true;
        }
        return;
      }
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      if (stdoutBuf && Buffer.byteLength(stdoutBuf, 'utf8') > effectiveMaxStdoutLineBytes) {
        stdoutBuf = '';
        discardingOversizedLine = true;
      }
      for (const rawLine of lines) {
        if (Buffer.byteLength(rawLine, 'utf8') > effectiveMaxStdoutLineBytes) continue;
        const line = rawLine.trim();
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {
          // Ignore non-JSON stdout lines
        }
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      resetIdleTimer();
      if (stderrText.length < MAX_STDERR_CHARS) {
        stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
      }
    });

    child.once('error', err => {
      finish(makeCodedError(err?.code || 'codebuddy-spawn-failed', `CodeBuddy process error: ${redactProxyCredentials(err?.message || err)}`));
    });

    child.once('close', completeChild);
    function completeChild(code) {
      if (settled) return;
      const trailing = (!discardingOversizedLine && Buffer.byteLength(stdoutBuf, 'utf8') <= effectiveMaxStdoutLineBytes)
        ? stdoutBuf.trim()
        : '';
      if (trailing) {
        try {
          handleEvent(JSON.parse(trailing));
        } catch {}
      }

      const durationMs = Math.max(0, now() - startedAt);
      if (aborted) {
        finish(createAbortError(signal?.reason));
        return;
      }
      if (boundaryViolation) {
        const finalTel = getTelemetryFields(durationMs);
        const touch = buildTouchedSummary();
        finish(null, {
          ok: false,
          code: boundaryViolation.code,
          error: boundaryViolation.error,
          sessionId: codebuddySessionId,
          codebuddySessionId,
          resolvedModel,
          resumeCommand,
          ...(isEphemeral ? { ephemeral: true, resumable: false } : {}),
          text: finalText.trim(),
          steps,
          usage: finalTel.usage,
          lastInputTokens: finalTel.lastInputTokens,
          lastCachedTokens: finalTel.lastCachedTokens,
          contextWindow: finalTel.contextWindow,
          codebuddyContextWindow: finalTel.codebuddyContextWindow,
          speedTps: finalTel.speedTps,
          touchedFiles: touch.touchedFiles,
          totalAdded: touch.totalAdded,
          totalRemoved: touch.totalRemoved,
          durationMs
        });
        return;
      }
      if (stalledOut) {
        finish(makeCodedError('TIMEOUT', `CodeBuddy stalled with no activity for ${idleTimeoutMs}ms`, { name: 'TimeoutError' }));
        return;
      }
      if (timedOut) {
        finish(makeCodedError('TIMEOUT', `CodeBuddy timed out after ${timeoutMs}ms`, { name: 'TimeoutError' }));
        return;
      }

      const exitCode = typeof code === 'number' ? code : 1;
      if (stdinWriteError && !(stdinWriteError.code === 'EPIPE' && exitCode === 0)) {
        finish(makeCodedError(
          stdinWriteError.code || 'STDIN_WRITE_ERROR',
          `Failed writing prompt to CodeBuddy stdin: ${stdinWriteError.message || stdinWriteError}`
        ));
        return;
      }

      const succeeded = exitCode === 0 && !resultError && (resultReceived || Boolean(finalText.trim()));
      if (!succeeded) {
        let detail = resultError
          || stderrText.trim()
          || `CodeBuddy exited with code ${exitCode}`;
        if (
          resultError
          && /^CodeBuddy ended with [a-z0-9_-]+$/i.test(resultError)
          && stderrText.trim()
        ) {
          detail = `${resultError}: ${stderrText.trim()}`;
        }
        finish(makeCodedError('codebuddy-exec-failed', truncateText(redactProxyCredentials(detail), 500), { exitCode }));
        return;
      }

      const finalTel = getTelemetryFields(durationMs);
      const touch = buildTouchedSummary();
      finish(null, {
        ok: true,
        sessionId: codebuddySessionId,
        codebuddySessionId,
        resolvedModel,
        resumeCommand,
        ...(isEphemeral ? { ephemeral: true, resumable: false } : {}),
        text: finalText.trim(),
        steps,
        usage: finalTel.usage,
        lastInputTokens: finalTel.lastInputTokens,
        lastCachedTokens: finalTel.lastCachedTokens,
        contextWindow: finalTel.contextWindow,
        codebuddyContextWindow: finalTel.codebuddyContextWindow,
        speedTps: finalTel.speedTps,
        touchedFiles: touch.touchedFiles,
        totalAdded: touch.totalAdded,
        totalRemoved: touch.totalRemoved,
        durationMs
      });
    }
  });
}

const MAX_PROJECT_JSONL_BYTES = 32 * 1024 * 1024;
const MAX_CREDIT_FILE_CACHE_ENTRIES = 256;
const CODEBUDDY_QUOTA_CACHE_TTL_MS = 15_000;

function parseCodebuddyProjectJsonlCredits(rawText) {
  const entries = [];
  if (typeof rawText !== 'string' || !rawText.includes('"credit"')) return entries;
  for (const line of rawText.split('\n')) {
    if (!line || !line.includes('"credit"')) continue;
    try {
      const parsed = JSON.parse(line);
      const usage = parsed?.providerData?.rawUsage || parsed?.providerData?.usage || parsed?.usage;
      const credit = Number(usage?.credit);
      if (!Number.isFinite(credit) || credit <= 0) continue;
      const ts = Number(parsed?.timestamp);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const key = typeof parsed?.providerData?.messageId === 'string' && parsed.providerData.messageId
        ? parsed.providerData.messageId
        : (typeof parsed?.id === 'string' && parsed.id ? parsed.id : '');
      entries.push({ ts, key, credit });
    } catch {
      // Ignore malformed/partial JSONL lines
    }
  }
  return entries;
}

export function normalizeCodebuddyResetDay(value = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1;
  return Math.min(31, Math.max(1, Math.round(num)));
}

export function resolveCodebuddyCycleBounds(nowMs, resetDay = 1) {
  const currentMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const day = normalizeCodebuddyResetDay(resetDay);
  const d = new Date(currentMs);
  const clampedStart = (year, month) => {
    const lastDay = new Date(year, month + 1, 0).getDate();
    return new Date(year, month, Math.min(day, lastDay), 0, 0, 0, 0).getTime();
  };
  const thisMonthBoundary = clampedStart(d.getFullYear(), d.getMonth());
  const cycleStartMs = currentMs >= thisMonthBoundary
    ? thisMonthBoundary
    : clampedStart(d.getFullYear(), d.getMonth() - 1);
  const nextResetMs = currentMs >= thisMonthBoundary
    ? clampedStart(d.getFullYear(), d.getMonth() + 1)
    : thisMonthBoundary;
  return {
    cycleStartMs,
    nextResetMs,
    cycleStartAt: Math.floor(cycleStartMs / 1000),
    resetsAt: Math.floor(nextResetMs / 1000),
    resetDay: day
  };
}

export function readCodebuddyLocalCredits({
  home = homedir(),
  proxyUrl = '',
  proxyBypass = '',
  env = process.env,
  now = () => Date.now(),
  resetDay = 1,
  existsFn = existsSync,
  readdirFn = readdirSync,
  readFileFn = readFileSync,
  statFn,
  fileCache
} = {}) {
  const codebuddyHome = resolveCodebuddyHome({ home, env });
  if (!safeExists(existsFn, codebuddyHome)) return null;

  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const currentMs = Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  const d = new Date(currentMs);
  const dayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const { cycleStartMs, cycleStartAt, resetsAt, resetDay: normalizedResetDay } = resolveCodebuddyCycleBounds(currentMs, resetDay);

  const projectsDir = join(codebuddyHome, 'projects');
  if (!safeExists(existsFn, projectsDir)) {
    return { todayCredits: 0, monthCredits: 0, resetsAt, cycleStartAt, resetDay: normalizedResetDay, observedAt: currentMs };
  }

  let projectDirs = [];
  try {
    projectDirs = readdirFn(projectsDir);
  } catch {
    return { todayCredits: 0, monthCredits: 0, resetsAt, cycleStartAt, resetDay: normalizedResetDay, observedAt: currentMs };
  }

  const statReader = typeof statFn === 'function' ? statFn : (readFileFn === readFileSync ? statSync : null);
  const seenKeys = new Set();
  let todayCredits = 0;
  let monthCredits = 0;

  for (const dirEntry of projectDirs) {
    const dirName = typeof dirEntry === 'string' ? dirEntry : dirEntry?.name;
    if (!dirName) continue;
    const dirPath = join(projectsDir, dirName);
    let files = [];
    try {
      if (statReader) {
        const st = statReader(dirPath);
        if (typeof st?.isDirectory === 'function' && !st.isDirectory()) continue;
      }
      files = readdirFn(dirPath);
    } catch {
      continue;
    }

    for (const fileEntry of files) {
      const fileName = typeof fileEntry === 'string' ? fileEntry : fileEntry?.name;
      if (typeof fileName !== 'string' || !fileName.endsWith('.jsonl')) continue;
      const filePath = join(dirPath, fileName);
      let cacheStamp = '';
      if (statReader) {
        try {
          const st = statReader(filePath);
          if (typeof st?.isFile === 'function' && !st.isFile()) continue;
          const mtimeMs = Number(st?.mtimeMs);
          const size = Number(st?.size);
          if (Number.isFinite(size) && size > MAX_PROJECT_JSONL_BYTES) continue;
          if (Number.isFinite(mtimeMs) && mtimeMs > 0 && mtimeMs < cycleStartMs) continue;
          if (Number.isFinite(size) && Number.isFinite(mtimeMs)) {
            cacheStamp = `${filePath}:${size}:${mtimeMs}`;
          }
        } catch {
          continue;
        }
      }

      let entries = (fileCache && cacheStamp) ? fileCache.get(cacheStamp) : undefined;
      if (!entries) {
        try {
          const rawText = String(readFileFn(filePath, 'utf8') || '');
          if (Buffer.byteLength(rawText, 'utf8') > MAX_PROJECT_JSONL_BYTES) continue;
          entries = parseCodebuddyProjectJsonlCredits(rawText);
          if (fileCache && cacheStamp) {
            if (fileCache.size >= MAX_CREDIT_FILE_CACHE_ENTRIES) {
              const firstKey = fileCache.keys().next().value;
              if (firstKey !== undefined) fileCache.delete(firstKey);
            }
            fileCache.set(cacheStamp, entries);
          }
        } catch {
          continue;
        }
      }

      for (const item of entries) {
        if (item.ts < cycleStartMs) continue;
        if (item.key) {
          if (seenKeys.has(item.key)) continue;
          seenKeys.add(item.key);
        }
        monthCredits += item.credit;
        if (item.ts >= dayStartMs) todayCredits += item.credit;
      }
    }
  }

  return {
    todayCredits: Math.round(todayCredits * 100) / 100,
    monthCredits: Math.round(monthCredits * 100) / 100,
    resetsAt,
    cycleStartAt,
    resetDay: normalizedResetDay,
    observedAt: currentMs
  };
}

export function createCodebuddyQuotaReader({
  home = homedir(),
  proxyUrl = '',
  proxyBypass = '',
  env = process.env,
  now = Date.now,
  existsFn = existsSync,
  readdirFn = readdirSync,
  readFileFn = readFileSync,
  statFn
} = {}) {
  const fileCache = new Map();
  let sample = null;
  let lastScan = 0;
  let lastResetDay = null;
  let inFlight = null;

  async function refresh({ force = false, finishedAt = 0, resetDay = 1 } = {}) {
    const currentMs = typeof now === 'function' ? Number(now()) : Date.now();
    const normalizedResetDay = normalizeCodebuddyResetDay(resetDay);
    const resetDayChanged = lastResetDay !== null && normalizedResetDay !== lastResetDay;
    const expired = sample && Number.isFinite(sample.resetsAt) && currentMs >= sample.resetsAt * 1000;
    const needsScan = force
      || resetDayChanged
      || expired
      || !sample
      || (finishedAt > 0 && finishedAt > lastScan)
      || (currentMs - lastScan >= CODEBUDDY_QUOTA_CACHE_TTL_MS);

    if (needsScan) {
      lastScan = currentMs;
      lastResetDay = normalizedResetDay;
      const next = readCodebuddyLocalCredits({ home, env, now: currentMs, resetDay: normalizedResetDay, existsFn, readdirFn, readFileFn, statFn, fileCache });
      if (next !== null) sample = next;
    }
    return sample ? { ...sample } : null;
  }

  return function readCodebuddyQuota(opts = {}) {
    if (inFlight) {
      const resetDayChanged = lastResetDay !== null && normalizeCodebuddyResetDay(opts.resetDay) !== lastResetDay;
      return (opts.finishedAt && opts.finishedAt > lastScan) || resetDayChanged
        ? inFlight.then(() => readCodebuddyQuota(opts))
        : inFlight;
    }
    inFlight = refresh(opts).catch(() => (sample ? { ...sample } : null)).finally(() => { inFlight = null; });
    return inFlight;
  };
}
