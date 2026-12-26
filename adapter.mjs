import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  detectCodebuddyBinary,
  listCodebuddyModels,
  readCodebuddyLocalCredits,
  readCodebuddyLocalStorageMetadata,
  resolveCodebuddyCycleBounds
} from './lib/codebuddy-bridge.mjs';
import { runCodebuddyAcpExec } from './lib/codebuddy-acp.mjs';
import {
  detectOpencodeBinary,
  listOpencodeModels,
  normalizeOpencodeModel,
  runOpencodeExec
} from './lib/opencode-bridge.mjs';
import { runOpencodeAcpExec } from './lib/opencode-acp.mjs';
import { listDshModels, runDshExec } from './lib/dsh-bridge.mjs';
import { writeProbeCache } from './lib/probe-cache.mjs';
import { checkSafetyGuard } from './lib/safety-guard.mjs';
import { createSettingsStore, resolveDataDir } from './lib/settings.mjs';

const PROBE_DETECT_TIMEOUT_MS = 6_000;
const PROBE_HELP_TIMEOUT_MS = 8_000;
const RUN_DETECT_TIMEOUT_MS = 6_000;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 4_000;
const MAX_ERROR_MESSAGE_CHARS = 4_000;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const PROXY_CREDENTIALS_RE = /((?:https?|socks5h?):\/\/)[^/?#\s]*@/gi;
const ALLOWED_PHASES = new Set(['starting', 'thinking', 'tool', 'answering', 'finishing']);

function cleanString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function toBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
  return false;
}

function toCount(value) {
  const count = Math.floor(Number(value));
  return Number.isFinite(count) && count > 0 ? count : 0;
}

function toContextWindow(value) {
  const window = Math.floor(Number(value));
  return Number.isFinite(window) && window >= 1_024 ? window : 0;
}

function cleanLabel(value, maxLength = MAX_ERROR_MESSAGE_CHARS) {
  return String(value ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function redactSecrets(value) {
  return String(value ?? '').replace(PROXY_CREDENTIALS_RE, '$1***@');
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function abortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const error = new Error(reason instanceof Error ? reason.message : cleanString(reason, 'Operation aborted'));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function writeJsonLine(stream, value) {
  if (!stream || typeof stream.write !== 'function') return false;
  try {
    stream.write(`${JSON.stringify(value)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function isContextObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return [
    'env',
    'home',
    'stdout',
    'stderr',
    'emit',
    'onEvent',
    'signal',
    'request',
    'action',
    'protocolVersion',
    'adapterId',
    'modId'
  ]
    .some(key => Object.hasOwn(value, key));
}

function toProbeContext(arg = {}, extra = {}) {
  const extraContext = extra && typeof extra === 'object' && !Array.isArray(extra)
    ? extra
    : (typeof extra === 'string' ? { home: extra } : {});

  if (isContextObject(arg)) return { ...arg, ...extraContext };
  if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
    if (Object.keys(arg).length > 0) return { env: arg, ...extraContext };
    return { env: process.env, ...extraContext };
  }
  return { env: process.env, ...extraContext };
}

function toExecArgs(request = {}, context = {}) {
  const baseContext = context && typeof context === 'object' && !Array.isArray(context) ? { ...context } : {};
  if (
    request
    && typeof request === 'object'
    && !Array.isArray(request)
    && request.request
    && typeof request.request === 'object'
    && !Object.hasOwn(request, 'prompt')
  ) {
    return {
      request: request.request,
      context: { ...request, ...baseContext }
    };
  }
  const combinedContext = request
    && typeof request === 'object'
    && !Array.isArray(request)
    && ['env', 'home', 'stdout', 'stderr', 'emit', 'onEvent', 'signal', 'bindSignals']
      .some(key => Object.hasOwn(request, key));
  return {
    request: request && typeof request === 'object' && !Array.isArray(request) ? request : {},
    context: combinedContext ? { ...request, ...baseContext } : baseContext
  };
}

function normalizeUsage(raw) {
  const inputTokens = Math.max(0, Math.floor(Number(raw?.inputTokens ?? raw?.input_tokens ?? 0) || 0));
  const cachedInputTokens = Math.max(
    0,
    Math.floor(Number(raw?.cachedInputTokens ?? raw?.cached_input_tokens ?? 0) || 0)
  );
  const outputTokens = Math.max(0, Math.floor(Number(raw?.outputTokens ?? raw?.output_tokens ?? 0) || 0));
  const explicitTotal = Math.max(0, Math.floor(Number(raw?.totalTokens ?? raw?.total_tokens ?? 0) || 0));
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens: explicitTotal || inputTokens + outputTokens
  };
}

function normalizeContextUsage(payload) {
  const rawUsage = normalizeUsage(payload?.usage);
  const contextInput = toCount(payload?.lastInputTokens)
    || toCount(payload?.codebuddyContextWindow?.usedTokens);
  if (contextInput <= 0) return rawUsage;

  const rawCached = toCount(payload?.lastCachedTokens)
    || toCount(payload?.codebuddyContextWindow?.cachedTokens);
  const cachedInputTokens = Math.min(contextInput, rawCached);
  const outputTokens = rawUsage.outputTokens;
  return {
    inputTokens: contextInput,
    outputTokens,
    cachedInputTokens,
    totalTokens: contextInput + outputTokens
  };
}

function resolveLocalContextWindow(metaByModel, ...modelCandidates) {
  if (!(metaByModel instanceof Map) || metaByModel.size === 0) return 0;
  for (const candidate of modelCandidates) {
    const slug = cleanString(candidate);
    if (!slug || slug === 'default') continue;
    const direct = metaByModel.get(slug);
    const directWindow = toContextWindow(direct?.contextWindow);
    if (directWindow) return directWindow;

    const lower = slug.toLowerCase();
    for (const [key, entry] of metaByModel.entries()) {
      if (String(key).toLowerCase() === lower) {
        const matchedWindow = toContextWindow(entry?.contextWindow);
        if (matchedWindow) return matchedWindow;
      }
    }
  }
  for (const entry of metaByModel.values()) {
    if (entry?.isDefault) {
      const defWindow = toContextWindow(entry.contextWindow);
      if (defWindow) return defWindow;
    }
  }
  return 0;
}

function appendDelta(previous, next) {
  const before = typeof previous === 'string' ? previous : '';
  const after = typeof next === 'string' ? next : '';
  if (!after || after === before) return { delta: '', next: before };
  if (after.startsWith(before)) return { delta: after.slice(before.length), next: after };
  if (after.length > before.length) return { delta: after, next: after };
  return { delta: '', next: before };
}

function contextWindowFrom(payload) {
  return toContextWindow(payload?.contextWindow)
    || toContextWindow(payload?.codebuddyContextWindow?.maxTokens);
}

function mapPhase(value) {
  const phase = cleanString(value);
  if (ALLOWED_PHASES.has(phase)) return phase;
  if (phase === 'completed') return 'finishing';
  return '';
}

export function createEventTranslator({ emit, ephemeral = false, resolveContextWindow } = {}) {
  let initialized = false;
  let terminal = false;
  let lastPhase = '';
  let lastUsageKey = '';
  let activeModel = '';
  const stepStates = new Map();
  const toolStates = new Map();
  const idOwners = new Map();

  const safeEmit = event => {
    if (terminal) return;
    try {
      emit(event);
    } catch {
      // A closed stdout must never break the adapter lifecycle.
    }
  };

  const finishWith = event => {
    if (terminal) return;
    terminal = true;
    try {
      emit(event);
    } catch {
      // Ignore a broken stdout during terminal events.
    }
  };

  const emitInit = ({ sessionId, model, contextWindow }) => {
    if (initialized) return;
    initialized = true;

    const resolvedModel = cleanString(model);
    if (resolvedModel) activeModel = resolvedModel;

    const event = { type: 'init' };
    if (!ephemeral) {
      const resolvedSessionId = cleanString(sessionId);
      if (resolvedSessionId) event.sessionId = resolvedSessionId;
    }
    if (resolvedModel) event.model = resolvedModel;
    const window = toContextWindow(contextWindow);
    if (window) event.contextWindow = window;
    safeEmit(event);
  };

  const emitTool = (stepKey, tool, callIndex) => {
    const rawId = cleanString(tool?.id);
    const toolKey = `${stepKey}\u0000${rawId || callIndex}`;
    let state = toolStates.get(toolKey);

    if (!state) {
      let id = rawId || `tool_${stepKey}_${callIndex}`;
      const owner = idOwners.get(id);
      if (owner && owner !== toolKey) {
        const base = `${stepKey}:${rawId || 'tool'}`;
        id = base;
        let suffix = 1;
        while (idOwners.has(id)) {
          id = `${base}_${suffix}`;
          suffix += 1;
        }
      }
      id = id.slice(0, 64);
      idOwners.set(id, toolKey);

      state = {
        id,
        name: cleanString(tool?.name, 'tool') || 'tool',
        path: cleanString(tool?.path),
        ended: false
      };
      toolStates.set(toolKey, state);

      const start = { type: 'tool_start', id, name: state.name };
      if (state.path) start.path = state.path;
      safeEmit(start);
    }

    const status = cleanString(tool?.status);
    if (status && status !== 'running' && !state.ended) {
      state.ended = true;
      const ok = status === 'failed' ? false : tool?.ok !== false;
      const path = cleanString(tool?.path) || state.path;
      const added = toCount(tool?.added);
      const removed = toCount(tool?.removed);
      const output = typeof tool?.output === 'string'
        ? tool.output.slice(0, MAX_TOOL_OUTPUT_CHARS)
        : '';

      const end = { type: 'tool_end', id: state.id, ok };
      if (path) end.path = path;
      if (added) end.added = added;
      if (removed) end.removed = removed;
      if (output) end.output = output;
      safeEmit(end);
    }
  };

  const effectiveContextWindow = (payload, model) => {
    const runtimeWindow = contextWindowFrom(payload);
    if (runtimeWindow) return runtimeWindow;
    if (typeof resolveContextWindow === 'function') {
      return toContextWindow(resolveContextWindow(cleanString(model) || activeModel));
    }
    return 0;
  };

  const onUpdate = snapshot => {
    if (!snapshot || typeof snapshot !== 'object' || terminal) return;
    const steps = Array.isArray(snapshot.steps) ? snapshot.steps : [];
    const model = cleanString(snapshot.resolvedModel || snapshot.model);
    if (model) activeModel = model;

    const window = effectiveContextWindow(snapshot, model);
    if (!initialized) {
      emitInit({
        sessionId: snapshot.sessionId || snapshot.codebuddySessionId,
        model,
        contextWindow: window
      });
    }

    const phase = mapPhase(snapshot.phase);
    if (phase && phase !== lastPhase) {
      lastPhase = phase;
      safeEmit({ type: 'phase', phase });
    }

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index] && typeof steps[index] === 'object' ? steps[index] : {};
      const stepKey = String(step.index ?? index + 1);
      let state = stepStates.get(stepKey);
      if (!state) {
        state = { thinking: '', text: '' };
        stepStates.set(stepKey, state);
      }

      const thinking = appendDelta(state.thinking, step.thinking);
      state.thinking = thinking.next;
      if (thinking.delta) safeEmit({ type: 'thinking', text: thinking.delta });

      const toolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : [];
      for (let callIndex = 0; callIndex < toolCalls.length; callIndex += 1) {
        emitTool(stepKey, toolCalls[callIndex], callIndex);
      }

      const text = appendDelta(state.text, step.text);
      state.text = text.next;
      if (text.delta) safeEmit({ type: 'delta', text: text.delta });
    }

    const usage = normalizeContextUsage(snapshot);
    if (usage.totalTokens > 0) {
      const usageKey = [
        usage.inputTokens,
        usage.outputTokens,
        usage.cachedInputTokens,
        usage.totalTokens,
        window
      ].join(':');
      if (usageKey !== lastUsageKey) {
        lastUsageKey = usageKey;
        const event = { type: 'usage', ...usage };
        if (window) event.contextWindow = window;
        safeEmit(event);
      }
    }
  };

  const done = result => {
    if (terminal) return;
    const model = cleanString(result?.resolvedModel) || activeModel;
    const window = effectiveContextWindow(result, model);
    if (!initialized) {
      emitInit({
        sessionId: result?.sessionId || result?.codebuddySessionId,
        model,
        contextWindow: window
      });
    }

    const event = { type: 'done' };
    if (typeof result?.text === 'string' && result.text) event.text = result.text;
    if (!ephemeral) {
      const sessionId = cleanString(result?.sessionId || result?.codebuddySessionId);
      if (sessionId) event.sessionId = sessionId;
      const resumeCommand = cleanString(result?.resumeCommand);
      if (resumeCommand) event.resumeCommand = resumeCommand;
    }
    if (model) event.model = model;

    const usage = normalizeContextUsage(result);
    if (usage.totalTokens > 0) event.usage = usage;
    if (window) event.contextWindow = window;
    finishWith(event);
  };

  const fail = error => {
    if (terminal) return;
    const rawCode = cleanString(error?.code, 'codebuddy-exec-failed') || 'codebuddy-exec-failed';
    const code = /^[a-z0-9_-]{1,48}$/i.test(rawCode) ? rawCode : 'codebuddy-exec-failed';
    const message = cleanLabel(redactSecrets(error?.message || error || 'CodeBuddy execution failed'))
      || 'CodeBuddy execution failed';
    finishWith({ type: 'error', code, message });
  };

  return {
    onUpdate,
    done,
    fail
  };
}

function unavailableProbe(errorMessage = '') {
  const payload = {
    available: false,
    version: '',
    defaultModel: '',
    defaultEffort: '',
    models: []
  };
  const message = cleanLabel(redactSecrets(errorMessage), 300);
  if (message) payload.error = message;
  return payload;
}

function mapProbeEfforts(model) {
  const efforts = [];
  const seen = new Set();
  const rawEfforts = Array.isArray(model?.supportedReasoningEfforts)
    ? model.supportedReasoningEfforts
    : [];
  for (const entry of rawEfforts) {
    const effort = typeof entry === 'string'
      ? cleanString(entry)
      : cleanString(entry?.reasoningEffort);
    if (!effort || seen.has(effort)) continue;
    seen.add(effort);
    efforts.push(effort);
  }
  return efforts;
}

/** Read the plugin-owned settings file for the current host/user. */
export function readPluginSettings(env = process.env, home) {
  if (
    env
    && typeof env === 'object'
    && !Array.isArray(env)
    && !Object.hasOwn(env, 'PATH')
    && !Object.hasOwn(env, 'Path')
    && (Object.hasOwn(env, 'env') || Object.hasOwn(env, 'home'))
  ) {
    const options = env;
    env = options.env || process.env;
    if (options.home !== undefined) home = options.home;
  }
  return createSettingsStore(resolveDataDir(env, home)).get();
}

/** Convert a CodeBuddy catalog into the companion adapter probe payload. */
export function formatProbeResult(catalog) {
  if (!catalog || catalog.available === false) {
    return unavailableProbe(catalog?.error);
  }

  const models = [];
  const seenModels = new Set();
  const rawModels = Array.isArray(catalog.models) ? catalog.models : [];
  for (const raw of rawModels) {
    const model = typeof raw === 'string' ? raw : raw?.model || raw?.id;
    const slug = cleanString(model);
    if (!slug || slug === 'default' || seenModels.has(slug)) continue;
    seenModels.add(slug);

    const supportedEfforts = typeof raw === 'string' ? [] : mapProbeEfforts(raw);
    const defaultEffort = typeof raw === 'string'
      ? ''
      : (cleanString(raw?.defaultReasoningEffort) || cleanString(raw?.defaultEffort));
    const displayName = typeof raw === 'string'
      ? ''
      : cleanString(raw?.displayName || raw?.name);
    const description = typeof raw === 'string' ? '' : cleanString(raw?.description);
    const contextWindow = typeof raw === 'string' ? 0 : toContextWindow(raw?.contextWindow);

    models.push({
      model: slug,
      displayName: displayName || slug,
      ...(description ? { description } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      supportedEfforts,
      defaultEffort
    });
  }

  const catalogDefaultModel = cleanString(catalog.defaultModel);
  const configuredDefaultModel = catalogDefaultModel && catalogDefaultModel !== 'default'
    ? catalogDefaultModel
    : '';
  const defaultModel = configuredDefaultModel || models[0]?.model || '';
  const defaultEntry = models.find(entry => entry.model === defaultModel);
  const defaultEffort = defaultEntry?.defaultEffort
    || cleanString(catalog.defaultReasoningEffort)
    || cleanString(catalog.defaultEffort);

  return {
    available: true,
    version: cleanString(catalog.version),
    defaultModel,
    defaultEffort,
    models
  };
}

function formatCodebuddyProbeModels(formatted) {
  const models = [];
  const seen = new Set();
  const push = entry => {
    if (!entry?.model || seen.has(entry.model)) return;
    seen.add(entry.model);
    models.push(entry);
  };
  push({
    model: 'codebuddy/default',
    displayName: 'CodeBuddy (default)',
    supportedEfforts: [],
    defaultEffort: ''
  });
  const rawModels = Array.isArray(formatted?.models) ? formatted.models : [];
  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object') continue;
    const rawModel = cleanString(entry.model);
    if (!rawModel || rawModel === 'default') continue;
    const slug = rawModel.toLowerCase().startsWith('codebuddy/')
      ? rawModel
      : `codebuddy/${rawModel}`;
    if (slug === 'codebuddy/default') continue;
    push({
      ...entry,
      model: slug,
      displayName: cleanString(entry.displayName) || rawModel
    });
  }
  return models;
}

function formatOpencodeProbeModels(catalog) {
  const models = [];
  const seen = new Set();
  const push = entry => {
    if (!entry?.model || seen.has(entry.model)) return;
    seen.add(entry.model);
    models.push(entry);
  };
  push({
    model: 'opencode/default',
    displayName: 'OpenCode (default)',
    supportedEfforts: [],
    defaultEffort: ''
  });
  const rawModels = Array.isArray(catalog?.models) ? catalog.models : [];
  for (const raw of rawModels) {
    const candidate = typeof raw === 'string' ? raw : (raw?.model || raw?.id || '');
    const slug = normalizeOpencodeModel(candidate);
    if (!slug || slug === 'opencode/default') continue;
    const displayName = typeof raw === 'object' && raw
      ? (cleanString(raw.displayName || raw.name) || slug.slice('opencode/'.length))
      : slug.slice('opencode/'.length);
    const description = typeof raw === 'object' && raw ? cleanString(raw.description) : '';
    const contextWindow = typeof raw === 'object' && raw ? toContextWindow(raw.contextWindow) : 0;
    push({
      model: slug,
      displayName,
      ...(description ? { description } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      supportedEfforts: [],
      defaultEffort: ''
    });
  }
  return models;
}

async function collectProbeCatalog({ env, home, force = true }) {
  const [codebuddySettled, opencodeSettled, dshSettled] = await Promise.allSettled([
    listCodebuddyModels({
      force,
      home,
      env,
      probeTimeoutMs: PROBE_DETECT_TIMEOUT_MS,
      helpTimeoutMs: PROBE_HELP_TIMEOUT_MS
    }),
    listOpencodeModels({
      force,
      home,
      env,
      probeTimeoutMs: PROBE_DETECT_TIMEOUT_MS,
      modelTimeoutMs: PROBE_HELP_TIMEOUT_MS
    }),
    listDshModels({
      force,
      home,
      env,
      probeTimeoutMs: PROBE_DETECT_TIMEOUT_MS
    })
  ]);

  const codebuddyCatalog = codebuddySettled.status === 'fulfilled'
    ? codebuddySettled.value
    : { available: false, version: '', models: [], error: codebuddySettled.reason?.message || String(codebuddySettled.reason || '') };
  const opencodeCatalog = opencodeSettled.status === 'fulfilled'
    ? opencodeSettled.value
    : { available: false, version: '', models: [], error: opencodeSettled.reason?.message || String(opencodeSettled.reason || '') };
  const dshCatalog = dshSettled.status === 'fulfilled'
    ? dshSettled.value
    : { available: false, version: '', models: [], error: dshSettled.reason?.message || String(dshSettled.reason || '') };

  const codebuddyAvailable = codebuddyCatalog?.available === true;
  const opencodeAvailable = opencodeCatalog?.available === true;
  const dshAvailable = dshCatalog?.available === true;
  const models = [];
  const seen = new Set();
  const addModels = entries => {
    for (const entry of entries) {
      if (!entry?.model || seen.has(entry.model)) continue;
      seen.add(entry.model);
      models.push(entry);
    }
  };

  let codebuddyFormatted = null;
  if (codebuddyAvailable) {
    codebuddyFormatted = formatProbeResult(codebuddyCatalog);
    if (codebuddyFormatted.available === true) {
      addModels(formatCodebuddyProbeModels(codebuddyFormatted));
    }
  }
  if (opencodeAvailable) {
    addModels(formatOpencodeProbeModels(opencodeCatalog));
  }
  if (dshAvailable) {
    addModels(Array.isArray(dshCatalog.models) ? dshCatalog.models : []);
  }

  const available = codebuddyAvailable || opencodeAvailable || dshAvailable;
  const errors = [codebuddyCatalog?.error, opencodeCatalog?.error]
    .map(value => cleanLabel(redactSecrets(value), 300))
    .filter(Boolean);

  const payload = available
    ? {
        available: true,
        version: cleanString(codebuddyAvailable ? codebuddyCatalog.version : (opencodeAvailable ? opencodeCatalog.version : dshCatalog.version)),
        defaultModel: codebuddyAvailable ? 'codebuddy/default' : (opencodeAvailable ? 'opencode/default' : 'dsh/default'),
        defaultEffort: codebuddyAvailable ? cleanString(codebuddyFormatted?.defaultEffort) : '',
        models
      }
    : unavailableProbe(errors.join('; '));

  return {
    payload,
    backends: {
      codebuddy: {
        available: codebuddyAvailable,
        version: cleanString(codebuddyCatalog?.version)
      },
      opencode: {
        available: opencodeAvailable,
        version: cleanString(opencodeCatalog?.version)
      },
      dsh: {
        available: dshAvailable,
        version: cleanString(dshCatalog?.version)
      }
    }
  };
}

async function writeProbeCacheBestEffort(env, home, payload, backends) {
  try {
    const dataDir = resolveDataDir(env, home);
    writeProbeCache(dataDir, payload, { backends });
    return true;
  } catch {
    return false;
  }
}

async function refreshProbeCacheForEnv(env, home) {
  try {
    const { payload, backends } = await collectProbeCatalog({ env, home, force: true });
    const dataDir = resolveDataDir(env, home);
    writeProbeCache(dataDir, payload, { backends });
  } catch {
    // Cache refresh is best-effort and must not fail an otherwise successful run.
  }
}

/** Execute the protocol probe action and optionally write its single-line JSON result. */
export async function runProbeAction(arg = {}, extra = {}) {
  const context = toProbeContext(arg, extra);
  const env = context.env && typeof context.env === 'object' ? context.env : process.env;
  const home = context.home;

  let payload;
  try {
    const probed = await collectProbeCatalog({ env, home, force: true });
    payload = probed.payload;
    await writeProbeCacheBestEffort(env, home, payload, probed.backends);
  } catch (error) {
    payload = unavailableProbe(error?.message || error);
  }

  if (context.stdout) writeJsonLine(context.stdout, payload);
  return payload;
}

function roundQuota(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(Number(value || 0) * factor) / factor;
}

/** Execute the Companion `quota` action, emitting a single-line JSON quota payload. */
export async function runQuotaAction(arg = {}, extra = {}) {
  const context = toProbeContext(arg, extra);
  const env = context.env && typeof context.env === 'object' ? context.env : process.env;
  const home = context.home;
  const dataDir = resolveDataDir(env, home);

  let settings;
  try {
    settings = createSettingsStore(dataDir).get();
  } catch {
    settings = { monthlyCredits: 0, resetDay: 1 };
  }

  const resetDay = Number.isFinite(Number(settings.resetDay)) ? Number(settings.resetDay) : 1;
  const totalCredits = roundQuota(Math.max(0, Number(settings.monthlyCredits) || 0));
  let credits = null;
  try {
    credits = readCodebuddyLocalCredits({ home, env, resetDay });
  } catch {
    credits = null;
  }
  const usedCredits = roundQuota(Math.max(0, Number(credits?.monthCredits) || 0));
  const remainingFraction = totalCredits > 0
    ? roundQuota(Math.min(1, Math.max(0, (totalCredits - usedCredits) / totalCredits)))
    : 0;
  const resetsAt = Number.isFinite(Number(credits?.resetsAt)) && Number(credits.resetsAt) > 0
    ? Math.floor(Number(credits.resetsAt))
    : resolveCodebuddyCycleBounds(Date.now(), resetDay).resetsAt;
  const tone = remainingFraction <= 0.1 ? 'critical' : (remainingFraction <= 0.5 ? 'warning' : 'ok');
  const payload = {
    available: true,
    label: 'CodeBuddy',
    pills: [{
      id: 'monthly',
      window: 'monthly',
      label: '月',
      labelEn: 'mo',
      remainingFraction,
      usedCredits,
      totalCredits,
      resetsAt,
      detail: `已用 ${usedCredits} / ${totalCredits} credits`,
      tone
    }]
  };

  if (context.stdout) writeJsonLine(context.stdout, payload);
  return payload;
}

/** Execute the protocol run action, routing to CodeBuddy or OpenCode backends. */
export async function runExecAction(request = {}, context = {}) {
  const normalized = toExecArgs(request, context);
  const req = normalized.request;
  const ctx = normalized.context;
  const env = ctx.env && typeof ctx.env === 'object' ? ctx.env : process.env;
  const home = ctx.home;
  const ephemeral = toBoolean(req.ephemeral);
  const emit = typeof ctx.emit === 'function'
    ? ctx.emit
    : (typeof ctx.onEvent === 'function'
      ? ctx.onEvent
      : event => writeJsonLine(ctx.stdout, event));
  let resolveContextWindow = () => 0;
  const translator = createEventTranslator({
    emit,
    ephemeral,
    resolveContextWindow: candidate => resolveContextWindow(candidate)
  });

  const controller = new AbortController();
  const externalSignal = ctx.signal;
  let forwardAbort = null;
  let onSigint = null;
  let onSigterm = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(abortError(externalSignal.reason));
    } else {
      forwardAbort = () => controller.abort(abortError(externalSignal.reason));
      externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
  }

  if (ctx.bindSignals !== false) {
    onSigint = () => controller.abort(abortError('Interrupted by SIGINT'));
    onSigterm = () => controller.abort(abortError('Interrupted by SIGTERM'));
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
  }

  try {
    if (typeof req.prompt !== 'string' || !req.prompt.trim()) {
      throw codedError('prompt-required', 'Prompt must be a non-empty string');
    }
    if (controller.signal.aborted) throw abortError(controller.signal.reason);

    const cwd = cleanString(req.cwd) || process.cwd();
    const promptSafety = checkSafetyGuard({ prompt: req.prompt, path: cwd, cwd, home });
    if (!promptSafety.allowed) {
      throw codedError(promptSafety.code, promptSafety.reason);
    }

    let settings = {};
    try {
      settings = readPluginSettings(env, home);
    } catch {
      settings = {};
    }

    const requestModel = cleanString(req.model);
    const lowerRequestModel = requestModel.toLowerCase();
    const useOpencode = lowerRequestModel === 'opencode' || lowerRequestModel.startsWith('opencode/');
    const useDsh = lowerRequestModel === 'dsh' || lowerRequestModel.startsWith('dsh/');

    if (useDsh) {
      const result = await runDshExec({
        prompt: req.prompt,
        systemPrompt: cleanString(req.systemPrompt),
        images: Array.isArray(req.images) ? req.images : [],
        cwd,
        permission: cleanString(req.permission) || 'read-only',
        model: requestModel,
        reasoningEffort: cleanString(req.reasoningEffort),
        sessionId: ephemeral ? '' : cleanString(req.sessionId),
        ephemeral,
        signal: controller.signal,
        emit: event => {
          try { emit(event); } catch {}
        },
        registerSteer: ctx.registerSteer,
        home,
        env
      });
      if (result?.ok === false) {
        return {
          ok: false,
          result,
          error: { code: result.code || 'dsh-acp-failed', message: result.error || 'dsh ACP execution failed' }
        };
      }
      await refreshProbeCacheForEnv(env, home);
      return { ok: true, result };
    }

    if (useOpencode) {
      const detectedOpencode = await detectOpencodeBinary({
        home,
        env,
        probeTimeoutMs: RUN_DETECT_TIMEOUT_MS
      });
      if (!detectedOpencode?.available || !detectedOpencode.path) {
        throw codedError('opencode-unavailable', 'OpenCode CLI was not found on this machine');
      }

      const requestedEffort = cleanString(req.reasoningEffort);
      const reasoningEffort = requestedEffort && requestedEffort.toLowerCase() !== 'none'
        ? requestedEffort
        : '';

      const acpResult = await runOpencodeAcpExec({
        binPath: detectedOpencode.path,
        prompt: req.prompt,
        systemPrompt: cleanString(req.systemPrompt),
        images: Array.isArray(req.images) ? req.images : [],
        cwd,
        permission: cleanString(req.permission) || 'read-only',
        model: requestModel,
        reasoningEffort,
        sessionId: ephemeral ? '' : cleanString(req.sessionId),
        ephemeral,
        signal: controller.signal,
        onStepUpdate: snapshot => translator.onUpdate(snapshot),
        askQuestion: ctx.askQuestion,
        registerSteer: ctx.registerSteer,
        home,
        env
      });

      if (acpResult?.acpUnsupported === true && !controller.signal.aborted) {
        const cliResult = await runOpencodeExec({
          binPath: detectedOpencode.path,
          fromPath: Boolean(detectedOpencode.fromPath),
          prompt: req.prompt,
          systemPrompt: cleanString(req.systemPrompt),
          cwd,
          permission: cleanString(req.permission) || 'read-only',
          model: requestModel,
          sessionId: ephemeral ? '' : cleanString(req.sessionId),
          ephemeral,
          signal: controller.signal,
          emit: event => {
            try { emit(event); } catch {}
          },
          home,
          env
        });
        if (cliResult?.ok === false) {
          return {
            ok: false,
            result: cliResult,
            error: {
              code: cliResult.code || 'opencode-exec-failed',
              message: cliResult.error || 'OpenCode execution failed'
            }
          };
        }
        await refreshProbeCacheForEnv(env, home);
        return { ok: true, result: cliResult };
      }

      if (acpResult?.ok === false) {
        const error = {
          code: acpResult.code || 'opencode-acp-failed',
          message: acpResult.error || 'OpenCode ACP execution failed'
        };
        translator.fail(error);
        return { ok: false, result: acpResult, error };
      }
      translator.done(acpResult);
      await refreshProbeCacheForEnv(env, home);
      return { ok: true, result: acpResult };
    }

    let model = requestModel;
    if (model.toLowerCase().startsWith('codebuddy/')) {
      model = model.slice('codebuddy/'.length);
    }
    if (model.toLowerCase() === 'default') model = '';
    if (model.toLowerCase() === 'codebuddy') model = '';

    const detected = await detectCodebuddyBinary({
      home,
      env,
      probeTimeoutMs: RUN_DETECT_TIMEOUT_MS
    });
    if (!detected?.available || !detected.path) {
      throw codedError('codebuddy-unavailable', 'CodeBuddy CLI was not found on this machine');
    }

    const requestedEffort = cleanString(req.reasoningEffort);
    const reasoningEffort = requestedEffort && requestedEffort.toLowerCase() !== 'none'
      ? requestedEffort
      : '';

    let metaByModel = new Map();
    try {
      metaByModel = readCodebuddyLocalStorageMetadata({ home, env }).metaByModel;
    } catch {
      metaByModel = new Map();
    }
    resolveContextWindow = candidate => resolveLocalContextWindow(metaByModel, candidate, model);

    const result = await runCodebuddyAcpExec({
      binPath: detected.path,
      fromPath: Boolean(detected.fromPath),
      prompt: req.prompt,
      systemPrompt: cleanString(req.systemPrompt),
      images: Array.isArray(req.images) ? req.images : [],
      cwd,
      permission: cleanString(req.permission) || 'read-only',
      model,
      reasoningEffort,
      sessionId: ephemeral ? '' : cleanString(req.sessionId),
      ephemeral,
      proxyUrl: cleanString(settings.proxyUrl),
      proxyBypass: cleanString(settings.proxyBypass),
      signal: controller.signal,
      onStepUpdate: snapshot => translator.onUpdate(snapshot),
      askQuestion: ctx.askQuestion,
      registerSteer: ctx.registerSteer,
      home,
      env
    });

    if (result?.ok === false) {
      const error = {
        code: result.code || 'codebuddy-exec-failed',
        message: result.error || 'CodeBuddy execution failed'
      };
      translator.fail(error);
      return { ok: false, result, error };
    }

    translator.done(result);
    await refreshProbeCacheForEnv(env, home);
    return { ok: true, result };
  } catch (error) {
    translator.fail(error);
    return { ok: false, error };
  } finally {
    if (forwardAbort) externalSignal.removeEventListener('abort', forwardAbort);
    if (onSigint) process.removeListener('SIGINT', onSigint);
    if (onSigterm) process.removeListener('SIGTERM', onSigterm);
  }
}

/** Dispatch one protocol v1 request. Probe writes one JSON line; run writes NDJSON events. */
export async function handleAdapterRequest(request = {}, context = {}) {
  const normalized = toExecArgs(request, context);
  const req = normalized.request;
  const ctx = normalized.context;
  const stdout = ctx.stdout || process.stdout;
  const action = cleanString(ctx.action || req.action).toLowerCase();

  if (action === 'probe') {
    const payload = await runProbeAction({ ...ctx, request: req, stdout });
    return { action: 'probe', exitCode: 0, payload };
  }

  if (action === 'run') {
    const outcome = await runExecAction(req, { ...ctx, stdout });
    return { action: 'run', exitCode: outcome.ok ? 0 : 1, ...outcome };
  }

  if (action === 'quota') {
    const payload = await runQuotaAction({ ...ctx, request: req, stdout });
    return { action: 'quota', exitCode: 0, payload };
  }

  writeJsonLine(stdout, {
    type: 'error',
    code: 'invalid-action',
    message: 'Expected adapter action "probe", "run" or "quota"'
  });
  return { action, exitCode: 1 };
}

async function readAdapterRequest(stream = process.stdin) {
  if (!stream || stream.isTTY) return {};
  let raw = '';
  for await (const chunk of stream) {
    raw += chunk;
    if (Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BYTES) {
      throw codedError('request-too-large', 'Adapter request exceeded the input limit');
    }
  }

  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to the single-line fallback below.
  }

  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const candidate = line.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Keep scanning for the final valid JSON object.
    }
  }
  throw codedError('invalid-request', 'Invalid adapter request JSON');
}

function createInteractiveControlChannel(stream, emit) {
  const pendingQuestions = new Map();
  const steerListeners = new Set();
  let buffer = '';
  let closed = false;

  const handleLine = rawLine => {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const type = cleanString(msg.type).toLowerCase();
    if (type === 'steer') {
      for (const listener of steerListeners) {
        try { listener(msg); } catch {}
      }
      return;
    }
    if (type === 'question_reply') {
      const id = cleanString(msg.id || msg.requestId);
      const resolver = id
        ? pendingQuestions.get(id)
        : (pendingQuestions.size === 1 ? pendingQuestions.values().next().value : null);
      if (!resolver) return;
      if (id) pendingQuestions.delete(id);
      else pendingQuestions.clear();
      resolver(msg);
    }
  };

  const onData = chunk => {
    buffer += String(chunk);
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      handleLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      if (Buffer.byteLength(buffer, 'utf8') > MAX_REQUEST_BYTES) buffer = '';
    }
  };

  const onClose = () => {
    closed = true;
    if (buffer.trim()) handleLine(buffer);
    buffer = '';
    for (const resolver of pendingQuestions.values()) resolver(null);
    pendingQuestions.clear();
  };

  stream.on('data', onData);
  stream.once('end', onClose);
  stream.once('close', onClose);

  return {
    askQuestion(question) {
      if (closed) return Promise.resolve(null);
      const id = cleanString(question?.id) || `q_${Date.now()}`;
      return new Promise(resolveQuestion => {
        pendingQuestions.set(id, resolveQuestion);
        emit({ type: 'question', ...question, id });
      });
    },
    registerSteer(listener) {
      steerListeners.add(listener);
      return () => steerListeners.delete(listener);
    },
    close() {
      stream.removeListener('data', onData);
      stream.removeListener('end', onClose);
      stream.removeListener('close', onClose);
      try { stream.pause?.(); } catch {}
      try { stream.unref?.(); } catch {}
      onClose();
    }
  };
}

async function readFirstLineAndAttach(stream = process.stdin) {
  if (!stream || stream.isTTY) return { request: {}, restStream: null };
  stream.setEncoding?.('utf8');
  return await new Promise((resolveReq, rejectReq) => {
    let raw = '';
    const cleanup = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };
    const finishLine = (line, remainder) => {
      cleanup();
      const trimmed = line.trim();
      if (!trimmed) {
        resolveReq({ request: {}, remainder: '' });
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolveReq({ request: parsed, remainder });
          return;
        }
      } catch {}
      rejectReq(codedError('invalid-request', 'Invalid adapter request JSON'));
    };
    const onData = chunk => {
      raw += String(chunk);
      if (Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BYTES) {
        cleanup();
        rejectReq(codedError('request-too-large', 'Adapter request exceeded the input limit'));
        return;
      }
      const nl = raw.indexOf('\n');
      if (nl !== -1) finishLine(raw.slice(0, nl), raw.slice(nl + 1));
    };
    const onEnd = () => finishLine(raw, '');
    const onError = err => { cleanup(); rejectReq(err); };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

async function main(argv = process.argv) {
  const argvAction = cleanString(argv[2]).toLowerCase();
  let request = {};
  let control = null;
  let remainder = '';
  try {
    if (argvAction === 'run') {
      const first = await readFirstLineAndAttach(process.stdin);
      request = first.request;
      remainder = first.remainder || '';
    } else {
      request = await readAdapterRequest(process.stdin);
    }
  } catch (error) {
    if (argvAction !== 'probe') {
      writeJsonLine(process.stdout, {
        type: 'error',
        code: 'invalid-request',
        message: cleanLabel(error?.message || error) || 'Invalid adapter request JSON'
      });
      return 1;
    }
    writeJsonLine(process.stdout, unavailableProbe(error?.message || error));
    return 0;
  }

  const action = argvAction || cleanString(request.action).toLowerCase();
  if (action === 'run' && process.stdin && !process.stdin.isTTY) {
    control = createInteractiveControlChannel(process.stdin, event => writeJsonLine(process.stdout, event));
    if (remainder) process.stdin.emit('data', remainder);
  }
  try {
    const outcome = await handleAdapterRequest(
      { ...request, action },
      {
        env: process.env,
        stdout: process.stdout,
        stderr: process.stderr,
        action,
        ...(control ? { askQuestion: control.askQuestion, registerSteer: control.registerSteer } : {})
      }
    );
    return Number.isInteger(outcome.exitCode) ? outcome.exitCode : 0;
  } finally {
    control?.close();
  }
}

if (isDirectRun()) {
  main()
    .then(exitCode => {
      const code = Number.isInteger(exitCode) ? exitCode : 0;
      process.exitCode = code;
      if (process.stdout?.writableNeedDrain) {
        process.stdout.once('drain', () => process.exit(code));
      } else {
        process.exit(code);
      }
    })
    .catch(error => {
      writeJsonLine(process.stdout, {
        type: 'error',
        code: 'adapter-fatal',
        message: cleanLabel(redactSecrets(error?.message || error)) || 'Adapter failed'
      });
      process.exitCode = 1;
      process.exit(1);
    });
}
