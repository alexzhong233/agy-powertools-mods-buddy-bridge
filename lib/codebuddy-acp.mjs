/**
 * @author zhongzhaorui
 *
 * Zero-dependency JSON-RPC 2.0 ACP (Agent Client Protocol) stdio client
 * for `codebuddy --acp --acp-transport stdio`.
 */
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { buildCodebuddyChildEnv, buildCodebuddyResumeCommand } from './codebuddy-bridge.mjs';
import { checkSafetyGuard } from './safety-guard.mjs';
import { manageWorkerTermination } from './worker-process.mjs';

const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_QUESTION_TIMEOUT_MS = 120_000;
const MAX_TOOL_OUTPUT_CHARS = 4_000;
const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;
const RASTER_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
});
const MIME_BY_EXT = Object.freeze({
  ...RASTER_MIME_BY_EXT,
  '.svg': 'image/svg+xml'
});

const READ_KINDS = new Set(['read', 'search', 'glob', 'grep', 'fetch', 'list', 'inspect']);
const WRITE_KINDS = new Set(['edit', 'write', 'delete', 'move', 'patch', 'create', 'notebook_edit']);
const EXEC_KINDS = new Set(['execute', 'exec', 'bash', 'shell', 'command', 'terminal', 'powershell']);
const WRITE_NAME_RE = /\b(?:edit|write|delete|remove|move|rename|patch|create|notebook_edit|str_replace)\b/i;
const EXEC_NAME_RE = /\b(?:execute|exec|bash|shell|command|terminal|powershell|run_command|cmd)\b/i;
const READ_NAME_RE = /\b(?:read|search|glob|grep|list|find|fetch|inspect|view|lsp|get)\b/i;

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toCount(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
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

function isWithinWorkspace(cwd, filePath) {
  if (!str(cwd) || !str(filePath)) return false;
  try {
    const realCwd = canonicalRealPath(resolve(cwd));
    const target = canonicalRealPath(resolve(realCwd, str(filePath)));
    const rel = relative(realCwd, target);
    return !(rel.startsWith('..') && (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) || isAbsolute(rel));
  } catch {
    return false;
  }
}

function normalizeRelPath(cwd, filePath) {
  const raw = str(filePath);
  if (!raw) return '';
  if (isAbsolute(raw) && str(cwd)) {
    const rel = relative(resolve(cwd), resolve(raw)).replaceAll('\\', '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  }
  return raw.replaceAll('\\', '/').replace(/^\.\//, '');
}

function isWindowsBatchShim(binPath, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(str(binPath));
}

function buildAcpSpawn(binPath, args, { platform = process.platform, env = process.env } = {}) {
  if (!isWindowsBatchShim(binPath, platform)) {
    return { command: binPath, args, shell: false };
  }
  const comspec = str(env?.ComSpec) || str(env?.COMSPEC) || 'cmd.exe';
  const quote = value => {
    const s = String(value ?? '');
    if (!s) return '""';
    return /[\s"&|<>^()]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const line = [quote(binPath), ...(args || []).map(quote)].join(' ');
  return { command: comspec, args: ['/d', '/s', '/c', `"${line}"`], shell: false, windowsVerbatimArguments: true };
}

function makeRpcError(code, message, data) {
  const err = new Error(message || 'ACP JSON-RPC error');
  err.code = typeof code === 'string' ? code : 'acp-rpc-error';
  if (code !== undefined) err.rpcCode = code;
  if (data !== undefined) err.data = data;
  return err;
}

/** Create a bidirectional NDJSON JSON-RPC 2.0 client over stdio streams. */
export function createAcpClient({
  stdin,
  stdout,
  onNotification,
  onRequest,
  requestTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  maxLineBytes = MAX_ACP_LINE_BYTES
} = {}) {
  let nextId = 1;
  let closed = false;
  let buffer = '';
  const pending = new Map();

  const writeMsg = msg => {
    if (closed || !stdin || typeof stdin.write !== 'function') return false;
    try {
      stdin.write(`${JSON.stringify(msg)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  const rejectAll = err => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const handleMessage = msg => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined;
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;

    if (hasId && !hasMethod) {
      const entry = pending.get(String(msg.id));
      if (!entry) return;
      pending.delete(String(msg.id));
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(makeRpcError(msg.error.code, msg.error.message, msg.error.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasMethod && hasId) {
      Promise.resolve()
        .then(() => (typeof onRequest === 'function' ? onRequest(msg.method, msg.params, msg.id) : undefined))
        .then(
          result => writeMsg({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? null : result }),
          err => writeMsg({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: typeof err?.rpcCode === 'number' ? err.rpcCode : -32603, message: str(err?.message) || 'Handler error' }
          })
        );
      return;
    }

    if (hasMethod && typeof onNotification === 'function') {
      try { onNotification(msg.method, msg.params); } catch {}
    }
  };

  const onData = chunk => {
    if (closed) return;
    buffer += String(chunk);
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line || Buffer.byteLength(line, 'utf8') > maxLineBytes) continue;
      try {
        handleMessage(JSON.parse(line));
      } catch {
        // Ignore non-JSON diagnostic noise on stdout.
      }
    }
    if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes) buffer = '';
  };

  if (stdout) {
    stdout.setEncoding?.('utf8');
    stdout.on?.('data', onData);
  }

  return {
    request(method, params = {}, opts = {}) {
      if (closed) return Promise.reject(makeRpcError('acp-closed', 'ACP client is closed'));
      const id = nextId++;
      const timeout = opts.timeoutMs === 0 ? 0 : (Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : requestTimeoutMs);
      return new Promise((resolveReq, rejectReq) => {
        const timer = timeout > 0
          ? setTimeout(() => {
              pending.delete(String(id));
              rejectReq(makeRpcError('acp-timeout', `ACP request timed out: ${method}`));
            }, timeout)
          : null;
        timer?.unref?.();
        pending.set(String(id), { resolve: resolveReq, reject: rejectReq, timer });
        if (!writeMsg({ jsonrpc: '2.0', id, method, params })) {
          clearTimeout(timer);
          pending.delete(String(id));
          rejectReq(makeRpcError('acp-write-failed', `Failed to write ACP request: ${method}`));
        }
      });
    },
    notify(method, params = {}) {
      return writeMsg({ jsonrpc: '2.0', method, params });
    },
    respond(id, result) {
      return writeMsg({ jsonrpc: '2.0', id, result });
    },
    close(reason = 'ACP client closed') {
      if (closed) return;
      closed = true;
      stdout?.removeListener?.('data', onData);
      rejectAll(makeRpcError('acp-closed', reason));
    }
  };
}

function expandHomePath(rawPath, home = homedir()) {
  const p = str(rawPath);
  if (p === '~') return resolve(home || homedir());
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(resolve(home || homedir()), p.slice(2));
  return p;
}

function isAllowedAntigravityUploadedImage(absPath, home = homedir()) {
  try {
    const ext = extname(absPath).toLowerCase();
    if (!Object.hasOwn(RASTER_MIME_BY_EXT, ext)) return false;
    const lst = lstatSync(absPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    const realTarget = realpathSync(absPath);
    if (!Object.hasOwn(RASTER_MIME_BY_EXT, extname(realTarget).toLowerCase())) return false;
    const realHome = realpathSync(resolve(home || homedir()));
    const brainRoot = realpathSync(join(realHome, '.gemini', 'antigravity', 'brain'));
    const rel = relative(brainRoot, realTarget).replaceAll('\\', '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
    const parts = rel.split('/');
    return parts.length >= 3 && Boolean(parts[0]) && parts[1] === '.user_uploaded' && !parts.includes('..');
  } catch {
    return false;
  }
}

function readImageFileBlock(rawPath, { cwd, home, mimeType } = {}) {
  const expanded = expandHomePath(rawPath, home);
  const absPath = resolve(cwd || process.cwd(), expanded);
  const guard = checkSafetyGuard({ path: rawPath, cwd, home });
  const allowedUploaded = !guard.allowed && isAllowedAntigravityUploadedImage(absPath, home);
  if (!guard.allowed && !allowedUploaded) {
    const err = new Error(guard.reason);
    err.code = guard.code;
    throw err;
  }
  const ext = extname(absPath).toLowerCase();
  if (allowedUploaded && !Object.hasOwn(RASTER_MIME_BY_EXT, ext)) {
    const err = new Error(`Unsupported image attachment extension: ${ext || '(none)'}`);
    err.code = 'permission-denied';
    throw err;
  }
  const buf = readFileSync(absPath);
  const resolvedMime = str(mimeType) || MIME_BY_EXT[ext] || 'image/png';
  return { type: 'image', mimeType: resolvedMime, data: buf.toString('base64') };
}

/** Convert prompt text and optional image inputs into ACP `session/prompt` content blocks. */
export function buildAcpPromptBlocks(prompt, images = [], { cwd, home } = {}) {
  const blocks = [];
  if (typeof prompt === 'string' && prompt.length > 0) {
    blocks.push({ type: 'text', text: prompt });
  }
  if (!Array.isArray(images)) return blocks;

  for (const item of images) {
    if (!item) continue;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const m = DATA_URL_RE.exec(trimmed);
      if (m) blocks.push({ type: 'image', mimeType: m[1].toLowerCase(), data: m[2].replace(/\s+/g, '') });
      else blocks.push(readImageFileBlock(trimmed, { cwd, home }));
      continue;
    }
    if (typeof item !== 'object') continue;
    const rawData = str(item.data) || str(item.base64);
    if (rawData) {
      const dm = DATA_URL_RE.exec(rawData);
      if (dm) {
        blocks.push({ type: 'image', mimeType: dm[1].toLowerCase(), data: dm[2].replace(/\s+/g, '') });
      } else {
        const mimeType = str(item.mimeType) || str(item.mediaType) || 'image/png';
        blocks.push({ type: 'image', mimeType, data: rawData });
      }
      continue;
    }
    const url = str(item.dataUrl) || str(item.url);
    if (url) {
      const m = DATA_URL_RE.exec(url);
      if (m) blocks.push({ type: 'image', mimeType: m[1].toLowerCase(), data: m[2].replace(/\s+/g, '') });
      continue;
    }
    const filePath = str(item.path);
    if (filePath) {
      blocks.push(readImageFileBlock(filePath, { cwd, home, mimeType: item.mimeType }));
    }
  }
  return blocks;
}

function extractToolPaths(toolCall) {
  const paths = [];
  const push = value => {
    const s = str(value);
    if (s && !paths.includes(s)) paths.push(s);
  };
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) push(typeof loc === 'string' ? loc : loc?.path);
  }
  for (const src of [toolCall, toolCall?.rawInput, toolCall?.input]) {
    if (!src || typeof src !== 'object') continue;
    for (const key of ['path', 'filePath', 'file_path', 'target_file', 'notebook_path', 'directory', 'target']) {
      push(src[key]);
    }
  }
  return paths;
}

function extractToolCommand(toolCall) {
  for (const src of [toolCall, toolCall?.rawInput, toolCall?.input]) {
    if (!src || typeof src !== 'object') continue;
    for (const key of ['command', 'cmd', 'script']) {
      if (typeof src[key] === 'string' && src[key].trim()) return src[key].trim();
      if (Array.isArray(src[key]) && src[key].length) return src[key].map(String).join(' ').trim();
    }
  }
  return '';
}

function pickOption(options, kinds) {
  if (!Array.isArray(options) || options.length === 0) return null;
  for (const kind of kinds) {
    const hit = options.find(o => o && str(o.kind) === kind);
    if (hit) return hit;
  }
  return null;
}

/** Evaluate an ACP `session/request_permission` against the 4-tier + safety guardrails. */
export function evaluateAcpPermission({ toolCall = {}, options = [], permission = 'read-only', cwd, home } = {}) {
  const kind = str(toolCall?.kind).toLowerCase();
  const title = str(toolCall?.title) || str(toolCall?.name) || kind || 'tool';
  const paths = extractToolPaths(toolCall);
  const command = extractToolCommand(toolCall);
  const allowOpt = pickOption(options, ['allow_once', 'allow_always', 'allow']) || options.find(o => o?.optionId);
  const rejectOpt = pickOption(options, ['reject_once', 'reject_always', 'reject', 'deny']);

  // Safety guard always runs across all 4 tiers.
  const safety = checkSafetyGuard({
    ...(paths.length ? { paths } : {}),
    ...(command ? { command } : {}),
    cwd,
    home
  });
  if (!safety.allowed) {
    return { decision: 'deny', optionId: rejectOpt?.optionId || '', reason: safety.reason };
  }

  const isExec = EXEC_KINDS.has(kind) || EXEC_NAME_RE.test(title) || Boolean(command);
  const isWrite = WRITE_KINDS.has(kind) || WRITE_NAME_RE.test(title);
  const isRead = READ_KINDS.has(kind) || READ_NAME_RE.test(title);

  if (permission === 'full-access') {
    return { decision: 'allow', optionId: allowOpt?.optionId || '', reason: 'full-access' };
  }

  if (isWrite && (permission === 'workspace-write' || permission === 'workspace-exec')) {
    if (paths.length === 0 || paths.some(p => !isWithinWorkspace(cwd, p))) {
      return {
        decision: 'deny',
        optionId: rejectOpt?.optionId || '',
        reason: `Out-of-workspace write blocked (${permission}): ${paths.join(', ') || title}`
      };
    }
    return { decision: 'allow', optionId: allowOpt?.optionId || '', reason: 'in-workspace write' };
  }

  if (permission === 'read-only') {
    if (isWrite || isExec) {
      return { decision: 'deny', optionId: rejectOpt?.optionId || '', reason: `Tool blocked in read-only mode: ${title}` };
    }
    if (isRead) {
      if (paths.length > 0 && paths.some(p => !isWithinWorkspace(cwd, p))) {
        return { decision: 'ask', optionId: '', reason: `Read outside workspace requested: ${paths.join(', ')}` };
      }
      return { decision: 'allow', optionId: allowOpt?.optionId || '', reason: 'read-only allowed' };
    }
    return { decision: 'ask', optionId: '', reason: `Approval needed in read-only mode: ${title}` };
  }

  if (permission === 'workspace-write') {
    if (isExec) {
      return { decision: 'deny', optionId: rejectOpt?.optionId || '', reason: `Command execution blocked in workspace-write mode: ${title}` };
    }
    if (isRead) {
      return { decision: 'allow', optionId: allowOpt?.optionId || '', reason: 'workspace-write read allowed' };
    }
    return { decision: 'ask', optionId: '', reason: `Approval needed in workspace-write mode: ${title}` };
  }

  // workspace-exec
  if (isExec || isRead) {
    return { decision: 'allow', optionId: allowOpt?.optionId || '', reason: 'workspace-exec allowed' };
  }
  return { decision: 'ask', optionId: '', reason: `Approval needed in workspace-exec mode: ${title}` };
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (Array.isArray(content)) {
      return content.map(p => (typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : ''))).join('');
    }
  }
  return '';
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = toCount(raw.inputTokens ?? raw.input_tokens);
  const cachedInputTokens = toCount(raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cache_read_input_tokens);
  const outputTokens = toCount(raw.outputTokens ?? raw.output_tokens);
  const explicitTotal = toCount(raw.totalTokens ?? raw.total_tokens);
  const totalTokens = Math.max(explicitTotal, inputTokens + outputTokens);
  if (totalTokens === 0) return null;
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

/** Execute a CodeBuddy run via ACP (`--acp --acp-transport stdio`). */
export async function runCodebuddyAcpExec({
  binPath,
  fromPath = false,
  prompt,
  systemPrompt = '',
  images = [],
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  sessionId = '',
  ephemeral = false,
  proxyUrl = '',
  proxyBypass = '',
  signal,
  onStepUpdate,
  askQuestion,
  registerSteer,
  questionTimeoutMs = DEFAULT_QUESTION_TIMEOUT_MS,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  spawnFn = spawn
} = {}) {
  if (signal?.aborted) {
    return { ok: false, code: 'ABORT_ERR', error: str(signal.reason?.message || signal.reason) || 'Operation aborted' };
  }

  const childEnv = await buildCodebuddyChildEnv(env, { home, proxyUrl, proxyBypass });
  const args = ['--acp', '--acp-transport', 'stdio'];
  if (str(model)) args.push('--model', str(model));
  if (str(reasoningEffort)) args.push('--effort', str(reasoningEffort));

  const launch = buildAcpSpawn(binPath, args, { platform, env: childEnv });
  const child = spawnFn(launch.command, launch.args, {
    cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: launch.shell,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  });

  let stderr = '';
  let exitCode = null;
  let spawnError = null;
  const closedPromise = new Promise(resolveClose => {
    child.once('error', err => { spawnError = err; resolveClose(-1); });
    child.once('close', code => { exitCode = typeof code === 'number' ? code : -1; resolveClose(exitCode); });
  });
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on?.('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
  child.stdin?.once?.('error', () => {});

  const steps = [];
  const toolById = new Map();
  let text = '';
  let activeSessionId = ephemeral ? '' : str(sessionId);
  let activeModel = str(model);
  let usage = null;
  let lastInputTokens = 0;
  let lastCachedTokens = 0;
  let contextWindow = 0;
  let steeringQueue = [];
  let steeringActive = false;

  const pushSnapshot = phase => {
    onStepUpdate?.({
      phase,
      sessionId: ephemeral ? '' : activeSessionId,
      resolvedModel: activeModel,
      steps,
      ...(usage ? { usage } : {}),
      ...(lastInputTokens > 0 ? { lastInputTokens, lastCachedTokens } : {}),
      ...(contextWindow > 0 ? { contextWindow } : {})
    });
  };

  const handleUpdate = params => {
    const update = params?.update;
    if (!update || typeof update !== 'object') return;
    const kind = str(update.sessionUpdate);

    if (kind === 'agent_thought_chunk') {
      const chunk = extractText(update.content);
      if (!chunk) return;
      const last = steps[steps.length - 1];
      if (last && typeof last.thinking === 'string' && !last.toolCalls && !last.text) {
        last.thinking += chunk;
      } else {
        steps.push({ index: steps.length + 1, thinking: chunk });
      }
      pushSnapshot('thinking');
      return;
    }

    if (kind === 'agent_message_chunk') {
      const chunk = extractText(update.content);
      if (!chunk) return;
      text += chunk;
      const last = steps[steps.length - 1];
      if (last && typeof last.text === 'string' && !last.toolCalls && !last.thinking) {
        last.text += chunk;
      } else {
        steps.push({ index: steps.length + 1, text: chunk });
      }
      pushSnapshot('answering');
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = str(update.toolCallId) || `tool_${steps.length + 1}`;
      const paths = extractToolPaths(update);
      const relPath = paths.length ? normalizeRelPath(cwd, paths[0]) : '';
      let tool = toolById.get(id);
      if (!tool) {
        tool = {
          id,
          name: str(update.title) || str(update.kind) || 'tool',
          status: 'running',
          ...(relPath ? { path: relPath } : {})
        };
        toolById.set(id, tool);
        steps.push({ index: steps.length + 1, toolCalls: [tool] });
      }
      if (relPath && !tool.path) tool.path = relPath;
      const status = str(update.status).toLowerCase();
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        tool.status = status === 'completed' ? 'completed' : 'failed';
        tool.ok = status === 'completed';
        const output = extractText(update.content);
        if (output) tool.output = output.slice(0, MAX_TOOL_OUTPUT_CHARS);
      }
      pushSnapshot('tool');
      return;
    }

    if (kind === 'usage_update' || kind === 'usage') {
      const next = normalizeUsage(update.usage || update);
      if (next) {
        usage = next;
        lastInputTokens = next.inputTokens;
        lastCachedTokens = next.cachedInputTokens;
      }
      const requestModelId = str(update._meta?.['codebuddy.ai/requestModelId']);
      if (requestModelId) activeModel = requestModelId;
      if (!next && typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0) {
        const usedTokens = Math.floor(update.used);
        if (usedTokens > 0) lastInputTokens = usedTokens;
      }
      const cw = toCount(update.size ?? update.contextWindow);
      if (cw >= 1024) contextWindow = cw;
      pushSnapshot('thinking');
    }
  };

  const client = createAcpClient({
    stdin: child.stdin,
    stdout: child.stdout,
    requestTimeoutMs: rpcTimeoutMs,
    onNotification(method, params) {
      if (method === 'session/update') handleUpdate(params);
    },
    async onRequest(method, params, reqId) {
      if (method !== 'session/request_permission') {
        throw makeRpcError(-32601, `Unsupported ACP client method: ${method}`);
      }
      const options = Array.isArray(params?.options) ? params.options : [];
      const verdict = evaluateAcpPermission({ toolCall: params?.toolCall, options, permission, cwd, home });
      if (verdict.decision === 'allow') {
        return { outcome: verdict.optionId ? { outcome: 'selected', optionId: verdict.optionId } : { outcome: 'cancelled' } };
      }
      if (verdict.decision === 'deny') {
        return { outcome: verdict.optionId ? { outcome: 'selected', optionId: verdict.optionId } : { outcome: 'cancelled' } };
      }
      if (typeof askQuestion !== 'function') {
        return { outcome: { outcome: 'cancelled' } };
      }
      const qId = `perm_${reqId}`;
      const reply = await Promise.race([
        askQuestion({
          id: qId,
          prompt: verdict.reason,
          toolCall: params?.toolCall || {},
          options: options.map(o => ({ optionId: str(o.optionId), name: str(o.name), kind: str(o.kind) }))
        }),
        new Promise(res => {
          const t = setTimeout(() => res(null), questionTimeoutMs);
          t.unref?.();
        })
      ]);
      if (!reply || reply.cancelled === true || reply.approved === false) {
        return { outcome: { outcome: 'cancelled' } };
      }
      const chosenId = str(reply.optionId);
      if (chosenId) {
        return { outcome: { outcome: 'selected', optionId: chosenId } };
      }
      const fallbackAllow = pickOption(options, ['allow_once', 'allow_always', 'allow']);
      return { outcome: fallbackAllow?.optionId ? { outcome: 'selected', optionId: fallbackAllow.optionId } : { outcome: 'cancelled' } };
    }
  });

  const termination = manageWorkerTermination(child, () => {});
  const onAbort = () => {
    if (activeSessionId) client.notify('session/cancel', { sessionId: activeSessionId });
    client.close('Aborted');
    termination.terminate();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const unregisterSteer = typeof registerSteer === 'function'
    ? registerSteer(steerMsg => {
        const steerText = str(steerMsg?.text) || str(steerMsg?.prompt) || str(steerMsg?.message);
        if (!steerText) return;
        const guard = checkSafetyGuard({ prompt: steerText, path: cwd, cwd, home });
        if (!guard.allowed) return;
        steeringQueue.push({ text: steerText, images: Array.isArray(steerMsg?.images) ? steerMsg.images : [] });
        if (activeSessionId && !steeringActive) {
          steeringActive = true;
          client.notify('session/cancel', { sessionId: activeSessionId });
        }
      })
    : null;

  try {
    await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    });

    if (!ephemeral && activeSessionId) {
      try {
        await client.request('session/load', { sessionId: activeSessionId, cwd, mcpServers: [] });
      } catch {
        const created = await client.request('session/new', { cwd, mcpServers: [] });
        activeSessionId = str(created?.sessionId);
      }
    } else {
      const created = await client.request('session/new', { cwd, mcpServers: [] });
      activeSessionId = str(created?.sessionId);
    }

    if (str(model) && activeSessionId) {
      try {
        await client.request('session/set_model', { sessionId: activeSessionId, modelId: str(model) });
      } catch {
        // Ignore when the agent does not implement session/set_model.
      }
    }

    let currentPrompt = str(systemPrompt) ? `${str(systemPrompt)}\n\n${prompt}` : prompt;
    let currentImages = images;
    let lastResult = null;

    while (true) {
      steeringActive = false;
      const blocks = buildAcpPromptBlocks(currentPrompt, currentImages, { cwd, home });
      lastResult = await client.request('session/prompt', { sessionId: activeSessionId, prompt: blocks }, { timeoutMs: 0 });
      const resUsage = normalizeUsage(lastResult?.usage || lastResult?._meta?.usage);
      if (resUsage) {
        usage = resUsage;
        lastInputTokens = resUsage.inputTokens;
        lastCachedTokens = resUsage.cachedInputTokens;
      }
      if (steeringQueue.length === 0) break;
      const nextSteer = steeringQueue.shift();
      currentPrompt = nextSteer.text;
      currentImages = nextSteer.images;
    }

    if (spawnError) throw spawnError;
    if (!ephemeral && activeSessionId) {
      pushSnapshot('finishing');
    }

    const resumeCommand = !ephemeral && activeSessionId
      ? buildCodebuddyResumeCommand({ binPath, fromPath, sessionId: activeSessionId, platform })
      : '';
    return {
      ok: true,
      text: text.trim(),
      sessionId: ephemeral ? '' : activeSessionId,
      resolvedModel: activeModel,
      resumeCommand,
      ...(usage ? { usage } : {}),
      ...(lastInputTokens > 0 ? { lastInputTokens, lastCachedTokens } : {}),
      ...(contextWindow > 0 ? { contextWindow } : {})
    };
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, code: 'ABORT_ERR', error: str(signal.reason?.message || signal.reason) || 'Operation aborted' };
    }
    const detail = str(err?.message) || stderr.trim() || `CodeBuddy ACP exited with code ${exitCode ?? -1}`;
    return { ok: false, code: str(err?.code) || 'codebuddy-acp-failed', error: detail };
  } finally {
    unregisterSteer?.();
    signal?.removeEventListener('abort', onAbort);
    client.close();
    try { child.stdin?.end?.(); } catch {}
    termination.terminate();
    termination.dispose();
    await Promise.race([closedPromise, new Promise(res => { const t = setTimeout(res, 100); t.unref?.(); })]);
  }
}
