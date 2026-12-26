import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import * as defaultBridge from './codebuddy-bridge.mjs';
import * as defaultOpencodeBridge from './opencode-bridge.mjs';
import * as defaultDshBridge from './dsh-bridge.mjs';
import { createSettingsStore, PERMISSIONS, resolveDataDir } from './settings.mjs';
import { createSessionStore } from './session-store.mjs';

export const DEFAULT_WORKER_TIMEOUT_MS = 1_800_000;
export const MAX_WORKER_TIMEOUT_MS = 3_600_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

const CANCEL_POLL_MS = 300;
const SAVE_THROTTLE_MS = 250;
const OPENCODE_CATALOG_CACHE_TTL_MS = 60_000;
const PERMISSION_RANK = new Map(PERMISSIONS.map((permission, index) => [permission, index]));

function codedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function clone(value) {
  return value && typeof value === 'object' ? structuredClone(value) : value;
}

function nowIso() {
  return new Date().toISOString();
}

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function normalizeOptions(input) {
  if (typeof input === 'string') return { prompt: input };
  return input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
}

function cleanString(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function resolveWorkerTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_WORKER_TIMEOUT_MS;
  return Math.min(MAX_WORKER_TIMEOUT_MS, Math.max(1, Math.floor(n)));
}

function resolveIdleTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.floor(n);
}

function resolveMaxSteps(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function permissionRank(permission) {
  return PERMISSION_RANK.has(permission) ? PERMISSION_RANK.get(permission) : -1;
}

function resolveUserHome(env, home) {
  if (typeof home === 'string' && home.trim()) return resolve(home.trim());
  const candidates = [
    env?.HOME,
    env?.USERPROFILE,
    env?.HOMEDRIVE && env?.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : ''
  ];
  const fromEnv = candidates.find(value => typeof value === 'string' && value.trim());
  return fromEnv ? resolve(fromEnv.trim()) : homedir();
}

/**
 * Create the CodeBuddy domain service shared by the MCP server and sidecar UI.
 *
 * bridge is injectable for tests; when omitted the real
 * ./codebuddy-bridge.mjs implementation is used.
 */
export function createCodebuddyService({
  dataDir,
  home,
  env = process.env,
  bridge,
  opencodeBridge,
  dshBridge,
  version = ''
} = {}) {
  const resolvedHome = resolveUserHome(env, home);
  const resolvedDataDir = dataDir && String(dataDir).trim()
    ? resolve(String(dataDir).trim())
    : resolveDataDir(env, resolvedHome);

  const injectedBridge = bridge && typeof bridge === 'object' ? bridge : null;
  const bridgeImpl = injectedBridge || defaultBridge;
  const opencodeImpl = opencodeBridge && typeof opencodeBridge === 'object'
    ? opencodeBridge
    : (injectedBridge ? null : defaultOpencodeBridge);
  const dshImpl = dshBridge && typeof dshBridge === 'object'
    ? dshBridge
    : (injectedBridge ? null : defaultDshBridge);

  const bridgeFn = name => {
    const candidate = bridgeImpl[name];
    return typeof candidate === 'function' ? candidate : null;
  };
  let opencodeCache = null;
  let opencodeCacheAt = 0;
  let dshCache = null;
  let dshCacheAt = 0;
  let opencodeUsageCache = null;
  let opencodeUsageKey = '';
  let opencodeUsageAt = 0;

  const settings = createSettingsStore(resolvedDataDir);
  const sessions = createSessionStore(resolvedDataDir);
  const runs = new Map();
  let closed = false;

  let quotaReader = null;
  const createQuotaReader = bridgeFn('createCodebuddyQuotaReader');
  if (typeof createQuotaReader === 'function') {
    try {
      quotaReader = createQuotaReader({ home: resolvedHome, env });
    } catch {
      quotaReader = null;
    }
  }

  function enforceEnabled(snapshot) {
    if (snapshot.enabled === false) {
      throw codedError('plugin-disabled', 'CodeBuddy integration is disabled in settings', {
        statusCode: 403
      });
    }
  }

  function enforcePermission(requested, snapshot) {
    const permission = cleanString(requested, 'read-only');
    if (!PERMISSION_RANK.has(permission)) {
      throw codedError('invalid-permission', `Unknown permission level: ${permission}`, {
        permission,
        allowed: [...PERMISSIONS],
        statusCode: 400
      });
    }
    if (permissionRank(permission) > permissionRank(snapshot.permissionCeiling)) {
      throw codedError(
        'permission-ceiling-exceeded',
        `Permission "${permission}" exceeds the configured ceiling "${snapshot.permissionCeiling}"`,
        { permission, ceiling: snapshot.permissionCeiling, statusCode: 403 }
      );
    }
    return permission;
  }

  async function resolveBinary(force = false) {
    const injectedDetect = injectedBridge && typeof injectedBridge.detectCodebuddyBinary === 'function'
      ? injectedBridge.detectCodebuddyBinary
      : null;
    const injectedList = injectedBridge && typeof injectedBridge.listCodebuddyModels === 'function'
      ? injectedBridge.listCodebuddyModels
      : null;

    const detectFns = injectedBridge
      ? (injectedDetect ? [injectedDetect] : [])
      : [bridgeFn('detectCodebuddyBinary')].filter(fn => typeof fn === 'function');
    const listFns = injectedBridge
      ? (injectedList ? [injectedList] : [])
      : [bridgeFn('listCodebuddyModels')].filter(fn => typeof fn === 'function');

    for (const detect of detectFns) {
      try {
        const detected = await detect({ force, home: resolvedHome, env });
        if (detected && detected.available !== false && (detected.path || detected.available === true)) {
          return {
            path: detected.path ? String(detected.path) : 'codebuddy',
            fromPath: Boolean(detected.fromPath),
            version: detected.version || '',
            available: true
          };
        }
      } catch {
        // Try the next probe.
      }
    }

    for (const listModels of listFns) {
      try {
        const catalog = await listModels({ force, home: resolvedHome, env });
        if (catalog && catalog.available !== false
          && (catalog.path || catalog.available === true || Array.isArray(catalog.models))) {
          return {
            path: catalog.path ? String(catalog.path) : 'codebuddy',
            fromPath: Boolean(catalog.fromPath),
            version: catalog.version || '',
            available: true
          };
        }
      } catch {
        // Try the next probe.
      }
    }

    throw codedError('codebuddy-unavailable', 'CodeBuddy CLI was not found on this machine', {
      statusCode: 503
    });
  }

  async function getCatalog(options = {}) {
    const force = Boolean(options?.force);
    const listModels = bridgeFn('listCodebuddyModels');
    if (typeof listModels !== 'function') {
      return { available: false, path: '', version: '', models: [], defaultModel: '', defaultEffort: '' };
    }
    const catalog = await listModels({ force, home: resolvedHome, env });
    const out = catalog && typeof catalog === 'object' ? { ...catalog } : {};
    if (!Array.isArray(out.models)) out.models = [];
    return out;
  }

  async function getOpencodeCatalog(options = {}) {
    const force = Boolean(options?.force);
    const listModels = opencodeImpl && typeof opencodeImpl.listOpencodeModels === 'function'
      ? opencodeImpl.listOpencodeModels
      : null;
    if (!listModels) {
      return { available: false, path: '', version: '', source: '', defaultModel: '', models: [], error: '' };
    }
    const now = Date.now();
    if (!force && opencodeCache && (now - opencodeCacheAt) < OPENCODE_CATALOG_CACHE_TTL_MS) {
      return opencodeCache;
    }
    try {
      const raw = await listModels({ force, home: resolvedHome, env });
      const normalized = {
        available: Boolean(raw?.available),
        path: cleanString(raw?.path),
        version: cleanString(raw?.version),
        source: cleanString(raw?.source),
        defaultModel: cleanString(raw?.defaultModel),
        models: Array.isArray(raw?.models) ? raw.models : [],
        error: cleanString(raw?.error)
      };
      opencodeCache = normalized;
      opencodeCacheAt = Date.now();
      return normalized;
    } catch {
      return { available: false, path: '', version: '', source: '', defaultModel: '', models: [], error: '' };
    }
  }

  async function getDshCatalog(options = {}) {
    const force = Boolean(options?.force);
    const listModels = dshImpl && typeof dshImpl.listDshModels === 'function'
      ? dshImpl.listDshModels
      : null;
    if (!listModels) {
      return { available: false, path: '', version: '', source: '', defaultModel: '', models: [], error: '' };
    }
    const now = Date.now();
    if (!force && dshCache && (now - dshCacheAt) < OPENCODE_CATALOG_CACHE_TTL_MS) {
      return dshCache;
    }
    try {
      const raw = await listModels({ force, home: resolvedHome, env });
      const normalized = {
        available: Boolean(raw?.available),
        path: cleanString(raw?.path),
        version: cleanString(raw?.version),
        source: cleanString(raw?.source),
        defaultModel: cleanString(raw?.defaultModel),
        models: Array.isArray(raw?.models) ? raw.models : [],
        error: cleanString(raw?.error)
      };
      dshCache = normalized;
      dshCacheAt = Date.now();
      return normalized;
    } catch {
      return { available: false, path: '', version: '', source: '', defaultModel: '', models: [], error: '' };
    }
  }

  async function getOpencodeUsage(options = {}) {
    const empty = {
      available: false,
      todayCalls: 0,
      todayTokens: 0,
      todayCost: 0,
      monthCalls: 0,
      monthTokens: 0,
      monthCost: 0,
      sessions: 0
    };
    if (injectedBridge) return empty;
    const force = Boolean(options?.force);
    const now = Date.now();
    if (!force && opencodeUsageCache && (now - opencodeUsageAt) < 30_000) {
      return opencodeUsageCache;
    }
    const dbPath = join(resolvedHome, '.local', 'share', 'opencode', 'opencode.db');
    if (!existsSync(dbPath)) {
      opencodeUsageCache = empty;
      opencodeUsageAt = now;
      return empty;
    }
    let key = '';
    try {
      const dbSt = statSync(dbPath);
      const walSt = existsSync(dbPath + '-wal') ? statSync(dbPath + '-wal') : null;
      key = `${dbSt.mtimeMs}:${dbSt.size}:${walSt ? `${walSt.mtimeMs}:${walSt.size}` : ''}`;
    } catch {
      return opencodeUsageCache || empty;
    }
    if (!force && opencodeUsageCache && opencodeUsageKey === key) {
      opencodeUsageAt = now;
      return opencodeUsageCache;
    }
    let db = null;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(dbPath, { readOnly: true });
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const todayMs = todayStart.getTime();
      const monthMs = now - 30 * 86_400_000;
      const rows = db.prepare(
        "SELECT session_id, time_created, data FROM session_message WHERE type = 'assistant' AND time_created >= ? ORDER BY time_created DESC LIMIT 5000"
      ).all(monthMs);
      let todayCalls = 0;
      let todayTokens = 0;
      let todayCost = 0;
      let monthCalls = 0;
      let monthTokens = 0;
      let monthCost = 0;
      const sessionIds = new Set();
      for (const row of rows) {
        let parsed;
        try { parsed = JSON.parse(row.data); } catch { continue; }
        const tk = parsed?.tokens;
        if (!tk || typeof tk !== 'object') continue;
        const total = (Number(tk.input) || 0) + (Number(tk.output) || 0) + (Number(tk.reasoning) || 0)
          + (Number(tk.cache?.read) || 0) + (Number(tk.cache?.write) || 0);
        const cost = Number(parsed?.cost) || 0;
        monthCalls += 1;
        monthTokens += total;
        monthCost += cost;
        if (row.session_id) sessionIds.add(row.session_id);
        if (Number(row.time_created) >= todayMs) {
          todayCalls += 1;
          todayTokens += total;
          todayCost += cost;
        }
      }
      const result = {
        available: true,
        todayCalls,
        todayTokens,
        todayCost: round2(todayCost),
        monthCalls,
        monthTokens,
        monthCost: round2(monthCost),
        sessions: sessionIds.size
      };
      opencodeUsageCache = result;
      opencodeUsageKey = key;
      opencodeUsageAt = now;
      return result;
    } catch {
      return opencodeUsageCache || empty;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function computeDshUsage(sessionList) {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();
    let todayCalls = 0;
    let totalCalls = 0;
    let totalTokens = 0;
    let lastModel = '';
    for (const s of Array.isArray(sessionList) ? sessionList : []) {
      const m = String(s?.resolvedModel || s?.model || '').toLowerCase();
      if (!m.startsWith('dsh/')) continue;
      totalCalls += 1;
      if (!lastModel) lastModel = s.resolvedModel || s.model || '';
      const u = s?.usage || {};
      totalTokens += (Number(u.inputTokens || u.input_tokens) || 0)
        + (Number(u.outputTokens || u.output_tokens) || 0);
      const ts = Date.parse(s.createdAt || s.updatedAt || '');
      if (Number.isFinite(ts) && ts >= todayMs) todayCalls += 1;
    }
    return { todayCalls, totalCalls, totalTokens, lastModel };
  }

  async function refreshCatalog() {
    const [catalog, opencode, dsh] = await Promise.all([
      getCatalog({ force: true }),
      getOpencodeCatalog({ force: true }),
      getDshCatalog({ force: true })
    ]);
    return { catalog, opencode, dsh };
  }

  async function getCredits(options = {}) {
    const force = Boolean(options?.force);
    const snapshot = settings.get();
    let quota = null;

    if (quotaReader) {
      try {
        quota = await quotaReader({
          force: Boolean(force),
          resetDay: snapshot.resetDay
        });
      } catch {
        quota = null;
      }
    }

    const budget = round2(Math.max(0, Number(snapshot.monthlyCredits) || 0));
    const used = round2(Math.max(0, Number(quota?.monthCredits ?? quota?.usedCredits ?? 0) || 0));
    const remainingCredits = round2(Math.max(0, budget - used));
    const remainingPercent = budget > 0
      ? Math.min(100, Math.max(0, Math.round((remainingCredits / budget) * 1000) / 10))
      : 0;

    return {
      ...(quota && typeof quota === 'object' ? quota : {}),
      monthlyCredits: budget,
      monthCredits: used,
      todayCredits: round2(Math.max(0, Number(quota?.todayCredits) || 0)),
      remainingCredits,
      remainingPercent,
      resetDay: snapshot.resetDay,
      available: typeof quota?.available === 'boolean' ? quota.available : Boolean(quota)
    };
  }

  async function getStatus(options = {}) {
    const forceCatalog = Boolean(options?.forceCatalog);
    const forceCredits = Boolean(options?.forceCredits);
    const snapshot = settings.get();
    const [catalog, opencode, dsh, credits, opencodeUsage] = await Promise.all([
      getCatalog({ force: forceCatalog }),
      getOpencodeCatalog({ force: forceCatalog }),
      getDshCatalog({ force: forceCatalog }),
      getCredits({ force: forceCredits }),
      getOpencodeUsage({ force: forceCredits })
    ]);

    let recentSessions = [];
    try {
      recentSessions = sessions.listSessions({ limit: 50 })
        .map(({ steps, text, ...summary }) => summary);
    } catch {
      recentSessions = [];
    }
    const dshUsage = computeDshUsage(recentSessions);

    return {
      enabled: snapshot.enabled,
      version,
      settings: snapshot,
      catalog,
      opencode,
      dsh,
      credits,
      opencodeUsage,
      dshUsage,
      models: Array.isArray(catalog.models) ? catalog.models : [],
      defaultModel: catalog.defaultModel || '',
      defaultEffort: catalog.defaultEffort || '',
      permissionCeiling: snapshot.permissionCeiling,
      language: snapshot.language,
      recentSessions: recentSessions.slice(0, 20),
      runningWorkers: recentSessions.filter(s => s.status === 'running' || s.status === 'starting')
        .length
    };
  }

  function applyStepUpdate(session, update) {
    if (!update || typeof update !== 'object') return;
    if (Array.isArray(update.steps)) session.steps = update.steps;
    if (update.codebuddySessionId) session.codebuddySessionId = update.codebuddySessionId;
    if (update.resolvedModel) session.resolvedModel = update.resolvedModel;
    if (update.resumeCommand) session.resumeCommand = update.resumeCommand;
    if (update.usage && typeof update.usage === 'object') session.usage = { ...update.usage };
    if (update.touchedFiles && Array.isArray(update.touchedFiles)) {
      session.touchedFiles = update.touchedFiles;
      session.totalAdded = Number(update.totalAdded) || 0;
      session.totalRemoved = Number(update.totalRemoved) || 0;
    }
    if (Number.isFinite(update.speedTps)) session.speedTps = update.speedTps;
    if (update.phase) session.phase = update.phase;
    session.updatedAt = nowIso();
  }

  function finalizeSuccess(session, result, controller) {
    if (controller?.signal?.aborted || sessions.isCancelRequested(session.id)) {
      return finalizeFailure(session, codedError('cancelled', 'Cancelled'), controller);
    }
    if (!result || typeof result !== 'object') result = {};
    if (result.ok === false) {
      session.status = 'failed';
      session.error = cleanString(result.error, 'CodeBuddy run failed');
      if (result.code) session.errorCode = result.code;
    } else {
      session.status = 'completed';
    }
    if (result.text != null) session.text = String(result.text);
    if (Array.isArray(result.steps)) session.steps = result.steps;
    if (result.codebuddySessionId) session.codebuddySessionId = result.codebuddySessionId;
    if (result.resolvedModel) session.resolvedModel = result.resolvedModel;
    if (result.resumeCommand) session.resumeCommand = result.resumeCommand;
    if (result.usage && typeof result.usage === 'object') session.usage = { ...result.usage };
    if (Array.isArray(result.touchedFiles)) {
      session.touchedFiles = result.touchedFiles;
      session.totalAdded = Number(result.totalAdded) || 0;
      session.totalRemoved = Number(result.totalRemoved) || 0;
    }
    if (result.codebuddyContextWindow) session.codebuddyContextWindow = result.codebuddyContextWindow;
    if (result.contextWindow != null) session.contextWindow = result.contextWindow;
    if (Number.isFinite(result.durationMs)) session.durationMs = result.durationMs;
    if (Number.isFinite(result.speedTps)) session.speedTps = result.speedTps;
    session.finishedAt = nowIso();
    session.updatedAt = session.finishedAt;
    delete session.pid;
    delete session.workerPid;
    delete session.ownerPid;
    return session;
  }

  function finalizeFailure(session, err, controller) {
    const cancelled = Boolean(controller?.signal?.aborted) || sessions.isCancelRequested(session.id);
    const timedOut = !cancelled && (err?.code === 'TIMEOUT' || err?.name === 'TimeoutError');
    session.status = cancelled ? 'cancelled' : (timedOut ? 'timeout' : 'failed');
    session.error = cancelled
      ? 'Cancelled'
      : cleanString(err?.message, 'CodeBuddy run failed');
    if (!cancelled && err?.code) session.errorCode = err.code;
    session.finishedAt = nowIso();
    session.updatedAt = session.finishedAt;
    delete session.pid;
    delete session.workerPid;
    delete session.ownerPid;
    return session;
  }

  async function launch(kind, rawOptions, background) {
    if (closed) {
      throw codedError('service-closed', 'CodeBuddy service is shutting down', {
        statusCode: 503
      });
    }
    const opts = normalizeOptions(rawOptions);
    const snapshot = settings.get();
    enforceEnabled(snapshot);

    const prompt = cleanString(opts.prompt, '');
    if (!prompt) {
      throw codedError('prompt-required', 'A non-empty prompt is required', {
        statusCode: 400
      });
    }

    const permission = enforcePermission(opts.permission, snapshot);
    const runExec = bridgeFn('runCodebuddyExec');
    if (typeof runExec !== 'function') {
      throw codedError('codebuddy-runner-unavailable', 'CodeBuddy runner is unavailable', {
        statusCode: 503
      });
    }
    const explicitBin = cleanString(opts.binPath, '');
    const detected = explicitBin
      ? { path: explicitBin, fromPath: Boolean(opts.fromPath), version: '', available: true }
      : await resolveBinary(Boolean(opts.forceDetect));

    const resumeSessionId = cleanString(opts.sessionId, '');
    const parent = resumeSessionId ? sessions.getSession(resumeSessionId) : null;
    if (resumeSessionId && !parent && opts.requireSession === true) {
      throw codedError('session-not-found', `Session not found: ${resumeSessionId}`, {
        sessionId: resumeSessionId,
        statusCode: 404
      });
    }

    const modelSetting = cleanString(opts.model, cleanString(snapshot.defaultModel, ''));
    const model = modelSetting === 'default' ? '' : modelSetting;
    const effort = cleanString(opts.effort, '')
      || cleanString(opts.reasoningEffort, '')
      || cleanString(snapshot.defaultEffort, '');
    if (effort && typeof defaultBridge.isValidCodebuddyEffort === 'function'
      && !defaultBridge.isValidCodebuddyEffort(effort)) {
      throw codedError('invalid-reasoning-effort', `Invalid reasoning effort: ${effort}`);
    }

    const cwd = cleanString(opts.cwd, cleanString(parent?.cwd, process.cwd()));
    const id = sessions.allocateId();
    const conversationId = cleanString(opts.conversationId, cleanString(parent?.conversationId, id));
    const codebuddySessionId = cleanString(
      opts.codebuddySessionId,
      cleanString(parent?.codebuddySessionId, '')
    );
    const ephemeral = Boolean(opts.ephemeral);
    const startedAt = nowIso();

    const session = {
      id,
      kind,
      status: 'running',
      conversationId,
      prompt,
      cwd,
      permission,
      model,
      effort,
      ephemeral,
      codebuddySessionId,
      resumeOf: parent ? parent.id : '',
      pid: process.pid,
      createdAt: startedAt,
      updatedAt: startedAt,
      startedAt,
      steps: [],
      text: ''
    };
    sessions.saveSession(session);

    const controller = new AbortController();
    let saveTimer = null;
    let cancelTimer = null;
    let finished = false;

    const persist = () => {
      if (finished && session.status === 'running') return;
      try {
        sessions.saveSession(session);
      } catch {
        // Persistence failures must not kill the CLI child.
      }
    };

    const scheduleSave = () => {
      if (saveTimer) return;
      saveTimer = setTimeout(() => {
        saveTimer = null;
        persist();
      }, SAVE_THROTTLE_MS);
      saveTimer.unref?.();
    };

    const stopCancelPolling = () => {
      if (cancelTimer) {
        clearInterval(cancelTimer);
        cancelTimer = null;
      }
    };

    const flushAndFinish = () => {
      finished = true;
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      stopCancelPolling();
      try {
        sessions.saveSession(session);
      } catch {
        // Best effort.
      }
      sessions.clearCancel(session.id);
    };

    const checkCancel = () => {
      if (controller.signal.aborted) return;
      if (!sessions.isCancelRequested(session.id)) return;
      if (session.status === 'running' || session.status === 'starting') {
        session.status = 'cancelled';
        session.error = 'Cancelled';
        session.updatedAt = nowIso();
        scheduleSave();
      }
      controller.abort();
    };

    cancelTimer = setInterval(checkCancel, CANCEL_POLL_MS);
    cancelTimer.unref?.();
    checkCancel();

    const runOptions = {
      binPath: detected.path,
      fromPath: detected.fromPath,
      prompt,
      systemPrompt: cleanString(opts.systemPrompt, ''),
      cwd,
      permission,
      disableAllTools: Boolean(opts.disableAllTools),
      model,
      reasoningEffort: effort,
      ephemeral,
      maxSteps: resolveMaxSteps(opts.maxSteps),
      sessionId: codebuddySessionId,
      timeoutMs: resolveWorkerTimeout(opts.timeoutMs),
      idleTimeoutMs: resolveIdleTimeout(opts.idleTimeoutMs),
      signal: controller.signal,
      home: resolvedHome,
      env,
      proxyUrl: cleanString(opts.proxyUrl, snapshot.proxyUrl),
      proxyBypass: cleanString(opts.proxyBypass, snapshot.proxyBypass),
      onStepUpdate: update => {
        applyStepUpdate(session, update);
        checkCancel();
        scheduleSave();
        if (typeof opts.onStepUpdate === 'function') {
          try {
            opts.onStepUpdate(update);
          } catch {
            // User callbacks are isolated.
          }
        }
      }
    };

    const runPromise = (async () => {
      let result;
      try {
        result = await runExec(runOptions);
        finalizeSuccess(session, result, controller);
      } catch (err) {
        finalizeFailure(session, err, controller);
      }
      flushAndFinish();
      runs.delete(session.id);
      return clone(session);
    })();

    runs.set(session.id, { controller, promise: runPromise, session });

    if (background) return clone(session);
    const finalSession = await runPromise;
    if (finalSession.status !== 'completed') {
      const err = codedError(
        finalSession.errorCode || 'codebuddy-run-failed',
        finalSession.error || 'CodeBuddy run failed',
        { sessionId: finalSession.id, status: finalSession.status }
      );
      throw err;
    }
    return finalSession;
  }

  async function ask(opts = {}) {
    const finalSession = await launch('ask', opts, false);
    return {
      ok: true,
      status: finalSession.status,
      sessionId: finalSession.id,
      conversationId: finalSession.conversationId,
      codebuddySessionId: finalSession.codebuddySessionId || '',
      resumeCommand: finalSession.resumeCommand || '',
      text: finalSession.text || '',
      steps: Array.isArray(finalSession.steps) ? finalSession.steps : [],
      usage: finalSession.usage || null,
      model: finalSession.resolvedModel || finalSession.model || '',
      permission: finalSession.permission,
      durationMs: finalSession.durationMs || 0,
      touchedFiles: Array.isArray(finalSession.touchedFiles) ? finalSession.touchedFiles : [],
      totalAdded: Number(finalSession.totalAdded) || 0,
      totalRemoved: Number(finalSession.totalRemoved) || 0,
      ...(finalSession.ephemeral ? { ephemeral: true, resumable: false } : {})
    };
  }

  async function startWorker(opts = {}) {
    const session = await launch('worker', opts, true);
    return { ...session, sessionId: session.id };
  }

  async function stopWorker(id) {
    const sessionId = cleanString(id, '');
    if (!sessionId) return false;
    const session = sessions.getSession(sessionId);
    const run = runs.get(sessionId);
    if (!session && !run) return false;
    const active = session && (session.status === 'running' || session.status === 'starting');
    if (!run && !active) return false;

    sessions.requestCancel(sessionId);

    if (active) {
      session.status = 'cancelled';
      session.error = 'Cancelled';
      session.finishedAt = nowIso();
      session.updatedAt = session.finishedAt;
      delete session.pid;
      delete session.workerPid;
      delete session.ownerPid;
      try {
        sessions.saveSession(session);
      } catch {
        // Best effort.
      }
    }

    if (run) {
      run.controller.abort();
    }
    return true;
  }

  function clearFinished() {
    for (const [id, run] of [...runs]) {
      if (!run.session || run.session.status !== 'running') runs.delete(id);
    }
    return sessions.clearFinished();
  }

  function close() {
    closed = true;
    for (const run of [...runs.values()]) {
      try {
        run.controller.abort();
      } catch {
        // Ignore individual abort failures during shutdown.
      }
    }
    return true;
  }

  return {
    dataDir: resolvedDataDir,
    home: resolvedHome,
    env,
    version,
    settings,
    sessions,
    getCatalog,
    getOpencodeCatalog,
    refreshCatalog,
    getCredits,
    getStatus,
    ask,
    startWorker,
    stopWorker,
    clearFinished,
    close,
    shutdown: close,
    dispose: close,
    get closed() {
      return closed;
    }
  };
}
