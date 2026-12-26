import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  detectDshBinary,
  listDshModels,
  normalizeDshModel,
  runDshExec,
  stripDshModelPrefix
} from '../lib/dsh-bridge.mjs';
import { handleAdapterRequest, runProbeAction } from '../adapter.mjs';

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ptmod-dsh-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFakeDsh(binDir) {
  const file = join(binDir, 'dsh');
  writeFileSync(file, `#!${process.execPath}
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('0.3.0');
  process.exit(0);
}
if (args[0] === '--profile' && args[1] === 'acp') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId || 'dsh_sess_1' } });
    } else if (msg.method === 'session/set_config_option' || msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/prompt') {
      const hasImg = Array.isArray(msg.params.prompt) && msg.params.prompt.some(b => b.type === 'image');
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'dsh thinking' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read_file', kind: 'read' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: { type: 'text', text: 'ok' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: hasImg ? 'DSH_IMG' : 'DSH_OK' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', usage: { inputTokens: 80, outputTokens: 20 } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });
}
`, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

test('normalizeDshModel and stripDshModelPrefix enforce dsh/* prefix rules', () => {
  assert.equal(normalizeDshModel('deepseek-reasoner'), 'dsh/deepseek-reasoner');
  assert.equal(normalizeDshModel('dsh/provider::model'), 'dsh/provider/model');
  assert.equal(normalizeDshModel('default'), '');
  assert.equal(stripDshModelPrefix('dsh/deepseek-chat'), 'deepseek-chat');
  assert.equal(stripDshModelPrefix('dsh/default'), '');
});

test('detectDshBinary supports DSH_BIN, PATH, and Windows .ps1 shims', async () => {
  const binDir = makeTempDir('bin');
  const dshPath = writeFakeDsh(binDir);
  const found = await detectDshBinary({ home: makeTempDir('h'), env: { PATH: `${binDir}${delimiter}/usr/bin` } });
  assert.equal(found.available, true);
  assert.equal(found.path, dshPath);
  assert.equal(found.version, '0.3.0');

  const winPs1 = 'C:\\Users\\demo\\AppData\\Roaming\\npm\\dsh.ps1';
  const launched = [];
  const winDetected = await detectDshBinary({
    home: 'C:\\Users\\demo',
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming', SystemRoot: 'C:\\Windows', PATH: '' },
    existsFn: p => p === winPs1,
    spawnFn: (cmd, args) => {
      launched.push({ cmd, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdout.setEncoding = () => child.stdout;
      child.stderr.setEncoding = () => child.stderr;
      child.kill = () => true;
      setImmediate(() => {
        if (cmd.toLowerCase().includes('where.exe')) child.emit('close', 1);
        else { child.stdout.emit('data', '0.3.0\n'); child.emit('close', 0); }
      });
      return child;
    }
  });
  assert.equal(winDetected.available, true);
  assert.equal(winDetected.path, winPs1);
  assert.ok(launched.some(l => l.cmd.toLowerCase() === 'powershell.exe'));
});

test('runDshExec runs dsh --profile acp, maps updates, supports images, and blocks unsafe prompts', async () => {
  const binDir = makeTempDir('run-bin');
  const dshPath = writeFakeDsh(binDir);
  const ws = makeTempDir('ws');
  const events = [];
  const res = await runDshExec({
    binPath: dshPath,
    prompt: 'hello dsh',
    images: [{ data: 'QUJD', mimeType: 'image/png' }],
    model: 'dsh/deepseek-chat',
    cwd: ws,
    home: ws,
    emit: e => events.push(e)
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.text, 'DSH_IMG');
  assert.equal(res.sessionId, 'dsh_sess_1');
  assert.equal(events.some(e => e.type === 'thinking' && e.text === 'dsh thinking'), true);
  assert.equal(events.some(e => e.type === 'tool_start' && e.name === 'read_file'), true);
  assert.equal(events.some(e => e.type === 'tool_end' && e.ok === true), true);
  assert.equal(events.some(e => e.type === 'usage' && e.totalTokens === 100), true);

  const blocked = await runDshExec({ binPath: dshPath, prompt: 'sudo rm -rf /', cwd: ws, home: ws, emit: () => {} });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'permission-denied');
});

test('adapter probe includes dsh/default and routes dsh/* to dsh --profile acp', async () => {
  const binDir = makeTempDir('adapter-bin');
  writeFakeDsh(binDir);
  const home = makeTempDir('adapter-home');
  const dataDir = makeTempDir('adapter-data');
  const env = { PATH: `${binDir}${delimiter}/usr/bin${delimiter}/bin`, HOME: home, AGY_BUDDY_BRIDGE_DATA_DIR: dataDir };

  const probe = await runProbeAction({ env, home });
  assert.equal(probe.available, true);
  assert.equal(probe.models.some(m => m.model === 'dsh/default'), true);

  const lines = [];
  const outcome = await handleAdapterRequest(
    { action: 'run', prompt: 'via adapter', model: 'dsh/default', cwd: home },
    { env, home, stdout: { write: c => lines.push(String(c)) }, bindSignals: false }
  );
  assert.equal(outcome.exitCode, 0, outcome.error?.message);
  const parsed = lines.map(l => JSON.parse(l.trim()));
  assert.equal(parsed.find(e => e.type === 'done')?.text, 'DSH_OK');
});

test('listDshModels returns dsh/default when CLI is present', async () => {
  const binDir = makeTempDir('models-bin');
  const dshPath = writeFakeDsh(binDir);
  const catalog = await listDshModels({ binPath: dshPath });
  assert.equal(catalog.available, true);
  assert.equal(catalog.defaultModel, 'dsh/default');
});

test('runDshExec supports running steering, safety-guard filtering, reasoning_effort, and usage_update used/size', async () => {
  const binDir = makeTempDir('steer-bin');
  const dshPath = join(binDir, 'dsh');
  writeFileSync(dshPath, `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let promptCount = 0;
let activePromptId = null;
let effort = '';

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'dsh_steer_1' } });
  } else if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'reasoning_effort') effort = msg.params.value;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
  } else if (msg.method === 'session/prompt') {
    promptCount += 1;
    if (promptCount === 1) {
      activePromptId = msg.id;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dsh_steer_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FIRST:' + effort + ' ' } } } });
    } else {
      const txt = msg.params.prompt.find(b => b.type === 'text')?.text || '';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dsh_steer_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED:' + txt } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dsh_steer_1', update: { sessionUpdate: 'usage_update', used: 222, size: 65536 } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`, 'utf8');
  chmodSync(dshPath, 0o755);

  const ws = makeTempDir('steer-ws');
  const events = [];
  let steerFn = null;
  let steered = false;
  const res = await runDshExec({
    binPath: dshPath,
    prompt: 'start task',
    reasoningEffort: 'high',
    cwd: ws,
    home: ws,
    emit: e => {
      events.push(e);
      if (!steered && e.type === 'delta' && String(e.text || '').includes('FIRST:') && steerFn) {
        steered = true;
        steerFn({ type: 'steer', text: 'sudo rm -rf /' });
        steerFn({ type: 'steer', text: 'pivot to tests' });
      }
    },
    registerSteer: fn => {
      steerFn = fn;
      return () => { steerFn = null; };
    }
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.text, 'FIRST:high STEERED:pivot to tests');
  assert.equal(res.text.includes('sudo rm -rf'), false);
  assert.deepEqual(res.usage, { inputTokens: 222, outputTokens: 0, cachedInputTokens: 0, totalTokens: 222 });
  assert.equal(events.some(e => e.type === 'usage' && e.contextWindow === 65536 && e.totalTokens === 222), true);
});
