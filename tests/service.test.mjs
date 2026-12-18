import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  DEFAULT_SETTINGS,
  PLUGIN_ID,
  createSettingsStore,
  normalizeSettings,
  resolveDataDir
} from '../lib/settings.mjs';
import { createSessionStore, isValidSessionId } from '../lib/session-store.mjs';
import { createCodebuddyService } from '../lib/codebuddy-service.mjs';

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `ptmod-service-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(fn, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await new Promise(done => setTimeout(done, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// lib/settings.mjs
// ---------------------------------------------------------------------------

test('resolveDataDir honours overrides and never hard-codes a personal home', () => {
  const home = makeTempDir('home');

  const direct = makeTempDir('direct');
  assert.equal(resolveDataDir({ AGY_CODEBUDDY_DATA_DIR: direct }, home), resolve(direct));
  assert.equal(resolveDataDir({ AGY_PLUGIN_DATA_DIR: direct }, home), join(resolve(direct), PLUGIN_ID));

  const pluginDir = makeTempDir('plugin-dir');
  assert.equal(
    resolveDataDir({ AGY_PLUGIN_DATA_DIR: pluginDir }, home),
    join(resolve(pluginDir), PLUGIN_ID)
  );

  const named = join(makeTempDir('named'), PLUGIN_ID);
  mkdirSync(named, { recursive: true });
  assert.equal(resolveDataDir({ AGY_PLUGIN_DATA_DIR: named }, home), resolve(named));

  const root = makeTempDir('root');
  assert.equal(
    resolveDataDir({ AGY_PLUGIN_DATA_ROOT: root }, home),
    join(resolve(root), PLUGIN_ID)
  );

  const appRoot = makeTempDir('app-root');
  assert.equal(
    resolveDataDir({ AGY_APP_DATA_DIR: appRoot }, home),
    join(resolve(appRoot), 'config', 'plugin_data', PLUGIN_ID)
  );

  const fallback = resolveDataDir({}, home);
  assert.equal(fallback, join(resolve(home), '.gemini', 'config', 'plugin_data', PLUGIN_ID));
  assert.equal(fallback.startsWith(resolve(home)), true);
});

test('normalizeSettings applies defaults, clamps numbers, and rejects invalid enums', () => {
  assert.deepEqual(normalizeSettings({}), normalizeSettings(DEFAULT_SETTINGS));
  assert.deepEqual(normalizeSettings(null), normalizeSettings(DEFAULT_SETTINGS));
  assert.deepEqual(normalizeSettings([]), normalizeSettings(DEFAULT_SETTINGS));

  const normalized = normalizeSettings({
    enabled: 'yes',
    defaultModel: '   ',
    defaultEffort: 'bogus',
    permissionCeiling: 'bogus',
    monthlyCredits: -5,
    resetDay: 99,
    language: 'fr',
    proxyUrl: '',
    proxyBypass: '   '
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.defaultModel, 'default');
  assert.equal(normalized.defaultEffort, '');
  assert.equal(normalized.permissionCeiling, 'workspace-write');
  assert.equal(normalized.monthlyCredits, 0);
  assert.equal(normalized.resetDay, 31);
  assert.equal(normalized.language, 'zh-CN');
  assert.equal(normalized.proxyUrl, '');
  assert.equal(normalized.proxyBypass, 'localhost,127.0.0.1,::1');

  const clamped = normalizeSettings({
    enabled: false,
    defaultModel: 'x'.repeat(201),
    defaultEffort: 'high',
    permissionCeiling: 'full-access',
    monthlyCredits: 12.345,
    resetDay: 0,
    language: 'en',
    proxyBypass: 'example.test'
  });
  assert.equal(clamped.enabled, false);
  assert.equal(clamped.defaultModel, 'default');
  assert.equal(clamped.defaultEffort, 'high');
  assert.equal(clamped.permissionCeiling, 'full-access');
  assert.equal(clamped.monthlyCredits, 12.35);
  assert.equal(clamped.resetDay, 1);
  assert.equal(clamped.language, 'en');
  assert.equal(clamped.proxyBypass, 'example.test');
});

test('createSettingsStore persists atomically and notifies subscribers', () => {
  const dir = makeTempDir('settings-store');
  const store = createSettingsStore(dir);
  assert.equal(store.filePath, join(resolve(dir), 'settings.json'));
  assert.deepEqual(store.get(), normalizeSettings(DEFAULT_SETTINGS));

  const seen = [];
  const unsubscribe = store.subscribe(value => seen.push(value));
  store.set({ enabled: false, monthlyCredits: 12.345, resetDay: 99, permissionCeiling: 'full-access' });

  const saved = JSON.parse(readFileSync(store.filePath, 'utf8'));
  assert.equal(saved.enabled, false);
  assert.equal(saved.monthlyCredits, 12.35);
  assert.equal(saved.resetDay, 31);
  assert.equal(saved.permissionCeiling, 'full-access');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].enabled, false);

  store.update({ language: 'en' });
  assert.equal(store.get().language, 'en');
  assert.equal(seen.length, 2);

  unsubscribe();
  store.update({ language: 'zh-CN' });
  assert.equal(seen.length, 2);

  store.save();
  store.reset();
  assert.deepEqual(store.get(), normalizeSettings(DEFAULT_SETTINGS));

  const reopened = createSettingsStore(dir);
  assert.deepEqual(reopened.get(), store.get());
  assert.equal(readdirSync(dir).some(name => name.endsWith('.tmp')), false);
});

// ---------------------------------------------------------------------------
// lib/session-store.mjs
// ---------------------------------------------------------------------------

test('session store CRUD, clones, and ephemeral zero-body storage', () => {
  const dir = makeTempDir('sessions');
  const store = createSessionStore(dir);
  assert.equal(store.sessionsDir, join(resolve(dir), 'sessions'));

  const id = store.allocateId();
  assert.equal(isValidSessionId(id), true);
  assert.equal(store.allocateId() === id, false);

  store.saveSession({ id, status: 'completed', prompt: 'secret', text: 'answer', steps: [{ index: 1 }] });
  const first = store.getSession(id);
  assert.equal(first.text, 'answer');
  first.text = 'mutated';
  assert.equal(store.getSession(id).text, 'answer');

  store.saveSession({
    id: 'eph1',
    status: 'completed',
    ephemeral: true,
    prompt: 'secret prompt',
    text: 'secret answer',
    steps: [{ index: 1 }]
  });
  const raw = JSON.parse(readFileSync(join(store.sessionsDir, 'eph1.json'), 'utf8'));
  assert.equal('prompt' in raw, false);
  assert.equal('text' in raw, false);
  assert.equal('steps' in raw, false);
  assert.equal(store.getSession('eph1').ephemeral, true);

  assert.equal(store.deleteSession(id), true);
  assert.equal(store.getSession(id), null);
  assert.equal(store.deleteSession('does-not-exist'), false);
});

test('session store reconciles dead PIDs to interrupted', () => {
  const store = createSessionStore(makeTempDir('dead-pid'));
  store.saveSession({ id: 'dead1', status: 'running', pid: 2147483647, prompt: 'x' });

  const reconciled = store.getSession('dead1');
  assert.equal(reconciled.status, 'interrupted');
  assert.equal(reconciled.interruptedAt !== undefined, true);
  assert.match(reconciled.error, /no longer running/);

  const persisted = JSON.parse(readFileSync(join(store.sessionsDir, 'dead1.json'), 'utf8'));
  assert.equal(persisted.status, 'interrupted');

  assert.equal(store.isProcessAlive(process.pid), true);
  assert.equal(store.isProcessAlive(0), true);
  assert.equal(store.isProcessAlive(2147483647), false);
});

test('session store cancel markers, sorting, filtering, and clearFinished', () => {
  const store = createSessionStore(makeTempDir('lists'));
  store.saveSession({ id: 'a1', status: 'completed', conversationId: 'c1', updatedAt: 1000 });
  store.saveSession({ id: 'b1', status: 'completed', conversationId: 'c2', updatedAt: 2000 });
  store.saveSession({ id: 'c1', status: 'running', conversationId: 'c1', updatedAt: 3000, pid: process.pid });

  assert.deepEqual(store.listSessions().map(session => session.id), ['c1', 'b1', 'a1']);
  assert.deepEqual(store.listSessions({ conversationId: 'c1' }).map(session => session.id), ['c1', 'a1']);
  assert.deepEqual(store.listSessions({ limit: 1 }).map(session => session.id), ['c1']);

  assert.equal(store.requestCancel('a1'), true);
  assert.equal(store.isCancelRequested('a1'), true);
  assert.equal(store.clearCancel('a1'), true);
  assert.equal(store.isCancelRequested('a1'), false);
  assert.equal(store.requestCancel('bad id!'), false);

  store.requestCancel('b1');
  store.requestCancel('a1');
  assert.equal(store.clearFinished(), 2);
  assert.equal(store.getSession('a1'), null);
  assert.equal(store.getSession('b1'), null);
  assert.equal(store.isCancelRequested('a1'), false);
  assert.equal(store.isCancelRequested('b1'), false);
  assert.equal(store.getSession('c1').status, 'running');
});

// ---------------------------------------------------------------------------
// lib/codebuddy-service.mjs
// ---------------------------------------------------------------------------

function makeService() {
  const state = { quotaUsed: 0 };
  const calls = [];
  const binPath = join(makeTempDir('bin'), 'codebuddy');
  const bridge = {
    detectCodebuddyBinary: async () => ({ available: true, path: binPath, fromPath: false, version: '9.9.9' }),
    listCodebuddyModels: async () => ({
      available: true,
      path: binPath,
      version: '9.9.9',
      models: [{ model: 'm1', displayName: 'Model 1' }],
      defaultModel: 'm1',
      defaultEffort: 'medium'
    }),
    runCodebuddyExec: async options => {
      calls.push(options);
      const sessionId = options.sessionId || 'sess_parent123';
      return {
        ok: true,
        text: 'answer',
        steps: [],
        codebuddySessionId: sessionId,
        resumeCommand: `codebuddy --resume ${sessionId}`,
        resolvedModel: 'm1',
        durationMs: 5
      };
    },
    createCodebuddyQuotaReader: () => async () => ({
      monthCredits: state.quotaUsed,
      todayCredits: 1,
      cycleStartAt: 1000,
      resetsAt: 2000
    })
  };
  const service = createCodebuddyService({
    dataDir: makeTempDir('service-data'),
    home: makeTempDir('service-home'),
    env: {},
    version: 'test-1.0',
    bridge
  });
  return { service, state, calls };
}

test('service enforces enabled flag and permission ceiling', async () => {
  const { service } = makeService();

  service.settings.set({ enabled: false });
  await assert.rejects(
    () => service.ask({ prompt: 'hello' }),
    error => {
      assert.equal(error.code, 'plugin-disabled');
      assert.equal(error.statusCode, 403);
      return true;
    }
  );

  service.settings.set({ enabled: true, permissionCeiling: 'read-only' });
  await assert.rejects(
    () => service.ask({ prompt: 'hello', permission: 'workspace-write' }),
    error => {
      assert.equal(error.code, 'permission-ceiling-exceeded');
      assert.equal(error.ceiling, 'read-only');
      return true;
    }
  );

  await assert.rejects(
    () => service.ask({ prompt: 'hello', permission: 'bogus' }),
    error => error.code === 'invalid-permission'
  );

  await assert.rejects(
    () => service.ask({ prompt: '   ' }),
    error => error.code === 'prompt-required'
  );
});

test('service ask returns a completed payload from the injected bridge', async () => {
  const { service, calls } = makeService();
  const answer = await service.ask({ prompt: 'hello', permission: 'read-only', conversationId: 'conv-1' });

  assert.equal(answer.ok, true);
  assert.equal(answer.status, 'completed');
  assert.equal(answer.text, 'answer');
  assert.equal(answer.codebuddySessionId, 'sess_parent123');
  assert.equal(answer.resumeCommand, 'codebuddy --resume sess_parent123');
  assert.equal(answer.model, 'm1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, 'hello');
  assert.equal(calls[0].permission, 'read-only');
  assert.equal(calls[0].sessionId, '');

  const saved = service.sessions.getSession(answer.sessionId);
  assert.equal(saved.conversationId, 'conv-1');
  assert.equal(saved.status, 'completed');
  assert.equal(service.getStatus !== undefined, true);
});

test('service workers inherit codebuddySessionId on follow-up runs', async () => {
  const { service, calls } = makeService();

  const first = await service.startWorker({ prompt: 'first', conversationId: 'conv-1' });
  const firstDone = await waitFor(() => {
    const session = service.sessions.getSession(first.id);
    return session && session.status !== 'running' ? session : null;
  });
  assert.equal(firstDone.codebuddySessionId, 'sess_parent123');

  const second = await service.startWorker({ prompt: 'follow-up', sessionId: first.id });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].sessionId, 'sess_parent123');
  assert.equal(calls[1].prompt, 'follow-up');

  const secondSaved = service.sessions.getSession(second.id);
  assert.equal(secondSaved.resumeOf, first.id);
  assert.equal(secondSaved.conversationId, 'conv-1');
  assert.equal(secondSaved.codebuddySessionId, 'sess_parent123');
});

test('service computes credits remainingPercent from the injected quota reader', async () => {
  const { service, state } = makeService();
  service.settings.set({ monthlyCredits: 100 });

  state.quotaUsed = 25;
  let credits = await service.getCredits();
  assert.equal(credits.monthlyCredits, 100);
  assert.equal(credits.monthCredits, 25);
  assert.equal(credits.remainingCredits, 75);
  assert.equal(credits.remainingPercent, 75);

  state.quotaUsed = 33.333;
  credits = await service.getCredits();
  assert.equal(credits.remainingCredits, 66.67);
  assert.equal(credits.remainingPercent, 66.7);

  state.quotaUsed = 250;
  credits = await service.getCredits();
  assert.equal(credits.remainingCredits, 0);
  assert.equal(credits.remainingPercent, 0);

  service.settings.set({ monthlyCredits: 0 });
  credits = await service.getCredits();
  assert.equal(credits.remainingPercent, 0);

  const status = await service.getStatus();
  assert.equal(status.version, 'test-1.0');
  assert.deepEqual(status.settings, service.settings.get());
});

test('service close rejects subsequent launches', async () => {
  const { service } = makeService();
  assert.equal(service.close(), true);
  assert.equal(service.closed, true);
  await assert.rejects(() => service.ask({ prompt: 'hello' }), error => error.code === 'service-closed');
});


test('resolveDataDir defaults to the renamed plugin data dir and migrates legacy settings', () => {
  assert.equal(PLUGIN_ID, 'agy-powertools-mods-buddy-bridge');
  const home = makeTempDir('migration-home');
  const dataDir = resolveDataDir({}, home);
  assert.equal(dataDir, join(resolve(home), '.gemini', 'config', 'plugin_data', 'agy-powertools-mods-buddy-bridge'));

  const legacyDir = join(resolve(home), '.gemini', 'config', 'plugin_data', 'agy-powertools-mods-codebuddy');
  mkdirSync(legacyDir, { recursive: true });
  const legacyFile = join(legacyDir, 'settings.json');
  writeFileSync(legacyFile, JSON.stringify({ monthlyCredits: 360, resetDay: 15, enabled: false, permissionCeiling: 'full-access' }));

  const store = createSettingsStore(dataDir);
  assert.equal(store.get().monthlyCredits, 360);
  assert.equal(store.get().resetDay, 15);
  assert.equal(store.get().enabled, false);
  assert.equal(store.get().permissionCeiling, 'full-access');

  const migratedFile = join(dataDir, 'settings.json');
  assert.equal(readFileSync(migratedFile, 'utf8').includes('360'), true);
  const persisted = JSON.parse(readFileSync(migratedFile, 'utf8'));
  assert.equal(persisted.monthlyCredits, 360);
  assert.equal(persisted.resetDay, 15);

  // Existing new settings always win over legacy data.
  writeFileSync(migratedFile, JSON.stringify({ monthlyCredits: 999, resetDay: 2 }));
  assert.equal(createSettingsStore(dataDir).get().monthlyCredits, 999);
  assert.equal(JSON.parse(readFileSync(legacyFile, 'utf8')).monthlyCredits, 360);
});

test('service getStatus and refreshCatalog expose cached and forced OpenCode status', async () => {
  const dataDir = makeTempDir('service-opencode');
  let opencodeCalls = 0;
  let codebuddyCalls = 0;
  const service = createCodebuddyService({
    dataDir,
    home: dataDir,
    version: '0.2.3',
    bridge: {
      async detectCodebuddyBinary() {
        return { available: true, path: '/usr/bin/codebuddy', version: '2.191.3' };
      },
      async listCodebuddyModels() {
        codebuddyCalls += 1;
        return { available: true, path: '/usr/bin/codebuddy', version: '2.191.3', source: 'cli-help', models: ['step-5'] };
      }
    },
    opencodeBridge: {
      async listOpencodeModels({ force } = {}) {
        opencodeCalls += 1;
        return {
          available: true,
          path: '/Users/test/.opencode/bin/opencode',
          version: force ? '2.5.2' : '2.5.1',
          source: 'opencode-cli',
          defaultModel: 'opencode/default',
          models: [{ model: 'opencode/default', displayName: 'OpenCode (default)' }, { model: 'opencode/hy4-flash-free', displayName: 'hy4-flash-free' }]
        };
      }
    }
  });

  const first = await service.getStatus();
  assert.equal(first.opencode.available, true);
  assert.equal(first.opencode.version, '2.5.1');
  assert.equal(first.opencode.models.length, 2);
  assert.equal(opencodeCalls, 1);

  // Second getStatus uses the 60s OpenCode TTL cache.
  const second = await service.getStatus();
  assert.equal(second.opencode.version, '2.5.1');
  assert.equal(opencodeCalls, 1);

  const refreshed = await service.refreshCatalog();
  assert.equal(opencodeCalls, 2);
  assert.equal(codebuddyCalls, 3);
  assert.equal(refreshed.opencode.version, '2.5.2');
});
