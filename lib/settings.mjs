/** @author zhongzhaorui */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

export const PLUGIN_ID = 'agy-powertools-mods-buddy-bridge';
export const LEGACY_PLUGIN_ID = 'agy-powertools-mods-codebuddy';

export const PERMISSIONS = Object.freeze([
  'read-only',
  'workspace-write',
  'workspace-exec',
  'full-access'
]);

export const LANGUAGES = Object.freeze(['zh-CN', 'en']);

const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const PERMISSION_SET = new Set(PERMISSIONS);
const LANGUAGE_SET = new Set(LANGUAGES);
const DEFAULT_PROXY_BYPASS = 'localhost,127.0.0.1,::1';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  defaultModel: 'default',
  defaultEffort: '',
  permissionCeiling: 'workspace-write',
  monthlyCredits: 0,
  resetDay: 1,
  language: 'zh-CN',
  proxyUrl: '',
  proxyBypass: DEFAULT_PROXY_BYPASS,
  pinTopBar: true,
  sidebarCacheTint: true
});

function envString(env, key) {
  const value = env && typeof env === 'object' ? env[key] : '';
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function clone(value) {
  return value && typeof value === 'object' ? structuredClone(value) : value;
}

function toTrimmedString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

/**
 * Resolve the plugin-owned data directory. Mirrors the host layout
 * <home>/.gemini/config/plugin_data/<plugin-id>; an explicit environment
 * override wins. Never hard-codes a user profile.
 */
export function resolveDataDir(env = process.env, home) {
  const direct = envString(env, 'AGY_BUDDY_BRIDGE_DATA_DIR')
    || envString(env, 'AGY_CODEBUDDY_DATA_DIR')
    || envString(env, 'CODEBUDDY_PLUGIN_DATA_DIR')
    || envString(env, 'AGY_DATA_DIR');
  if (direct) return resolve(direct);

  const pluginDir = envString(env, 'AGY_BUDDY_BRIDGE_PLUGIN_DATA_DIR')
    || envString(env, 'AGY_PLUGIN_DATA_DIR')
    || envString(env, 'AGY_CODEBUDDY_PLUGIN_DATA_DIR')
    || envString(env, 'ANTIGRAVITY_PLUGIN_DATA_DIR')
    || envString(env, 'AGY_PLUGIN_DATA');
  if (pluginDir) {
    const resolvedPluginDir = resolve(pluginDir);
    return basename(resolvedPluginDir) === PLUGIN_ID
      ? resolvedPluginDir
      : join(resolvedPluginDir, PLUGIN_ID);
  }

  const pluginRoot = envString(env, 'AGY_PLUGIN_DATA_ROOT')
    || envString(env, 'PLUGIN_DATA_DIR');
  if (pluginRoot) {
    const resolvedRoot = resolve(pluginRoot);
    return basename(resolvedRoot) === PLUGIN_ID
      ? resolvedRoot
      : join(resolvedRoot, PLUGIN_ID);
  }

  const appRoot = envString(env, 'AGY_APP_DATA_DIR')
    || envString(env, 'ANTIGRAVITY_HOME');
  if (appRoot) {
    return join(resolve(appRoot), 'config', 'plugin_data', PLUGIN_ID);
  }

  const baseHome = typeof home === 'string' && home.trim()
    ? resolve(home.trim())
    : (envString(env, 'HOME')
      || envString(env, 'USERPROFILE')
      || (envString(env, 'HOMEDRIVE') && envString(env, 'HOMEPATH')
        ? resolve(`${envString(env, 'HOMEDRIVE')}${envString(env, 'HOMEPATH')}`)
        : '')
      || homedir());

  return join(resolve(baseHome), '.gemini', 'config', 'plugin_data', PLUGIN_ID);
}

/** Coerce arbitrary persisted/user input into a valid, complete settings object. */
export function normalizeSettings(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const defaults = DEFAULT_SETTINGS;

  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled;

  let defaultModel = toTrimmedString(raw.defaultModel, defaults.defaultModel);
  if (!defaultModel || defaultModel.length > 200) defaultModel = defaults.defaultModel;

  const rawEffort = toTrimmedString(raw.defaultEffort, '');
  const defaultEffort = REASONING_EFFORTS.has(rawEffort) ? rawEffort : defaults.defaultEffort;

  const rawCeiling = toTrimmedString(raw.permissionCeiling, '');
  const permissionCeiling = PERMISSION_SET.has(rawCeiling) ? rawCeiling : defaults.permissionCeiling;

  let monthlyCredits = Number(raw.monthlyCredits);
  if (!Number.isFinite(monthlyCredits) || monthlyCredits < 0) monthlyCredits = defaults.monthlyCredits;
  else monthlyCredits = Math.round(monthlyCredits * 100) / 100;

  let resetDay = Number(raw.resetDay);
  if (!Number.isFinite(resetDay)) resetDay = defaults.resetDay;
  resetDay = Math.min(31, Math.max(1, Math.round(resetDay)));

  const rawLanguage = toTrimmedString(raw.language, '');
  const language = LANGUAGE_SET.has(rawLanguage) ? rawLanguage : defaults.language;

  const proxyUrl = toTrimmedString(raw.proxyUrl, defaults.proxyUrl);

  const rawBypass = toTrimmedString(raw.proxyBypass, '');
  const proxyBypass = rawBypass || defaults.proxyBypass;
  const pinTopBar = typeof raw.pinTopBar === 'boolean' ? raw.pinTopBar : defaults.pinTopBar;
  const sidebarCacheTint = typeof raw.sidebarCacheTint === 'boolean' ? raw.sidebarCacheTint : defaults.sidebarCacheTint;

  return {
    enabled,
    defaultModel,
    defaultEffort,
    permissionCeiling,
    monthlyCredits,
    resetDay,
    language,
    proxyUrl,
    proxyBypass,
    pinTopBar,
    sidebarCacheTint
  };
}

/**
 * Create a small synchronous settings store backed by <dataDir>/settings.json.
 * Reads are cached; writes are atomic and notify subscribers.
 */
export function createSettingsStore(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('createSettingsStore requires a dataDir string');
  }

  const dir = resolve(dataDir.trim());
  const filePath = join(dir, 'settings.json');
  const listeners = new Set();
  let current = load();

  function readLegacySettings() {
    if (basename(dir) !== PLUGIN_ID) return null;
    const legacyFile = join(dirname(dir), LEGACY_PLUGIN_ID, 'settings.json');
    if (!existsSync(legacyFile)) return null;
    const raw = readFileSync(legacyFile, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  }

  function load() {
    try {
      if (!existsSync(filePath)) {
        const legacy = readLegacySettings();
        if (legacy) {
          const migrated = normalizeSettings(legacy);
          atomicWriteJson(filePath, migrated);
          return migrated;
        }
        return normalizeSettings(DEFAULT_SETTINGS);
      }
      const raw = readFileSync(filePath, 'utf8');
      if (!raw.trim()) return normalizeSettings(DEFAULT_SETTINGS);
      return normalizeSettings(JSON.parse(raw));
    } catch {
      return normalizeSettings(DEFAULT_SETTINGS);
    }
  }

  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener(get());
      } catch {
        // A subscriber must never break persistence for other callers.
      }
    }
  }

  function get() {
    return clone(current);
  }

  function set(next) {
    if (next === undefined) return get();
    current = normalizeSettings(next);
    atomicWriteJson(filePath, current);
    emit();
    return get();
  }

  function save(next) {
    if (next === undefined) {
      atomicWriteJson(filePath, current);
      return get();
    }
    return set(next);
  }

  function update(patch) {
    if (patch == null) return get();
    if (typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('settings update requires an object');
    }
    return set({ ...current, ...patch });
  }

  function reset() {
    return set(DEFAULT_SETTINGS);
  }

  function reload() {
    current = load();
    return get();
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('settings subscriber must be a function');
    }
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    dataDir: dir,
    dir,
    filePath,
    path: filePath,
    get,
    read: get,
    set,
    save,
    write: save,
    update,
    patch: update,
    reset,
    reload,
    load: reload,
    subscribe,
    onChange: subscribe,
    getSettings: get,
    get settings() {
      return get();
    }
  };
}
