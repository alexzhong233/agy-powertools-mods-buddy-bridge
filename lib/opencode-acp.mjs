/**
 * Zero-dependency JSON-RPC 2.0 ACP (Agent Client Protocol) stdio client
 * for `opencode acp`, reusing the shared ACP framing, image encoding, and
 * 4-tier permission evaluator from `lib/codebuddy-acp.mjs`.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { buildAcpPromptBlocks, createAcpClient, evaluateAcpPermission } from './codebuddy-acp.mjs';
import {
  buildOpencodeEnv,
  buildSpawnCommand,
  isValidOpencodeSessionId,
  stripOpencodeModelPrefix
} from './opencode-bridge.mjs';
import { checkSafetyGuard } from './safety-guard.mjs';
import { manageWorkerTermination } from './worker-process.mjs';

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_QUESTION_TIMEOUT_MS = 120_000;
const MAX_TOOL_OUTPUT_CHARS = 4_000;
const ACP_UNSUPPORTED_RE = /\b(?:unknown command|unknown option|unrecognized|not a command|invalid command|method not found|no such subcommand)\b|usage:\s*opencode\b/i;

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toCount(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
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
  const cachedInputTokens = toCount(
    raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cachedReadTokens ?? raw.cache_read_input_tokens
  );
  const outputTokens = toCount(raw.outputTokens ?? raw.output_tokens);
  const explicitTotal = toCount(raw.totalTokens ?? raw.total_tokens);
  const totalTokens = Math.max(explicitTotal, inputTokens + outputTokens);
  if (totalTokens === 0) return null;
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

function pickOption(options, kinds) {
  if (!Array.isArray(options) || options.length === 0) return null;
  for (const kind of kinds) {
    const hit = options.find(o => o && str(o.kind) === kind);
    if (hit) return hit;
  }
  return null;
}

function isAcpUnsupportedError(err, stderr) {
  if (!err && !stderr) return false;
  if (err?.rpcCode === -32601) return true;
  const combined = `${str(err?.message)} ${str(stderr)}`;
  return ACP_UNSUPPORTED_RE.test(combined);
}

/**
 * Execute an OpenCode run via official ACP stdio (`opencode acp`).
 * Returns `{ ok: false, acpUnsupported: true, ... }` only when `opencode acp`
 * fails before initialization due to an unsupported/missing ACP subcommand,
 * allowing callers to fall back to `opencode run --format json`.
 */
export async function runOpencodeAcpExec({
  binPath,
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
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { ok: false, code: 'prompt-required', error: 'Prompt must be a non-empty string' };
  }

  const absCwd = resolve(str(cwd) || process.cwd());
  const promptGuard = checkSafetyGuard({ prompt, path: absCwd, cwd: absCwd, home });
  if (!promptGuard.allowed) {
    return { ok: false, code: promptGuard.code, error: promptGuard.reason };
  }

  if (signal?.aborted) {
    return { ok: false, code: 'ABORT_ERR', error: str(signal.reason?.message || signal.reason) || 'Operation aborted' };
  }

  const cleanSessionId = ephemeral ? '' : str(sessionId);
  if (cleanSessionId && !isValidOpencodeSessionId(cleanSessionId)) {
    return { ok: false, code: 'invalid-session-id', error: `Invalid OpenCode session ID: ${cleanSessionId}` };
  }

  const modelBody = stripOpencodeModelPrefix(model);
  const cleanEffort = str(reasoningEffort) && str(reasoningEffort).toLowerCase() !== 'none'
    ? str(reasoningEffort)
    : '';
  const childEnv = buildOpencodeEnv(env);
  const launch = buildSpawnCommand(binPath, ['acp'], { platform, env: childEnv });

  let child;
  try {
    child = spawnFn(launch.command, launch.args, {
      cwd: absCwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: launch.shell,
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    });
  } catch (err) {
    return { ok: false, code: 'opencode-spawn-failed', error: str(err?.message) || String(err) };
  }

  let stderr = '';
  let exitCode = null;
  let spawnError = null;
  let initCompleted = false;
  let clientRef = null;
  const closedPromise = new Promise(resolveClose => {
    child.once('error', err => {
      spawnError = err;
      if (!initCompleted) clientRef?.close(str(err?.message) || 'OpenCode ACP spawn error');
      resolveClose(-1);
    });
    child.once('close', code => {
      exitCode = typeof code === 'number' ? code : -1;
      if (!initCompleted) clientRef?.close(stderr.trim() || `OpenCode ACP exited with code ${exitCode}`);
      resolveClose(exitCode);
    });
  });
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on?.('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
  child.stdin?.once?.('error', () => {});

  const steps = [];
  const toolById = new Map();
  let text = '';
  let activeSessionId = cleanSessionId;
  let activeModel = modelBody ? `opencode/${modelBody}` : str(model);
  let usage = null;
  let lastInputTokens = 0;
  let lastCachedTokens = 0;
  let contextWindow = 0;
  const steeringQueue = [];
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
      const relPath = paths.length ? normalizeRelPath(absCwd, paths[0]) : '';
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
      } else if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
        lastInputTokens = Math.floor(update.used);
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
        const err = new Error(`Unsupported ACP client method: ${method}`);
        err.rpcCode = -32601;
        throw err;
      }
      const options = Array.isArray(params?.options) ? params.options : [];
      const verdict = evaluateAcpPermission({ toolCall: params?.toolCall, options, permission, cwd: absCwd, home });
      if (verdict.decision === 'allow' || verdict.decision === 'deny') {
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
  clientRef = client;

  const termination = manageWorkerTermination(child, () => {
    if (!initCompleted) client.close(stderr.trim() || `OpenCode ACP exited with code ${exitCode ?? -1}`);
  });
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
        const guard = checkSafetyGuard({ prompt: steerText, path: absCwd, cwd: absCwd, home });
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
    initCompleted = true;

    if (!ephemeral && activeSessionId) {
      try {
        await client.request('session/resume', { sessionId: activeSessionId, cwd: absCwd, mcpServers: [] });
      } catch {
        try {
          await client.request('session/load', { sessionId: activeSessionId, cwd: absCwd, mcpServers: [] });
        } catch {
          const created = await client.request('session/new', { cwd: absCwd, mcpServers: [] });
          activeSessionId = str(created?.sessionId);
        }
      }
    } else {
      const created = await client.request('session/new', { cwd: absCwd, mcpServers: [] });
      activeSessionId = str(created?.sessionId);
    }

    if (modelBody && activeSessionId) {
      try {
        await client.request('session/set_config_option', { sessionId: activeSessionId, configId: 'model', value: modelBody });
      } catch {
        try {
          await client.request('session/set_model', { sessionId: activeSessionId, modelId: modelBody });
        } catch {
          // Ignore when the agent rejects/omits explicit model switching.
        }
      }
    }

    if (cleanEffort && activeSessionId) {
      try {
        await client.request('session/set_config_option', {
          sessionId: activeSessionId,
          configId: 'reasoning_effort',
          value: cleanEffort
        });
      } catch {
        // Ignore when the OpenCode ACP agent does not advertise reasoning_effort.
      }
    }

    let currentPrompt = str(systemPrompt) ? `${str(systemPrompt)}\n\n${prompt}` : prompt;
    let currentImages = images;
    let lastResult = null;

    while (true) {
      steeringActive = false;
      const blocks = buildAcpPromptBlocks(currentPrompt, currentImages, { cwd: absCwd, home });
      try {
        lastResult = await client.request('session/prompt', { sessionId: activeSessionId, prompt: blocks }, { timeoutMs: 0 });
      } catch (err) {
        if (steeringQueue.length > 0 && !signal?.aborted) {
          lastResult = null;
        } else {
          throw err;
        }
      }
      const resUsage = normalizeUsage(lastResult?.usage || lastResult?._meta?.usage);
      if (resUsage) {
        usage = resUsage;
        lastInputTokens = resUsage.inputTokens;
        lastCachedTokens = resUsage.cachedInputTokens;
      }
      if (steeringQueue.length === 0) break;
      if (text && !/\s$/.test(text)) text += '\n\n';
      const nextSteer = steeringQueue.shift();
      currentPrompt = nextSteer.text;
      currentImages = nextSteer.images;
    }

    if (spawnError) throw spawnError;
    if (!ephemeral && activeSessionId) {
      try { await client.request('session/close', { sessionId: activeSessionId }, { timeoutMs: 1500 }); } catch {}
      pushSnapshot('finishing');
    }

    const resumeCommand = !ephemeral && activeSessionId
      ? `opencode run --session ${activeSessionId}`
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
    const detail = str(err?.message) || stderr.trim() || `OpenCode ACP exited with code ${exitCode ?? -1}`;
    const acpUnsupported = !initCompleted && isAcpUnsupportedError(err, stderr);
    return {
      ok: false,
      code: str(err?.code) || 'opencode-acp-failed',
      error: detail,
      ...(acpUnsupported ? { acpUnsupported: true } : {})
    };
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
