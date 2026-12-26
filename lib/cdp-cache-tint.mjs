// Tints native Antigravity sidebar conversation timestamps by KV cache warmth via local CDP.
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { forEachChatPage } from './cdp-pin.mjs';

const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const DEFAULT_MAX_AGE_MS = 35 * 60_000;
const TAIL_BYTES = 16 * 1024;
export const CACHE_WARM_MS = 5 * 60_000;
export const CACHE_COOLING_MS = 15 * 60_000;
export const CACHE_COLD_MS = 30 * 60_000;

export function resolveAntigravityBrainDir(env = process.env, home = homedir()) {
  const explicit = env?.ANTIGRAVITY_APP_DATA_DIR || env?.AGY_APP_DATA_DIR || env?.ANTIGRAVITY_HOME;
  if (typeof explicit === 'string' && explicit.trim()) {
    return join(explicit.trim(), 'brain');
  }
  return join(home, '.gemini', 'antigravity', 'brain');
}

function readTailUtf8(filePath, size) {
  const bytesToRead = Math.min(size, TAIL_BYTES);
  if (bytesToRead <= 0) return '';
  const start = Math.max(0, size - bytesToRead);
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(bytesToRead);
    const n = readSync(fd, buf, 0, bytesToRead, start);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function extractLatestPlannerTimestamp(tailText, fallbackMs) {
  const lines = String(tailText || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.type !== 'PLANNER_RESPONSE') continue;
      if (typeof obj.created_at === 'number' && Number.isFinite(obj.created_at)) return obj.created_at;
      if (typeof obj.created_at === 'string') {
        const parsed = Date.parse(obj.created_at);
        if (Number.isFinite(parsed)) return parsed;
      }
    } catch {}
  }
  return fallbackMs;
}

export function createCacheTimestampScanner({ env = process.env, home = homedir(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const cache = new Map();

  return function scan(now = Date.now()) {
    const brainDir = resolveAntigravityBrainDir(env, home);
    if (!existsSync(brainDir)) return {};
    let entries;
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return {};
    }

    const result = {};
    const seen = new Set();
    for (const entry of entries) {
      if (!entry.isDirectory() || !CONVERSATION_ID_RE.test(entry.name)) continue;
      const cid = entry.name;
      const logPath = join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try {
        st = statSync(logPath);
      } catch {
        continue;
      }
      if (!st.isFile() || now - st.mtimeMs > maxAgeMs) continue;
      seen.add(cid);
      const prev = cache.get(cid);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
        if (now - prev.lastTurnAt <= maxAgeMs) result[cid] = prev.lastTurnAt;
        continue;
      }
      let lastTurnAt = st.mtimeMs;
      try {
        const tail = readTailUtf8(logPath, st.size);
        lastTurnAt = extractLatestPlannerTimestamp(tail, st.mtimeMs);
      } catch {}
      cache.set(cid, { mtimeMs: st.mtimeMs, size: st.size, lastTurnAt });
      if (now - lastTurnAt <= maxAgeMs) result[cid] = lastTurnAt;
    }

    if (cache.size > 64) {
      for (const key of cache.keys()) {
        if (!seen.has(key)) cache.delete(key);
      }
    }
    return result;
  };
}

export function buildCacheTintScript({
  extId = 'agy-powertools-mods-buddy-bridge',
  stateKey = '__ptmodBuddyBridgeCacheTintState',
  version = '0.2.6-cache2',
  timestamps = {},
}) {
  const cfg = JSON.stringify({
    extId, stateKey, version,
    warmMs: CACHE_WARM_MS, coolingMs: CACHE_COOLING_MS, coldMs: CACHE_COLD_MS
  });
  const dataJson = JSON.stringify(timestamps || {});
  return `(() => {
  const CFG = ${cfg};
  const DATA = ${dataJson};
  const prev = window[CFG.stateKey];
  if (prev && prev.version === CFG.version && prev.active) {
    prev.updateData(DATA);
    return { status: 'updated' };
  }
  if (prev && typeof prev.cleanup === 'function') {
    try { prev.cleanup(); } catch {}
  }

  const STYLE_ID = CFG.extId + '-cache-tint-style';
  const state = {
    active: true,
    version: CFG.version,
    timestamps: DATA,
    tickTimer: null,
    observer: null,
    debounceTimer: null,
    updateData: null,
    cleanup: null,
  };
  window[CFG.stateKey] = state;

  function detectDarkTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/i);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 140;
      }
    } catch {}
    return document.documentElement.classList.contains('dark') || document.body.classList.contains('dark');
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '[data-bb-cache-tier="green"]{color:#15803d !important;opacity:1 !important;font-weight:600 !important;}',
      '[data-bb-cache-tier="orange"]{color:#d97706 !important;opacity:1 !important;font-weight:600 !important;}',
      '[data-bb-cache-tier="red"]{color:#dc2626 !important;opacity:1 !important;font-weight:600 !important;}',
      'html[data-bb-cache-dark="1"] [data-bb-cache-tier="green"]{color:#4ade80 !important;}',
      'html[data-bb-cache-dark="1"] [data-bb-cache-tier="orange"]{color:#fb923c !important;}',
      'html[data-bb-cache-dark="1"] [data-bb-cache-tier="red"]{color:#f87171 !important;}',
    ].join('\\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function formatAge(elapsedMs) {
    const sec = Math.max(0, Math.floor(elapsedMs / 1000));
    if (sec < 60) return sec + 's';
    const min = Math.floor(sec / 60);
    return min + 'm';
  }

  function restoreSpan(span) {
    if (!span) return;
    if (span.hasAttribute('data-bb-cache-tier')) {
      span.removeAttribute('data-bb-cache-tier');
    }
    if (span.hasAttribute('data-bb-native-time')) {
      span.textContent = span.getAttribute('data-bb-native-time') || '';
      span.removeAttribute('data-bb-native-time');
    }
  }

  function applyTint() {
    if (!state.active) return;
    ensureStyle();
    document.documentElement.setAttribute('data-bb-cache-dark', detectDarkTheme() ? '1' : '0');
    const now = Date.now();
    const rows = document.querySelectorAll('[data-testid="conversation-row-sidebar"]');
    for (const row of rows) {
      const link = row.querySelector('a[href*="/c/"]');
      const href = link?.getAttribute('href') || '';
      const match = href.match(/\\/c\\/([a-zA-Z0-9_-]+)/);
      const cid = match ? match[1] : '';
      const span = row.querySelector('.agy-row-status span[data-screenshot-volatile="true"]')
        || row.querySelector('span[data-screenshot-volatile="true"]');
      if (!span) continue;
      const ts = cid ? state.timestamps[cid] : undefined;
      if (!Number.isFinite(ts)) {
        restoreSpan(span);
        continue;
      }
      const elapsed = Math.max(0, now - ts);
      if (elapsed > CFG.coldMs) {
        restoreSpan(span);
        continue;
      }
      const tier = elapsed <= CFG.warmMs ? 'green' : elapsed <= CFG.coolingMs ? 'orange' : 'red';
      if (!span.hasAttribute('data-bb-native-time')) {
        span.setAttribute('data-bb-native-time', span.textContent || '');
      }
      if (span.getAttribute('data-bb-cache-tier') !== tier) {
        span.setAttribute('data-bb-cache-tier', tier);
      }
      const ageText = formatAge(elapsed);
      if (span.textContent !== ageText) {
        span.textContent = ageText;
      }
    }
  }

  function scheduleApply() {
    if (!state.active || state.debounceTimer) return;
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      applyTint();
    }, 200);
  }

  state.updateData = (nextData) => {
    state.timestamps = nextData && typeof nextData === 'object' ? nextData : {};
    applyTint();
  };

  state.cleanup = () => {
    state.active = false;
    clearInterval(state.tickTimer);
    clearTimeout(state.debounceTimer);
    try { state.observer?.disconnect(); } catch {}
    const spans = document.querySelectorAll('[data-bb-cache-tier], [data-bb-native-time]');
    for (const span of spans) restoreSpan(span);
    document.documentElement.removeAttribute('data-bb-cache-dark');
    document.getElementById(STYLE_ID)?.remove();
  };

  applyTint();
  state.tickTimer = setInterval(() => {
    if (!state.active || document.hidden) return;
    if (Object.keys(state.timestamps).length === 0) return;
    applyTint();
  }, 1000);

  const root = document.querySelector('[data-testid="conversation-list-sidebar"]') || document.body;
  if (root && typeof MutationObserver === 'function') {
    state.observer = new MutationObserver(scheduleApply);
    state.observer.observe(root, { childList: true, subtree: true });
  }
  return { status: 'mounted' };
})()`;
}

export function createSidebarCacheTint({
  extId = 'agy-powertools-mods-buddy-bridge',
  stateKey = '__ptmodBuddyBridgeCacheTintState',
  version = '0.2.6',
  env = process.env,
} = {}) {
  const scan = createCacheTimestampScanner({ env });
  let timer = null;
  let running = false;
  let inFlight = false;

  const tick = async () => {
    if (!running || inFlight) return;
    inFlight = true;
    try {
      const timestamps = scan();
      const expr = buildCacheTintScript({ extId, stateKey, version: `${version}-cache2`, timestamps });
      await forEachChatPage(expr, env);
    } catch {} finally {
      inFlight = false;
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      void tick();
      timer = setInterval(() => { void tick(); }, 8000);
      timer.unref?.();
    },
    stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
    },
    async unmount() {
      this.stop();
      const expr = `(() => { try { window[${JSON.stringify(stateKey)}]?.cleanup?.(); } catch {} })()`;
      try { await forEachChatPage(expr, env); } catch {}
    },
  };
}
