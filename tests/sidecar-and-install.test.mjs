import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { checkPluginUpdate, compareSemver, renderAuxPaneHtml, startSidecarWebUi } from '../lib/sidecar-ui.mjs';
import { PLUGIN_ID, installPlugin, installationPaths, uninstallPlugin } from '../lib/lifecycle.mjs';

const TEST_TOKEN = 'test-sidecar-token-123';
const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ptmod-sidecar-${label}-`));
  tempDirs.push(dir);
  return dir;
}

let server;
let baseUrl;
let captured;

before(async () => {
  const dir = makeTempDir('sidecar');
  const preloadPath = join(dir, 'preload.js');
  writeFileSync(preloadPath, '// mock preload\n');

  captured = { settingsUpdates: [], stops: [] };
  const service = {
    async getStatus() {
      return {
        enabled: true,
        settings: { enabled: true, permissionCeiling: 'read-only' },
        catalog: { models: [] },
        models: []
      };
    },
    async getCredits() {
      return { monthCredits: 5, remainingPercent: 95 };
    },
    async listSessions() {
      return [{ id: 'w1', status: 'running' }];
    },
    async getSession(id) {
      return { id, status: 'running' };
    },
    async getCatalog() {
      return { available: true, models: [] };
    },
    async clearFinished() {
      return 0;
    },
    async startWorker() {
      return { id: 'w2', status: 'running' };
    },
    async ask() {
      return { ok: true, text: 'answer' };
    },
    async stopWorker(id) {
      captured.stops.push(id);
      return { ok: true };
    },
    settings: {
      async update(body) {
        captured.settingsUpdates.push(body);
        return { ...body };
      }
    }
  };

  server = await startSidecarWebUi({
    port: 0,
    token: TEST_TOKEN,
    version: 'test-1.0',
    service,
    env: { AGY_SIDECAR_PRELOAD_JS: preloadPath, AGY_SIDECAR_LANGUAGE: 'en' },
    checkUpdate: async ({ currentVersion }) => ({
      ok: true,
      currentVersion,
      latestVersion: '0.3.0',
      hasUpdate: true,
      releaseUrl: 'https://github.com/alexzhong233/agy-powertools-mods-buddy-bridge/releases/tag/v0.3.0'
    })
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(done => server.close(done));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function request(pathname, { token, method = 'GET', body } = {}) {
  const headers = {};
  if (token) headers['x-sidecar-token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

// ---------------------------------------------------------------------------
// lib/sidecar-ui.mjs (live HTTP surface)
// ---------------------------------------------------------------------------

test('sidecar API fails closed with 401 for missing or wrong tokens', async () => {
  for (const pathname of ['/api/status', '/api/credits', '/api/sessions']) {
    const missing = await request(pathname);
    assert.equal(missing.status, 401, pathname);
    assert.deepEqual(await missing.json(), { error: 'Unauthorized' });

    const wrongHeader = await request(pathname, { token: `${TEST_TOKEN}-wrong` });
    assert.equal(wrongHeader.status, 401, pathname);

    const wrongQuery = await request(`${pathname}?token=wrong-token`);
    assert.equal(wrongQuery.status, 401, pathname);
  }

  const postWithoutToken = await request('/api/settings', { method: 'POST', body: { enabled: false } });
  assert.equal(postWithoutToken.status, 401);
});

test('sidecar API accepts x-sidecar-token and ?token= query tokens', async () => {
  const byHeader = await request('/api/status', { token: TEST_TOKEN });
  assert.equal(byHeader.status, 200);
  assert.equal((await byHeader.json()).enabled, true);

  const byQuery = await request(`/api/status?token=${encodeURIComponent(TEST_TOKEN)}`);
  assert.equal(byQuery.status, 200);
  assert.equal((await byQuery.json()).enabled, true);
  assert.equal(byQuery.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(byQuery.headers.get('x-content-type-options'), 'nosniff');
});

test('sidecar serves /preload.js and the root HTML without a token', async () => {
  const preload = await request('/preload.js');
  assert.equal(preload.status, 200);
  assert.match(preload.headers.get('content-type'), /javascript/);
  assert.equal(await preload.text(), '// mock preload\n');

  const root = await request('/?lang=en');
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type'), /text\/html/);
  assert.match(root.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await root.text();
  assert.match(html, /ptmod-codebuddy-root/);
  assert.match(html, /<script src="\/preload\.js"><\/script>/);
  assert.match(html, /data-language="en"/);
});

test('sidecar exposes status, credits, and sessions endpoints', async () => {
  const status = await request('/api/status', { token: TEST_TOKEN });
  assert.equal(status.status, 200);
  const statusBody = await status.json();
  assert.equal(statusBody.enabled, true);
  assert.deepEqual(statusBody.settings, { enabled: true, permissionCeiling: 'read-only' });

  const credits = await request('/api/credits', { token: TEST_TOKEN });
  assert.equal(credits.status, 200);
  assert.deepEqual(await credits.json(), { monthCredits: 5, remainingPercent: 95 });

  const sessions = await request('/api/sessions', { token: TEST_TOKEN });
  assert.equal(sessions.status, 200);
  assert.deepEqual(await sessions.json(), [{ id: 'w1', status: 'running' }]);
});

test('sidecar forwards POST settings and stop requests to the service', async () => {
  const settings = await request('/api/settings', {
    token: TEST_TOKEN,
    method: 'POST',
    body: { monthlyCredits: 50 }
  });
  assert.equal(settings.status, 200);
  assert.deepEqual(captured.settingsUpdates[0], { monthlyCredits: 50 });

  const stop = await request('/api/sessions/w1/stop', { token: TEST_TOKEN, method: 'POST' });
  assert.equal(stop.status, 200);
  assert.deepEqual(captured.stops, ['w1']);

  const wrongMethod = await request('/api/status', { token: TEST_TOKEN, method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');

  const notFound = await request('/api/does-not-exist', { token: TEST_TOKEN });
  assert.equal(notFound.status, 404);
});

// ---------------------------------------------------------------------------
// lib/sidecar-ui.mjs (static security + CSS-variable reuse)
// ---------------------------------------------------------------------------

test('sidecar source uses no raw-HTML or eval sinks and reuses host CSS variables', () => {
  const source = readFileSync(new URL('../lib/sidecar-ui.mjs', import.meta.url), 'utf8');
  for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'eval(']) {
    assert.equal(source.includes(forbidden), false, `Forbidden sink found: ${forbidden}`);
  }
  for (const cssVar of [
    'var(--background,',
    'var(--foreground,',
    'var(--card,',
    'var(--border,',
    'var(--primary,',
    'var(--muted-foreground,'
  ]) {
    assert.equal(source.includes(cssVar), true, `Expected host CSS variable reuse: ${cssVar}`);
  }

  const escaped = renderAuxPaneHtml({ version: '"><script>alert(1)</script>', language: 'en' });
  assert.equal(escaped.includes('"><script>'), false);
  assert.equal(escaped.includes('<script>alert(1)</script>'), false);
  assert.match(escaped, /&quot;&gt;&lt;script&gt;/);

  for (const removedId of [
    'ptmod-codebuddy-enabled',
    'ptmod-codebuddy-default-model',
    'ptmod-codebuddy-default-effort',
    'ptmod-codebuddy-permission'
  ]) {
    assert.equal(source.includes(removedId), false, `Duplicate setting ID should be removed: ${removedId}`);
  }
  assert.equal(source.includes('ptmod-codebuddy-check-updates'), true);
});

test('sidecar /api/update/check enforces auth and compares GitHub release versions safely', async () => {
  const unauth = await request('/api/update/check');
  assert.equal(unauth.status, 401);

  const wrongMethod = await request('/api/update/check', { token: TEST_TOKEN, method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');

  const okRes = await request('/api/update/check', { token: TEST_TOKEN });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.hasUpdate, true);
  assert.equal(okBody.latestVersion, '0.3.0');

  assert.equal(compareSemver('0.3.0', '0.2.0'), 1);
  assert.equal(compareSemver('v0.2.0', '0.2.0'), 0);
  assert.equal(compareSemver('0.1.9', '0.2.0'), -1);

  const upToDate = await checkPluginUpdate({
    currentVersion: '0.2.0',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v0.2.0',
        html_url: 'https://evil.example.com/phish',
        published_at: '2026-12-07T00:00:00Z'
      })
    })
  });
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.hasUpdate, false);
  assert.equal(upToDate.latestVersion, '0.2.0');
  assert.equal(upToDate.releaseUrl, 'https://github.com/alexzhong233/agy-powertools-mods-buddy-bridge/releases');

  const failed = await checkPluginUpdate({
    currentVersion: '0.2.0',
    fetchFn: async () => ({ ok: false, status: 403 })
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /403/);
});

// ---------------------------------------------------------------------------
// lib/lifecycle.mjs
// ---------------------------------------------------------------------------

function makeMockHome() {
  const home = makeTempDir('lifecycle-home');
  const configDir = join(home, '.gemini', 'config');
  const pluginsDir = join(configDir, 'plugins');
  const siblingDir = join(pluginsDir, 'agy-powertools');
  mkdirSync(siblingDir, { recursive: true });
  writeFileSync(join(siblingDir, 'sentinel.txt'), 'sibling must survive');

  const configFile = join(configDir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    plugins: {
      'agy-powertools': { enabled: true },
      'another-plugin': { enabled: false }
    }
  }, null, 2));

  return { home, configFile, siblingDir, siblingFile: join(siblingDir, 'sentinel.txt') };
}

function makeMockSource() {
  const source = makeTempDir('lifecycle-source');
  mkdirSync(join(source, 'lib'), { recursive: true });
  mkdirSync(join(source, 'sidecars', 'codebuddy'), { recursive: true });
  mkdirSync(join(source, 'tests'), { recursive: true });
  writeFileSync(join(source, 'lib', 'hello.mjs'), 'export const hello = 1;\n');
  writeFileSync(join(source, 'sidecars', 'codebuddy', 'sidecar.json'), '{"command":"old"}\n');
  writeFileSync(join(source, 'tests', 'ignored.mjs'), 'should not be copied\n');
  return source;
}

function readConfig(configFile) {
  return JSON.parse(readFileSync(configFile, 'utf8'));
}

test('installationPaths resolves purely from the supplied home', () => {
  const { home } = makeMockHome();
  const paths = installationPaths(home);
  assert.equal(paths.home, resolve(home));
  assert.equal(paths.pluginDir, join(resolve(home), '.gemini', 'config', 'plugins', PLUGIN_ID));
  assert.equal(paths.configFile, join(resolve(home), '.gemini', 'config', 'config.json'));
  assert.equal(paths.pluginDataDir, join(resolve(home), '.gemini', 'config', 'plugin_data', PLUGIN_ID));
});

test('installPlugin copies runtime files and preserves sibling plugin and config keys', () => {
  const mockHome = makeMockHome();
  const source = makeMockSource();
  const result = installPlugin({ source, home: mockHome.home, platform: 'linux', env: {} });

  assert.equal(result.ok, true);
  assert.equal(result.configUpdated, true);
  assert.ok(result.copiedFiles >= 2);
  assert.equal(existsSync(join(result.paths.pluginDir, 'lib', 'hello.mjs')), true);
  assert.equal(readFileSync(join(result.paths.pluginDir, 'lib', 'hello.mjs'), 'utf8'), 'export const hello = 1;\n');
  assert.equal(existsSync(join(result.paths.pluginDir, 'tests', 'ignored.mjs')), false);

  const config = readConfig(mockHome.configFile);
  assert.deepEqual(config.plugins[PLUGIN_ID], { enabled: true });
  assert.deepEqual(config.plugins['agy-powertools'], { enabled: true });
  assert.deepEqual(config.plugins['another-plugin'], { enabled: false });
  assert.equal(readFileSync(mockHome.siblingFile, 'utf8'), 'sibling must survive');
});

test('uninstallPlugin removes only this plugin and leaves sibling data untouched', () => {
  const mockHome = makeMockHome();
  const source = makeMockSource();
  installPlugin({ source, home: mockHome.home, platform: 'linux', env: {} });

  const pluginDataDir = installationPaths(mockHome.home).pluginDataDir;
  mkdirSync(join(pluginDataDir, 'settings'), { recursive: true });
  writeFileSync(join(pluginDataDir, 'settings', 'settings.json'), '{"monthlyCredits":10}');

  const result = uninstallPlugin({ home: mockHome.home, platform: 'linux', env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.removedPluginDir, true);
  assert.equal(result.configUpdated, true);
  assert.equal(result.purgedData, false);
  assert.equal(result.purgeDataRequested, false);
  assert.equal(existsSync(installationPaths(mockHome.home).pluginDir), false);
  assert.equal(existsSync(pluginDataDir), true);

  const config = readConfig(mockHome.configFile);
  assert.equal(Object.hasOwn(config.plugins, PLUGIN_ID), false);
  assert.deepEqual(config.plugins['agy-powertools'], { enabled: true });
  assert.equal(readFileSync(mockHome.siblingFile, 'utf8'), 'sibling must survive');
});

test('uninstallPlugin --purge-data removes plugin data only', () => {
  const mockHome = makeMockHome();
  const source = makeMockSource();
  installPlugin({ source, home: mockHome.home, platform: 'linux', env: {} });

  const pluginDataDir = installationPaths(mockHome.home).pluginDataDir;
  mkdirSync(pluginDataDir, { recursive: true });
  writeFileSync(join(pluginDataDir, 'settings.json'), '{"monthlyCredits":10}');

  const result = uninstallPlugin({ home: mockHome.home, purgeData: true, platform: 'linux', env: {} });
  assert.equal(result.purgedData, true);
  assert.equal(result.purgeDataRequested, true);
  assert.equal(existsSync(pluginDataDir), false);

  const config = readConfig(mockHome.configFile);
  assert.deepEqual(config.plugins['agy-powertools'], { enabled: true });
  assert.equal(Object.hasOwn(config.plugins, PLUGIN_ID), false);
  assert.equal(readFileSync(mockHome.siblingFile, 'utf8'), 'sibling must survive');
});

test('installPlugin refuses a target nested inside the source tree', () => {
  const source = makeMockSource();
  assert.throws(
    () => installPlugin({ source, home: source, platform: 'linux', env: {} }),
    /must not be inside the source directory/
  );
});

test('installPlugin syncs files in-place and prunes stale entries without deleting root', () => {
  const mockHome = makeMockHome();
  const source = makeMockSource();
  installPlugin({ source, home: mockHome.home, platform: 'linux', env: {} });

  const { pluginDir } = installationPaths(mockHome.home);
  const staleFile = join(pluginDir, 'old-obsolete.txt');
  const staleNested = join(pluginDir, 'stale-dir', 'old.txt');
  writeFileSync(staleFile, 'stale');
  mkdirSync(join(pluginDir, 'stale-dir'), { recursive: true });
  writeFileSync(staleNested, 'stale-nested');

  writeFileSync(join(source, 'adapter.mjs'), '// updated\n');
  writeFileSync(join(source, 'subagent-adapter.json'), '{"schemaVersion":1}\n');

  const second = installPlugin({ source, home: mockHome.home, platform: 'linux', env: {} });
  assert.equal(second.ok, true);
  assert.equal(existsSync(staleFile), false);
  assert.equal(existsSync(join(pluginDir, 'stale-dir')), false);
  assert.equal(existsSync(join(pluginDir, 'lib', 'hello.mjs')), true);
  assert.equal(readFileSync(join(pluginDir, 'adapter.mjs'), 'utf8'), '// updated\n');
  assert.equal(existsSync(join(pluginDir, 'subagent-adapter.json')), true);
});

test('sidecar manifest keeps its path but renames display name and view title to Buddy Bridge', () => {
  const sidecar = JSON.parse(readFileSync(new URL('../sidecars/codebuddy/sidecar.json', import.meta.url), 'utf8'));
  assert.equal(sidecar.display_name, 'Buddy Bridge');
  assert.match(sidecar.description, /CodeBuddy/);
  assert.match(sidecar.description, /OpenCode/);
  assert.equal(sidecar.ui_config.views[0].title, 'Buddy Bridge');
  assert.equal(sidecar.ui_config.views[0].path, '/');

  const html = renderAuxPaneHtml({ version: '0.2.3', language: 'zh-CN' });
  assert.match(html, /<title>Buddy Bridge<\/title>/);
  assert.equal(html.includes('opencodeReady'), true);
  assert.equal(html.includes('opencodeLabel'), true);
  assert.equal(html.includes('CodeBuddy 积分与额度'), true);
  assert.equal(html.includes('插件设置'), true);
  assert.equal(html.includes('managedInPowertools'), false);
});

test('installPlugin rejects a symlinked plugin target directory', () => {
  const mockHome = makeMockHome();
  const source = makeMockSource();
  const { pluginDir, pluginsDir } = installationPaths(mockHome.home);
  mkdirSync(pluginsDir, { recursive: true });
  const decoy = makeTempDir('lifecycle-decoy');
  symlinkSync(decoy, pluginDir, 'dir');
  assert.throws(
    () => installPlugin({ source, home: mockHome.home, platform: 'linux', env: {} }),
    /plugin target path must not be a symlink/
  );
});
