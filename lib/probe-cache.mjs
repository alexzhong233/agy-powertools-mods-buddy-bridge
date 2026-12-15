/**
 * @author zhongzhaorui
 *
 * Persistent 60-second model catalog probe cache stored at <dataDir>/probe-cache.json.
 * Uses only Node.js built-ins and atomic writes.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

export const PROBE_CACHE_TTL_MS = 60_000;
export const PROBE_CACHE_FILE_NAME = 'probe-cache.json';

function resolveNow(now) {
  const value = typeof now === 'function' ? Number(now()) : Number(now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

export function probeCachePath(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('probeCachePath requires a dataDir string');
  }
  return join(resolve(dataDir.trim()), PROBE_CACHE_FILE_NAME);
}

export function readProbeCacheEntry(dataDir, { now = Date.now, ttlMs = PROBE_CACHE_TTL_MS } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return null;
  const filePath = probeCachePath(dataDir);
  if (!existsSync(filePath)) return null;
  let parsed;
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const cachedAt = Number(parsed.cachedAt ?? parsed.updatedAt ?? parsed.probedAt);
  if (!Number.isFinite(cachedAt) || cachedAt <= 0) return null;
  const maxAgeMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : PROBE_CACHE_TTL_MS;
  const ageMs = resolveNow(now) - cachedAt;
  if (ageMs < 0 || ageMs > maxAgeMs) return null;
  const payload = parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)
    ? parsed.payload
    : null;
  if (!payload) return null;
  return { cachedAt, ...(parsed.backends ? { backends: parsed.backends } : {}), payload };
}

/** Read a fresh cached probe payload, or null when missing/expired/corrupt. */
export function readProbeCache(dataDir, options = {}) {
  const entry = readProbeCacheEntry(dataDir, options);
  return entry ? structuredClone(entry.payload) : null;
}

export function isProbeCacheFresh(dataDir, options = {}) {
  return readProbeCacheEntry(dataDir, options) !== null;
}

export function writeProbeCache(dataDir, payload, { now = Date.now, backends } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('writeProbeCache requires a payload object');
  }
  const filePath = probeCachePath(dataDir);
  const cachedAt = resolveNow(now);
  const entry = {
    cachedAt,
    ...(backends && typeof backends === 'object' && !Array.isArray(backends) ? { backends } : {}),
    payload: structuredClone(payload)
  };
  atomicWriteJson(filePath, entry);
  return entry;
}

export function clearProbeCache(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return false;
  const filePath = probeCachePath(dataDir);
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}

export function createProbeCache(dataDir, { ttlMs = PROBE_CACHE_TTL_MS, now = Date.now } = {}) {
  return {
    filePath: probeCachePath(dataDir),
    read(options = {}) {
      return readProbeCache(dataDir, { ttlMs, now, ...options });
    },
    readEntry(options = {}) {
      return readProbeCacheEntry(dataDir, { ttlMs, now, ...options });
    },
    write(payload, options = {}) {
      return writeProbeCache(dataDir, payload, { now, ...options });
    },
    clear() {
      return clearProbeCache(dataDir);
    }
  };
}
