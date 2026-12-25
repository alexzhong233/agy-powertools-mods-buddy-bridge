import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAcpPromptBlocks,
  createAcpClient,
  evaluateAcpPermission,
  runCodebuddyAcpExec
} from '../lib/codebuddy-acp.mjs';

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ptmod-acp-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeExecutable(filePath, script) {
  writeFileSync(filePath, `#!${process.execPath}\n${script}`, 'utf8');
  chmodSync(filePath, 0o755);
  return filePath;
}

test('createAcpClient handles split chunks, batched lines, requests, notifications, and server requests', async () => {
  const toAgent = new PassThrough();
  const fromAgent = new PassThrough();
  const seenNotifications = [];
  const sentToAgent = [];

  toAgent.setEncoding('utf8');
  toAgent.on('data', chunk => {
    for (const line of String(chunk).split('\n').map(s => s.trim()).filter(Boolean)) {
      sentToAgent.push(JSON.parse(line));
    }
  });

  const client = createAcpClient({
    stdin: toAgent,
    stdout: fromAgent,
    onNotification: (method, params) => seenNotifications.push({ method, params }),
    onRequest: async (method, params) => ({ ok: true, method, params })
  });

  const reqPromise = client.request('initialize', { protocolVersion: 1 });
  const initMsg = sentToAgent[0];
  assert.equal(initMsg.jsonrpc, '2.0');
  assert.equal(initMsg.method, 'initialize');

  // Split JSON response across two chunks + batch a notification and a server request
  const line1 = JSON.stringify({ jsonrpc: '2.0', id: initMsg.id, result: { protocolVersion: 1 } });
  const line2 = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk' } } });
  const line3 = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { foo: 'bar' } });
  fromAgent.write('not-json-diagnostic\n' + line1.slice(0, 12));
  fromAgent.write(line1.slice(12) + '\n' + line2 + '\n' + line3 + '\n');

  const result = await reqPromise;
  assert.deepEqual(result, { protocolVersion: 1 });
  assert.equal(seenNotifications.length, 1);
  assert.equal(seenNotifications[0].method, 'session/update');

  await new Promise(res => setTimeout(res, 15));
  const reply = sentToAgent.find(m => m.id === 99 && !m.method);
  assert.deepEqual(reply.result, { ok: true, method: 'session/request_permission', params: { foo: 'bar' } });
  client.close();
});

test('buildAcpPromptBlocks encodes base64, data URL, and file images while blocking sensitive paths', () => {
  const ws = makeTempDir('img-ws');
  const imgPath = join(ws, 'sample.png');
  writeFileSync(imgPath, Buffer.from('fakepng'));

  const blocks = buildAcpPromptBlocks('describe', [
    { data: 'QUJD', mimeType: 'image/jpeg' },
    'data:image/webp;base64,REVGRw==',
    { path: 'sample.png' }
  ], { cwd: ws, home: ws });

  assert.equal(blocks.length, 4);
  assert.deepEqual(blocks[0], { type: 'text', text: 'describe' });
  assert.deepEqual(blocks[1], { type: 'image', mimeType: 'image/jpeg', data: 'QUJD' });
  assert.deepEqual(blocks[2], { type: 'image', mimeType: 'image/webp', data: 'REVGRw==' });
  assert.deepEqual(blocks[3], { type: 'image', mimeType: 'image/png', data: Buffer.from('fakepng').toString('base64') });

  assert.throws(
    () => buildAcpPromptBlocks('bad', [{ path: '~/.ssh/id_rsa' }], { cwd: ws, home: ws }),
    err => err.code === 'permission-denied'
  );
});

test('buildAcpPromptBlocks accepts plain string paths and Antigravity .user_uploaded raster images while blocking escapes', () => {
  const home = makeTempDir('img-home');
  const ws = makeTempDir('img-ws2');
  const plainPath = join(ws, 'plain.jpg');
  writeFileSync(plainPath, Buffer.from('fakejpg'));

  const uploadedDir = join(home, '.gemini', 'antigravity', 'brain', 'conv-123', '.user_uploaded');
  mkdirSync(uploadedDir, { recursive: true });
  const uploadedPng = join(uploadedDir, 'media_1.png');
  writeFileSync(uploadedPng, Buffer.from('uploadedpng'));
  const uploadedSvg = join(uploadedDir, 'media_bad.svg');
  writeFileSync(uploadedSvg, Buffer.from('<svg></svg>'));

  const otherGeminiDir = join(home, '.gemini', 'antigravity', 'settings');
  mkdirSync(otherGeminiDir, { recursive: true });
  const otherGeminiPng = join(otherGeminiDir, 'secret.png');
  writeFileSync(otherGeminiPng, Buffer.from('secret'));

  const sshDir = join(home, '.ssh');
  mkdirSync(sshDir, { recursive: true });
  const sshKey = join(sshDir, 'id_rsa');
  writeFileSync(sshKey, 'PRIVATE KEY');
  const symlinkPng = join(uploadedDir, 'escape.png');
  symlinkSync(sshKey, symlinkPng);

  const blocks = buildAcpPromptBlocks('check', [
    plainPath,
    uploadedPng,
    { path: '~/.gemini/antigravity/brain/conv-123/.user_uploaded/media_1.png' }
  ], { cwd: ws, home });

  assert.equal(blocks.length, 4);
  assert.deepEqual(blocks[1], { type: 'image', mimeType: 'image/jpeg', data: Buffer.from('fakejpg').toString('base64') });
  assert.deepEqual(blocks[2], { type: 'image', mimeType: 'image/png', data: Buffer.from('uploadedpng').toString('base64') });
  assert.deepEqual(blocks[3], { type: 'image', mimeType: 'image/png', data: Buffer.from('uploadedpng').toString('base64') });

  for (const blockedPath of [uploadedSvg, otherGeminiPng, symlinkPng, sshKey]) {
    assert.throws(
      () => buildAcpPromptBlocks('bad', [{ path: blockedPath }], { cwd: ws, home }),
      err => err.code === 'permission-denied'
    );
    assert.throws(
      () => buildAcpPromptBlocks('bad', [blockedPath], { cwd: ws, home }),
      err => err.code === 'permission-denied'
    );
  }
});

test('evaluateAcpPermission enforces safety guard and 4-tier workspace boundaries', () => {
  const ws = makeTempDir('perm-ws');
  const outside = makeTempDir('perm-outside');
  const options = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
  ];

  // Safety guard blocks sensitive path even in full-access
  assert.equal(
    evaluateAcpPermission({
      toolCall: { kind: 'read', rawInput: { path: join(ws, '.env') } },
      options,
      permission: 'full-access',
      cwd: ws,
      home: ws
    }).decision,
    'deny'
  );

  // Safety guard blocks dangerous command even in full-access
  assert.equal(
    evaluateAcpPermission({
      toolCall: { kind: 'execute', rawInput: { command: 'rm -rf /' } },
      options,
      permission: 'full-access',
      cwd: ws,
      home: ws
    }).decision,
    'deny'
  );

  // read-only denies write/execute, allows in-workspace read, asks on unknown tool
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', rawInput: { path: join(ws, 'a.js') } }, options, permission: 'read-only', cwd: ws }).decision,
    'deny'
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'read', rawInput: { path: join(ws, 'a.js') } }, options, permission: 'read-only', cwd: ws }).decision,
    'allow'
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'other', title: 'custom_mcp_action' }, options, permission: 'read-only', cwd: ws }).decision,
    'ask'
  );

  // workspace-write allows in-workspace edit, denies out-of-workspace edit and execute
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', rawInput: { path: join(ws, 'a.js') } }, options, permission: 'workspace-write', cwd: ws }).decision,
    'allow'
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', rawInput: { path: join(outside, 'b.js') } }, options, permission: 'workspace-write', cwd: ws }).decision,
    'deny'
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'execute', rawInput: { command: 'npm test' } }, options, permission: 'workspace-write', cwd: ws }).decision,
    'deny'
  );

  // workspace-exec allows safe command and in-workspace edit, denies out-of-workspace edit
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'execute', rawInput: { command: 'npm test' } }, options, permission: 'workspace-exec', cwd: ws }).decision,
    'allow'
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', rawInput: { path: join(outside, 'b.js') } }, options, permission: 'workspace-exec', cwd: ws }).decision,
    'deny'
  );
});

test('runCodebuddyAcpExec maps session/update, images, question/question_reply, and steer/cancel flow', async () => {
  const ws = makeTempDir('e2e-ws');
  const mockBin = join(makeTempDir('mock-bin'), 'codebuddy');
  writeExecutable(mockBin, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let promptCount = 0;
let activePromptId = null;
let sessionId = 'acp_sess_42';

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
  } else if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
  } else if (msg.method === 'session/prompt') {
    promptCount += 1;
    const hasImage = Array.isArray(msg.params.prompt) && msg.params.prompt.some(b => b.type === 'image');
    if (promptCount === 1) {
      activePromptId = msg.id;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'read_file', kind: 'read', locations: [{ path: 'src/a.js' }] } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed', content: { type: 'text', text: 'file ok' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: hasImage ? 'IMG_OK ' : 'NO_IMG ' } } } });
      // Trigger an ambiguous permission request
      send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { sessionId, toolCall: { title: 'custom_op', kind: 'other' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }] } });
    } else {
      const textBlock = msg.params.prompt.find(b => b.type === 'text')?.text || '';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED:' + textBlock } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 20 }, size: 128000 } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  } else if (msg.id === 77) {
    // Received question_reply outcome; wait for steer/cancel
  }
});
`);

  const snapshots = [];
  const questions = [];
  let steerHandler = null;
  let steeredOnce = false;

  const result = await runCodebuddyAcpExec({
    binPath: mockBin,
    prompt: 'check image',
    images: [{ data: 'QUJD', mimeType: 'image/png' }],
    cwd: ws,
    permission: 'read-only',
    model: 'deepseek-v4.1-flash',
    home: ws,
    onStepUpdate: snap => snapshots.push(JSON.parse(JSON.stringify(snap))),
    registerSteer: fn => { steerHandler = fn; return () => { steerHandler = null; }; },
    askQuestion: async q => {
      questions.push(q);
      setTimeout(() => {
        if (!steeredOnce && steerHandler) {
          steeredOnce = true;
          steerHandler({ type: 'steer', text: 'focus on tests' });
        }
      }, 20);
      return { type: 'question_reply', id: q.id, optionId: 'allow_once' };
    }
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.sessionId, 'acp_sess_42');
  assert.equal(result.text.includes('IMG_OK'), true);
  assert.equal(result.text.includes('STEERED:focus on tests'), true);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].prompt.includes('custom_op'), true);
  assert.equal(result.usage.inputTokens, 120);
  assert.equal(result.usage.outputTokens, 30);
  assert.equal(result.contextWindow, 128000);
  assert.equal(snapshots.some(s => s.steps.some(st => st.thinking === 'thinking...')), true);
  assert.equal(snapshots.some(s => s.steps.some(st => st.toolCalls?.[0]?.status === 'completed')), true);
});

test('runCodebuddyAcpExec handles real codebuddy usage_update used/size and _meta requestModelId', async () => {
  const ws = makeTempDir('usage-ws');
  const mockBin = join(makeTempDir('usage-bin'), 'codebuddy');
  writeExecutable(mockBin, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const sessionId = 'acp_sess_usage';

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
        _meta: { 'codebuddy.ai': { imageLocalPath: true } }
      }
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: 4321,
          size: 300000,
          _meta: { 'codebuddy.ai/requestModelId': 'hy4.1-flash' }
        }
      }
    });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`);

  const result = await runCodebuddyAcpExec({ binPath: mockBin, prompt: 'ping', cwd: ws, home: ws });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.resolvedModel, 'hy4.1-flash');
  assert.equal(result.lastInputTokens, 4321);
  assert.equal(result.contextWindow, 300000);
});
