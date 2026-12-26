import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { runOpencodeAcpExec } from '../lib/opencode-acp.mjs';
import { handleAdapterRequest } from '../adapter.mjs';

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ptmod-opencode-acp-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeExecutable(filePath, script) {
  writeFileSync(filePath, `#!${process.execPath}\n${script}`, 'utf8');
  chmodSync(filePath, 0o755);
  return filePath;
}

test('runOpencodeAcpExec supports images, steering, reasoning_effort, model fallback, permissions, and cachedReadTokens', async () => {
  const ws = makeTempDir('e2e-ws');
  const mockBin = join(makeTempDir('e2e-bin'), 'opencode');
  writeExecutable(mockBin, `
const readline = require('node:readline');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode 2.6.7'); process.exit(0); }
if (args[0] === 'models') { console.log('anthropic/claude-x'); process.exit(0); }
if (args[0] !== 'acp') { console.error('unexpected args: ' + args.join(' ')); process.exit(2); }

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let promptCount = 0;
let activePromptId = null;
const sessionId = 'oc_acp_sess_1';
const seenConfig = [];
const seenCwds = [];

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
  } else if (msg.method === 'session/resume') {
    seenCwds.push(msg.params.cwd);
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'session not found' } });
  } else if (msg.method === 'session/load') {
    seenCwds.push(msg.params.cwd);
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'session not found' } });
  } else if (msg.method === 'session/new') {
    seenCwds.push(msg.params.cwd);
    if (!path.isAbsolute(msg.params.cwd)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'cwd must be absolute' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
  } else if (msg.method === 'session/set_config_option') {
    seenConfig.push(msg.params);
    if (msg.params.configId === 'model') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'use set_model' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
  } else if (msg.method === 'session/set_model') {
    seenConfig.push({ setModel: msg.params.modelId });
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
      const hasImage = Array.isArray(msg.params.prompt) && msg.params.prompt.some(b => b.type === 'image');
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'oc thinking' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_oc_1', title: 'read_file', kind: 'read', locations: [{ path: 'src/index.js' }] } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_oc_1', status: 'completed', content: { type: 'text', text: 'ok' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: (hasImage ? 'OC_IMG ' : 'OC_NO_IMG ') + JSON.stringify(seenConfig) } } } });
      send({ jsonrpc: '2.0', id: 55, method: 'session/request_permission', params: { sessionId, toolCall: { title: 'custom_op', kind: 'other' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }] } });
    } else {
      const textBlock = msg.params.prompt.find(b => b.type === 'text')?.text || '';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' STEERED:' + textBlock } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: 150, size: 131072 } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 110, outputTokens: 40, cachedReadTokens: 60 } } });
    }
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`);

  const snapshots = [];
  const questions = [];
  let steerHandler = null;
  let steered = false;

  const res = await runOpencodeAcpExec({
    binPath: mockBin,
    prompt: 'check image',
    images: [{ data: 'QUJD', mimeType: 'image/png' }],
    cwd: ws,
    home: ws,
    permission: 'read-only',
    model: 'opencode/anthropic/claude-x',
    reasoningEffort: 'high',
    sessionId: 'ses_old_1',
    onStepUpdate: snap => snapshots.push(JSON.parse(JSON.stringify(snap))),
    registerSteer: fn => { steerHandler = fn; return () => { steerHandler = null; }; },
    askQuestion: async q => {
      questions.push(q);
      setTimeout(() => {
        if (!steered && steerHandler) {
          steered = true;
          // Unsafe steer must be ignored by safety guard
          steerHandler({ type: 'steer', text: 'sudo rm -rf /' });
          steerHandler({ type: 'steer', text: 'focus on acp' });
        }
      }, 20);
      return { type: 'question_reply', id: q.id, optionId: 'allow_once' };
    }
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.sessionId, 'oc_acp_sess_1');
  assert.equal(res.resumeCommand, 'opencode run --session oc_acp_sess_1');
  assert.equal(res.text.includes('OC_IMG'), true);
  assert.equal(res.text.includes('"setModel":"anthropic/claude-x"'), true);
  assert.equal(res.text.includes('"configId":"reasoning_effort","value":"high"'), true);
  assert.equal(res.text.includes('STEERED:focus on acp'), true);
  assert.equal(res.text.includes('sudo rm -rf'), false);
  assert.equal(res.contextWindow, 131072);
  assert.deepEqual(res.usage, { inputTokens: 110, outputTokens: 40, cachedInputTokens: 60, totalTokens: 150 });
  assert.equal(questions.length, 1);
  assert.equal(snapshots.some(s => s.steps.some(st => st.thinking === 'oc thinking')), true);
});

test('adapter routes opencode/* to acp first and falls back to CLI run when acp is unsupported', async () => {
  const binDir = makeTempDir('fallback-bin');
  const home = makeTempDir('fallback-home');
  const dataDir = makeTempDir('fallback-data');
  const env = { PATH: `${binDir}${delimiter}/usr/bin${delimiter}/bin`, HOME: home, AGY_BUDDY_BRIDGE_DATA_DIR: dataDir };

  // 1) Mock binary where `opencode acp` works
  writeExecutable(join(binDir, 'opencode'), `
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode 2.6.7'); process.exit(0); }
if (args[0] === 'models') { console.log('anthropic/claude-x'); process.exit(0); }
if (args[0] === 'acp') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
  rl.on('line', line => {
    const t = line.trim();
    if (!t) return;
    const msg = JSON.parse(t);
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'oc_via_adapter' } });
    else if (msg.method === 'session/set_config_option' || msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} });
    else if (msg.method === 'session/prompt') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'oc_via_adapter', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FROM_ACP' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });
  return;
}
process.exit(1);
`);

  const acpLines = [];
  const acpOutcome = await handleAdapterRequest(
    { action: 'run', prompt: 'hello', model: 'opencode/default', cwd: home },
    { env, home, stdout: { write: c => acpLines.push(String(c)) }, bindSignals: false }
  );
  assert.equal(acpOutcome.exitCode, 0, acpOutcome.error?.message);
  assert.equal(acpLines.map(l => JSON.parse(l.trim())).find(e => e.type === 'done')?.text, 'FROM_ACP');

  // 2) Mock older binary where `opencode acp` fails with unknown command -> fallback to `opencode run`
  writeExecutable(join(binDir, 'opencode'), `
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode 0.9.1'); process.exit(0); }
if (args[0] === 'models') { console.log('anthropic/claude-x'); process.exit(0); }
if (args[0] === 'acp') { console.error('Unknown command: acp'); process.exit(1); }
if (args[0] === 'run') {
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_cli_fb', part: { type: 'text', id: 't1', text: 'FROM_CLI_FALLBACK' } }));
  process.exit(0);
}
process.exit(1);
`);

  const cliLines = [];
  const cliOutcome = await handleAdapterRequest(
    { action: 'run', prompt: 'hello', model: 'opencode/default', cwd: home },
    { env, home, stdout: { write: c => cliLines.push(String(c)) }, bindSignals: false }
  );
  assert.equal(cliOutcome.exitCode, 0, cliOutcome.error?.message);
  const doneEvent = cliLines.map(l => JSON.parse(l.trim())).find(e => e.type === 'done');
  assert.equal(doneEvent?.text, 'FROM_CLI_FALLBACK');
  assert.equal(doneEvent?.sessionId, 'ses_cli_fb');
});
