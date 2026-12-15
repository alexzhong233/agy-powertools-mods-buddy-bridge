/** @author zhongzhaorui */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, atomicWriteJson } from './atomic-fs.mjs';

export const PLUGIN_ID = 'agy-powertools-mods-buddy-bridge';

const DEFAULT_SOURCE = resolve(dirname(dirname(fileURLToPath(import.meta.url))));
const EXCLUDED_DIRS = new Set(['.git', 'dist', 'node_modules', 'tests']);
const NON_ASCII_RE = /[^\x00-\x7F]/;

function normalizeHome(home) {
  return resolve(typeof home === 'string' && home.trim() ? home.trim() : homedir());
}

function isWithin(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

// macOS exposes /var, /tmp and /etc as symlinks into /private. These OS-owned
// ancestor links must not block installing into a realpath-agnostic temp home,
// while any symlink at or below the user-controlled path still fails closed.
const SYSTEM_SYMLINK_ANCESTORS = new Set(['/var', '/tmp', '/etc']);

function isAllowedSystemSymlink(pathname) {
  if (!SYSTEM_SYMLINK_ANCESTORS.has(pathname)) return false;
  try {
    const real = realpathSync(pathname);
    return real === `/private${pathname}` || real.startsWith('/private/');
  } catch {
    return false;
  }
}

function assertNoSymlinkInChain(target, label) {
  let current = resolve(target);
  for (;;) {
    try {
      if (lstatSync(current).isSymbolicLink() && !isAllowedSystemSymlink(current)) {
        throw new Error(`${label} path must not be a symlink: ${current}`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function assertDirectory(target, label) {
  assertNoSymlinkInChain(target, label);
  let st;
  try {
    st = statSync(target);
  } catch {
    throw new Error(`${label} is not a directory: ${target}`);
  }
  if (!st.isDirectory()) throw new Error(`${label} is not a directory: ${target}`);
}

function readJsonObject(filePath) {
  const raw = String(readFileSync(filePath, 'utf8') || '');
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object at ${filePath}`);
  }
  return parsed;
}

function readPluginsMap(configFile) {
  if (!existsSync(configFile)) return {};
  const config = readJsonObject(configFile);
  if (config.plugins === undefined) return config;
  if (!config.plugins || typeof config.plugins !== 'object' || Array.isArray(config.plugins)) {
    throw new Error(`config.json "plugins" must be an object: ${configFile}`);
  }
  return config;
}

const IGNORABLE_RMDIR_CODES = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function pruneStaleEntries(targetDir, keptFiles, keptDirs) {
  function walk(dir, relPrefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to prune symlink: ${abs}`);
      }
      if (st.isDirectory()) {
        walk(abs, rel);
        if (!keptDirs.has(rel)) {
          try {
            rmdirSync(abs);
          } catch (err) {
            if (!IGNORABLE_RMDIR_CODES.has(err?.code)) throw err;
          }
        }
      } else if (!keptFiles.has(rel)) {
        rmSync(abs, { force: true });
      }
    }
  }
  walk(targetDir, '');
}

function copyRuntimeTree(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  let copiedFiles = 0;
  const keptFiles = new Set();
  const keptDirs = new Set();
  const stack = [{ src: sourceDir, dst: targetDir, relPrefix: '' }];
  while (stack.length > 0) {
    const { src, dst, relPrefix } = stack.pop();
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      const srcPath = join(src, entry.name);
      const dstPath = join(dst, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = lstatSync(srcPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to copy symlink: ${srcPath}`);
      }
      if (st.isDirectory()) {
        mkdirSync(dstPath, { recursive: true });
        keptDirs.add(rel);
        stack.push({ src: srcPath, dst: dstPath, relPrefix: rel });
      } else if (st.isFile()) {
        atomicWriteFile(dstPath, readFileSync(srcPath), { mode: st.mode & 0o777 });
        keptFiles.add(rel);
        copiedFiles += 1;
      }
    }
  }
  pruneStaleEntries(targetDir, keptFiles, keptDirs);
  return copiedFiles;
}

function resolveAgyNode({ home, platform, env }) {
  if (platform !== 'win32') return '';
  const fromEnv = typeof env?.APPDATA === 'string' && env.APPDATA.trim() ? env.APPDATA.trim() : '';
  const appData = fromEnv || join(home, 'AppData', 'Roaming');
  return join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
}

function inspectAgyNode(agyNode) {
  if (!agyNode) return { usable: false, reason: 'not-windows' };
  if (NON_ASCII_RE.test(agyNode)) return { usable: false, reason: 'non-ascii-path' };
  let st;
  try {
    st = lstatSync(agyNode);
  } catch (err) {
    return { usable: false, reason: err?.code || 'missing' };
  }
  if (st.isSymbolicLink()) return { usable: false, reason: 'symlink' };
  if (!st.isFile() || st.size <= 0) return { usable: false, reason: 'not-a-file' };
  let text;
  try {
    text = readFileSync(agyNode, 'utf8');
  } catch (err) {
    return { usable: false, reason: err?.code || 'unreadable' };
  }
  if (!/\S/.test(text)) return { usable: false, reason: 'empty' };
  if (!/node|%~dp0|call|@echo/i.test(text)) return { usable: false, reason: 'unrecognized-shim' };
  return { usable: true, reason: 'ok' };
}

function safeExecPath(execPath) {
  const value = typeof execPath === 'string' ? execPath.trim() : '';
  if (!value || NON_ASCII_RE.test(value)) return '';
  try {
    const st = lstatSync(value);
    if (st.isSymbolicLink() || !st.isFile()) return '';
  } catch {
    return '';
  }
  return value;
}

function patchSidecar(sidecarFile, { home, platform, env, execPath }) {
  if (platform !== 'win32') return { patched: false, reason: 'skip-non-windows', command: '' };
  const agyNode = resolveAgyNode({ home, platform, env });
  const status = inspectAgyNode(agyNode);
  const command = status.usable ? agyNode : safeExecPath(execPath);
  if (!command) return { patched: false, reason: status.reason, command: '' };
  const sidecar = readJsonObject(sidecarFile);
  if (sidecar.command === command) return { patched: false, reason: 'already-set', command };
  sidecar.command = command;
  atomicWriteJson(sidecarFile, sidecar);
  return { patched: true, reason: status.usable ? 'agy-node' : status.reason, command };
}

export function installationPaths(home = homedir()) {
  const homeDir = normalizeHome(home);
  const configDir = join(homeDir, '.gemini', 'config');
  const pluginsDir = join(configDir, 'plugins');
  const pluginDir = join(pluginsDir, PLUGIN_ID);
  return {
    home: homeDir,
    configDir,
    configFile: join(configDir, 'config.json'),
    pluginsDir,
    pluginDir,
    pluginDataDir: join(configDir, 'plugin_data', PLUGIN_ID),
    sidecarFile: join(pluginDir, 'sidecars', 'codebuddy', 'sidecar.json')
  };
}

export function installPlugin({
  source = DEFAULT_SOURCE,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  execPath = process.execPath
} = {}) {
  const homeDir = normalizeHome(home);
  const sourceDir = resolve(source);
  const paths = installationPaths(homeDir);

  assertDirectory(sourceDir, 'source');
  assertNoSymlinkInChain(homeDir, 'home');
  assertNoSymlinkInChain(paths.pluginDir, 'plugin target');
  if (isWithin(sourceDir, paths.pluginDir)) {
    throw new Error('The install directory must not be inside the source directory');
  }

  const config = readPluginsMap(paths.configFile);
  config.plugins = config.plugins || {};
  config.plugins[PLUGIN_ID] = { enabled: true };

  const copiedFiles = copyRuntimeTree(sourceDir, paths.pluginDir);
  const sidecar = patchSidecar(paths.sidecarFile, { home: homeDir, platform, env, execPath });
  atomicWriteJson(paths.configFile, config);

  return {
    ok: true,
    pluginId: PLUGIN_ID,
    home: homeDir,
    source: sourceDir,
    paths,
    copiedFiles,
    sidecar,
    configUpdated: true
  };
}

export function uninstallPlugin({
  home = homedir(),
  purgeData = false,
  platform = process.platform,
  env = process.env
} = {}) {
  const homeDir = normalizeHome(home);
  const paths = installationPaths(homeDir);

  assertNoSymlinkInChain(homeDir, 'home');
  assertNoSymlinkInChain(paths.pluginDir, 'plugin target');
  assertNoSymlinkInChain(paths.pluginDataDir, 'plugin data target');

  let configUpdated = false;
  if (existsSync(paths.configFile)) {
    const config = readPluginsMap(paths.configFile);
    if (config.plugins && Object.hasOwn(config.plugins, PLUGIN_ID)) {
      delete config.plugins[PLUGIN_ID];
      atomicWriteJson(paths.configFile, config);
      configUpdated = true;
    }
  }

  let removedPluginDir = false;
  let lockedRemnant = '';
  if (existsSync(paths.pluginDir)) {
    try {
      rmSync(paths.pluginDir, { recursive: true, force: true });
      removedPluginDir = true;
    } catch (err) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) throw err;
      lockedRemnant = paths.pluginDir;
    }
  }

  let purgedData = false;
  if (purgeData === true && existsSync(paths.pluginDataDir)) {
    try {
      rmSync(paths.pluginDataDir, { recursive: true, force: true });
      purgedData = true;
    } catch (err) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) throw err;
    }
  }

  return {
    ok: true,
    pluginId: PLUGIN_ID,
    home: homeDir,
    paths,
    removedPluginDir,
    configUpdated,
    purgedData,
    purgeDataRequested: purgeData === true,
    ...(lockedRemnant ? { lockedRemnant } : {})
  };
}
