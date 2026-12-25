import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createEventTranslator,
  formatProbeResult,
  handleAdapterRequest,
  readPluginSettings,
  runExecAction,
  runProbeAction
} from '../adapter.mjs';
import { createSettingsStore } from '../lib/settings.mjs';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(TESTS_DIR, '..');
const ADAPTER_PATH = resolve(PROJECT_ROOT, 'adapter.mjs');
const MANIFEST_PATH = resolve(PROJECT_ROOT, 'subagent-adapter.json');

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `ptmod-adapter-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeCaptureStream() {
  const lines = [];
  return {
    lines,
    write(chunk) {
      lines.push(String(chunk));
      return true;
    }
  };
}

function parseJsonLines(stream) {
  return stream.lines
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function disabledEnv(label = 'disabled') {
  const dir = makeTempDir(label);
  createSettingsStore(dir).set({ enabled: false });
  return { AGY_CODEBUDDY_DATA_DIR: dir };
}

// ---------------------------------------------------------------------------
// subagent-adapter.json
// ---------------------------------------------------------------------------

test('subagent-adapter.json declares protocol v1, node entry, and capabilities', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, 'buddy-bridge');
  assert.equal(manifest.displayName, 'Buddy Bridge');
  assert.equal(manifest.defaultModel, 'codebuddy/default');
  assert.equal(manifest.runtime, 'node');
  assert.equal(manifest.entry, 'adapter.mjs');
  assert.equal(existsSync(resolve(PROJECT_ROOT, manifest.entry)), true);

  const caps = manifest.capabilities;
  assert.equal(caps.streaming, true);
  assert.equal(caps.resume, true);
  assert.equal(caps.images, true);
  assert.equal(caps.steering, true);
  assert.equal(caps.quota, true);
  assert.deepEqual(caps.efforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(caps.permissions, ['read-only', 'workspace-write', 'workspace-exec', 'full-access']);
});

test('adapter exports the documented protocol functions', () => {
  const exports = {
    readPluginSettings,
    formatProbeResult,
    runProbeAction,
    runExecAction,
    handleAdapterRequest
  };
  for (const [name, fn] of Object.entries(exports)) {
    assert.equal(typeof fn, 'function', name);
  }
});

// ---------------------------------------------------------------------------
// formatProbeResult
// ---------------------------------------------------------------------------

test('formatProbeResult maps reasoning efforts, default effort, and context window', () => {
  const catalog = {
    available: true,
    version: '9.9.9',
    defaultModel: 'm-2',
    models: [
      {
        model: 'm-1',
        displayName: 'Model One',
        description: 'first model',
        contextWindow: 128000,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          'high',
          { reasoningEffort: 'low' },
          '  medium  '
        ]
      },
      {
        model: 'm-2',
        contextWindow: 200000,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }]
      },
      'm-3',
      { model: 'default', defaultReasoningEffort: 'xhigh' },
      { model: 'm-1', defaultReasoningEffort: 'max' }
    ]
  };

  const result = formatProbeResult(catalog, { enabled: true });
  assert.equal(result.available, true);
  assert.equal(result.version, '9.9.9');
  assert.equal(result.defaultModel, 'm-2');
  assert.equal(result.defaultEffort, 'medium');
  assert.equal(result.models.length, 3);

  assert.equal(result.models[0].model, 'm-1');
  assert.equal(result.models[0].displayName, 'Model One');
  assert.equal(result.models[0].description, 'first model');
  assert.equal(result.models[0].contextWindow, 128000);
  assert.deepEqual(result.models[0].supportedEfforts, ['low', 'high', 'medium']);
  assert.equal(result.models[0].defaultEffort, 'low');

  assert.equal(result.models[1].model, 'm-2');
  assert.equal(result.models[1].contextWindow, 200000);
  assert.deepEqual(result.models[1].supportedEfforts, ['medium']);
  assert.equal(result.models[1].defaultEffort, 'medium');

  assert.equal(result.models[2].model, 'm-3');
  assert.equal(result.models[2].displayName, 'm-3');
  assert.deepEqual(result.models[2].supportedEfforts, []);
  assert.equal(result.models[2].defaultEffort, '');
});

test('formatProbeResult falls back to catalog effort and first model', () => {
  const explicit = formatProbeResult({
    available: true,
    defaultModel: 'm-2',
    defaultEffort: 'high',
    models: [{ model: 'm-1' }, { model: 'm-2', defaultEffort: 'low' }]
  });
  assert.equal(explicit.defaultModel, 'm-2');
  assert.equal(explicit.defaultEffort, 'low');

  const first = formatProbeResult({ available: true, models: [{ model: 'm-a' }, { model: 'm-b' }] });
  assert.equal(first.defaultModel, 'm-a');
  assert.equal(first.defaultEffort, '');

  const catalogEffort = formatProbeResult({ available: true, defaultEffort: 'high', models: [{ model: 'm-1' }] });
  assert.equal(catalogEffort.defaultModel, 'm-1');
  assert.equal(catalogEffort.defaultEffort, 'high');
});

test('formatProbeResult drops context windows below the minimum', () => {
  const result = formatProbeResult({ available: true, models: [{ model: 'm', contextWindow: 512 }] });
  assert.equal('contextWindow' in result.models[0], false);
});

test('formatProbeResult returns available:false for unavailable or null catalogs', () => {
  const unavailable = { available: false, version: '', defaultModel: '', defaultEffort: '', models: [] };
  assert.deepEqual(formatProbeResult(null), unavailable);
  assert.deepEqual(formatProbeResult({ available: false, error: 'no cli' }), { ...unavailable, error: 'no cli' });
  const active = formatProbeResult({ available: true, defaultModel: 'm', models: [{ model: 'm' }] }, { enabled: false });
  assert.equal(active.available, true);
  assert.equal(active.defaultModel, 'm');
});

// ---------------------------------------------------------------------------
// readPluginSettings / runProbeAction
// ---------------------------------------------------------------------------

test('readPluginSettings reads the plugin store via env override and options form', () => {
  const dir = makeTempDir('read-settings');
  createSettingsStore(dir).set({ enabled: false, defaultModel: 'm-1' });

  const direct = readPluginSettings({ AGY_CODEBUDDY_DATA_DIR: dir });
  assert.equal(direct.enabled, false);
  assert.equal(direct.defaultModel, 'm-1');

  const options = readPluginSettings({ env: { AGY_CODEBUDDY_DATA_DIR: dir }, home: makeTempDir('unused-home') });
  assert.equal(options.enabled, false);
  assert.equal(options.defaultModel, 'm-1');

  const fresh = readPluginSettings({ AGY_CODEBUDDY_DATA_DIR: makeTempDir('fresh') });
  assert.equal(fresh.enabled, true);
});

test('runProbeAction returns available:false and writes one line when CLI is missing', async () => {
  const stdout = makeCaptureStream();
  const emptyDir = makeTempDir('probe-missing');
  const payload = await runProbeAction({ env: { PATH: emptyDir }, home: emptyDir, stdout });

  assert.equal(payload.available, false);
  assert.deepEqual(payload.models, []);
  assert.deepEqual(parseJsonLines(stdout), [payload]);
});

// ---------------------------------------------------------------------------
// handleAdapterRequest / runExecAction
// ---------------------------------------------------------------------------

test('handleAdapterRequest dispatches probe with a single protocol payload', async () => {
  const stdout = makeCaptureStream();
  const emptyDir = makeTempDir('handle-probe');
  const outcome = await handleAdapterRequest(
    { action: 'probe' },
    { env: { PATH: emptyDir }, home: emptyDir, stdout }
  );

  assert.equal(outcome.action, 'probe');
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.payload.available, false);
  assert.deepEqual(parseJsonLines(stdout), [outcome.payload]);
});

test('handleAdapterRequest rejects missing and blank prompts with prompt-required', async () => {
  const missingStdout = makeCaptureStream();
  const missing = await handleAdapterRequest(
    { action: 'run' },
    { env: {}, stdout: missingStdout, bindSignals: false }
  );
  assert.equal(missing.action, 'run');
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'prompt-required');
  const [missingEvent] = parseJsonLines(missingStdout);
  assert.equal(missingEvent.type, 'error');
  assert.equal(missingEvent.code, 'prompt-required');

  const blankStdout = makeCaptureStream();
  const blank = await handleAdapterRequest(
    { action: 'run', prompt: '   ' },
    { env: {}, stdout: blankStdout, bindSignals: false }
  );
  assert.equal(blank.exitCode, 1);
  assert.equal(parseJsonLines(blankStdout)[0].code, 'prompt-required');
});

test('handleAdapterRequest rejects unknown actions with invalid-action', async () => {
  const stdout = makeCaptureStream();
  const outcome = await handleAdapterRequest({ action: 'bogus' }, { stdout });

  assert.equal(outcome.action, 'bogus');
  assert.equal(outcome.exitCode, 1);
  const [event] = parseJsonLines(stdout);
  assert.equal(event.type, 'error');
  assert.equal(event.code, 'invalid-action');
  assert.match(event.message, /probe/);
  assert.match(event.message, /run/);
});

test('runExecAction ignores stale disabled setting and omits ephemeral session fields on failure', async () => {
  const stdout = makeCaptureStream();
  const emptyDir = makeTempDir('exec-missing-cli');
  const outcome = await runExecAction(
    { prompt: 'hello', ephemeral: true },
    { env: { ...disabledEnv('exec-disabled'), PATH: emptyDir }, home: emptyDir, stdout, bindSignals: false }
  );

  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'codebuddy-unavailable');
  const [event] = parseJsonLines(stdout);
  assert.equal(event.type, 'error');
  assert.equal(event.code, 'codebuddy-unavailable');
  assert.equal('sessionId' in event, false);
  assert.equal('resumeCommand' in event, false);
});

test('runExecAction honours an already-aborted signal before doing work', async () => {
  const stdout = makeCaptureStream();
  const controller = new AbortController();
  controller.abort(new Error('stopped'));

  const outcome = await runExecAction(
    { prompt: 'hello' },
    { env: {}, stdout, bindSignals: false, signal: controller.signal }
  );

  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.name, 'AbortError');
  const [event] = parseJsonLines(stdout);
  assert.equal(event.type, 'error');
  assert.equal(event.code, 'ABORT_ERR');
});

// ---------------------------------------------------------------------------
// stdio smoke tests (child process)
// ---------------------------------------------------------------------------

test('CLI smoke: run with an empty prompt emits one prompt-required JSON line', () => {
  const result = spawnSync(process.execPath, [ADAPTER_PATH, 'run'], {
    cwd: PROJECT_ROOT,
    input: `${JSON.stringify({ prompt: '   ' })}\n`,
    encoding: 'utf8',
    env: { ...process.env, AGY_CODEBUDDY_DATA_DIR: makeTempDir('cli-run') },
    timeout: 20000
  });

  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]);
  assert.equal(event.type, 'error');
  assert.equal(event.code, 'prompt-required');
});

test('CLI smoke: probe without CLI on PATH emits one available:false JSON line', () => {
  const emptyDir = makeTempDir('cli-probe-empty');
  const result = spawnSync(process.execPath, [ADAPTER_PATH, 'probe'], {
    cwd: PROJECT_ROOT,
    input: '',
    encoding: 'utf8',
    env: { AGY_CODEBUDDY_DATA_DIR: emptyDir, PATH: emptyDir, USERPROFILE: emptyDir, HOME: emptyDir },
    timeout: 20000
  });

  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  const payload = JSON.parse(lines[0]);
  assert.equal(payload.available, false);
  assert.equal(payload.version, '');
  assert.deepEqual(payload.models, []);
});

test('createEventTranslator reports single-turn context usage and early cached contextWindow', () => {
  const events = [];
  const translator = createEventTranslator({
    emit: ev => events.push(ev),
    ephemeral: false,
    resolveContextWindow: model => (model === 'deepseek-v4.1-flash' ? 1_000_000 : 0)
  });

  translator.onUpdate({
    sessionId: 'cb_sess_1',
    resolvedModel: 'deepseek-v4.1-flash',
    phase: 'thinking',
    steps: [],
    usage: { inputTokens: 4_340_524, outputTokens: 28_795, cachedInputTokens: 4_243_456, totalTokens: 4_369_319 },
    lastInputTokens: 166_418,
    lastCachedTokens: 166_144,
    contextWindow: null
  });

  const init = events.find(e => e.type === 'init');
  assert.equal(init.contextWindow, 1_000_000);
  assert.equal(init.sessionId, 'cb_sess_1');

  const usageEvent = events.find(e => e.type === 'usage');
  assert.equal(usageEvent.inputTokens, 166_418);
  assert.equal(usageEvent.cachedInputTokens, 166_144);
  assert.equal(usageEvent.outputTokens, 28_795);
  assert.equal(usageEvent.totalTokens, 195_213);
  assert.equal(usageEvent.contextWindow, 1_000_000);

  translator.done({
    sessionId: 'cb_sess_1',
    resolvedModel: 'deepseek-v4.1-flash',
    text: 'done',
    usage: { inputTokens: 4_340_524, outputTokens: 28_795, cachedInputTokens: 4_243_456, totalTokens: 4_369_319 },
    lastInputTokens: 166_418,
    lastCachedTokens: 166_144,
    contextWindow: 960_000
  });

  const doneEvent = events.find(e => e.type === 'done');
  assert.equal(doneEvent.contextWindow, 960_000);
  assert.equal(doneEvent.usage.inputTokens, 166_418);
  assert.equal(doneEvent.usage.totalTokens, 195_213);
});
