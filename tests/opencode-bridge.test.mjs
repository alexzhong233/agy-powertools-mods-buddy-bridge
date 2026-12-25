import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildOpencodeExecArgs,
  detectOpencodeBinary,
  listOpencodeModels,
  normalizeOpencodeModel,
  runOpencodeExec,
  stripOpencodeModelPrefix
} from '../lib/opencode-bridge.mjs';

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ptmod-opencode-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFakeOpencode(dir, name = 'opencode') {
  const body = `const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('opencode 0.9.1');
  process.exit(0);
}
if (args[0] === 'models') {
  console.log([
    'anthropic/claude-x',
    'openai/gpt-y',
    'weird::model',
    'opencode/already/z',
    '-bad',
    'opencode/' + 'x'.repeat(220)
  ].join('\\n'));
  process.exit(0);
}
if (args[0] === 'run') {
  if (process.env.FAKE_OPENCODE_ARGS_FILE) {
    fs.writeFileSync(process.env.FAKE_OPENCODE_ARGS_FILE, JSON.stringify(args));
  }
  const mode = process.env.FAKE_OPENCODE_MODE || 'ok';
  if (mode === 'unsafe-tool') {
    console.log(JSON.stringify({
      type: 'tool',
      sessionID: 'ses_tool_1',
      part: {
        type: 'tool',
        tool: 'bash',
        callID: 'call_bad',
        state: { status: 'running', input: { command: 'sudo rm -rf /' } }
      }
    }));
    process.exit(0);
  }
  if (mode === 'error') {
    console.error('opencode boom');
    process.exit(2);
  }
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_test_1', part: { type: 'step-start' } }));
  console.log(JSON.stringify({ type: 'reasoning', sessionID: 'ses_test_1', part: { type: 'reasoning', id: 'r1', text: 'thinking...' } }));
  console.log(JSON.stringify({
    type: 'tool',
    sessionID: 'ses_test_1',
    part: {
      type: 'tool',
      tool: 'read',
      callID: 'call_1',
      state: { status: 'completed', input: { filePath: 'src/app.js' }, output: 'file body' }
    }
  }));
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_test_1', part: { type: 'text', id: 't1', text: 'Hello ' } }));
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_test_1', part: { type: 'text', id: 't1', text: 'Hello world' } }));
  console.log(JSON.stringify({
    type: 'step_finish',
    sessionID: 'ses_test_1',
    part: { type: 'step-finish', reason: 'stop', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 40 } } }
  }));
  process.exit(0);
}
process.exit(1);
`;
  if (process.platform === 'win32') {
    const jsPath = join(dir, `${name}.cjs`);
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(jsPath, body, 'utf8');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!${process.execPath}\n${body}`, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

test('normalizeOpencodeModel and stripOpencodeModelPrefix obey protocol limits', () => {
  assert.equal(normalizeOpencodeModel('anthropic/claude-x'), 'opencode/anthropic/claude-x');
  assert.equal(normalizeOpencodeModel('opencode/anthropic/claude-x'), 'opencode/anthropic/claude-x');
  assert.equal(normalizeOpencodeModel('provider::model'), 'opencode/provider/model');
  assert.equal(normalizeOpencodeModel('default'), '');
  assert.equal(normalizeOpencodeModel('-bad'), '');
  const long = normalizeOpencodeModel(`provider/${'x'.repeat(300)}`);
  assert.equal(long.length <= 160, true);
  assert.equal(long.includes('::'), false);

  assert.equal(stripOpencodeModelPrefix('opencode/anthropic/claude-x'), 'anthropic/claude-x');
  assert.equal(stripOpencodeModelPrefix('opencode/default'), '');
  assert.equal(stripOpencodeModelPrefix(''), '');
});

test('detectOpencodeBinary checks OPENCODE_BIN, PATH, and ~/.opencode/bin/opencode', async () => {
  const winBase = process.platform === 'win32'
    ? { SystemRoot: process.env.SystemRoot || 'C:\\Windows', ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe' }
    : {};
  const home = makeTempDir('detect-home');
  const binDir = makeTempDir('detect-bin');
  const binPath = writeFakeOpencode(binDir);

  const byEnv = await detectOpencodeBinary({ home, env: { ...winBase, OPENCODE_BIN: binPath, PATH: '' } });
  assert.equal(byEnv.available, true);
  assert.equal(byEnv.path, binPath);
  assert.equal(byEnv.version, '0.9.1');
  assert.equal(byEnv.source, 'opencode-env');

  const byPath = await detectOpencodeBinary({ home, env: { ...winBase, PATH: binDir } });
  assert.equal(byPath.available, true);
  assert.equal(byPath.path, binPath);
  assert.equal(byPath.fromPath, true);

  const homeBinDir = join(home, '.opencode', 'bin');
  mkdirSync(homeBinDir, { recursive: true });
  const homeBin = writeFakeOpencode(homeBinDir);
  const byHome = await detectOpencodeBinary({ home, env: { ...winBase, PATH: '' } });
  assert.equal(byHome.available, true);
  assert.equal(byHome.path, homeBin);

  const missing = await detectOpencodeBinary({ home: makeTempDir('detect-missing'), env: { PATH: '' } });
  assert.equal(missing.available, false);
  assert.equal(missing.path, '');
});

test('listOpencodeModels exposes opencode/default and normalized provider/model slugs', async () => {
  const binDir = makeTempDir('models-bin');
  const binPath = writeFakeOpencode(binDir);
  const catalog = await listOpencodeModels({ binPath, home: makeTempDir('models-home'), env: {} });
  assert.equal(catalog.available, true);
  const slugs = catalog.models.map(model => model.model);
  assert.equal(catalog.defaultModel, 'opencode/default');
  assert.equal(slugs[0], 'opencode/default');
  assert.equal(slugs.includes('opencode/anthropic/claude-x'), true);
  assert.equal(slugs.includes('opencode/openai/gpt-y'), true);
  assert.equal(slugs.includes('opencode/weird/model'), true);
  assert.equal(slugs.includes('opencode/already/z'), true);
  assert.equal(slugs.includes('opencode/-bad'), false);
  for (const slug of slugs) {
    assert.equal(slug.length <= 160, true, slug);
    assert.equal(slug.includes('::'), false, slug);
  }

  const unavailable = await listOpencodeModels({ home: makeTempDir('models-none'), env: { PATH: '' } });
  assert.equal(unavailable.available, false);
  assert.deepEqual(unavailable.models, []);
});

test('buildOpencodeExecArgs strips prefix, maps session and auto flags', () => {
  assert.deepEqual(
    buildOpencodeExecArgs({ prompt: 'hi', model: 'opencode/anthropic/claude-x', permission: 'read-only' }),
    ['run', '--format', 'json', '--model', 'anthropic/claude-x', 'hi']
  );
  assert.deepEqual(
    buildOpencodeExecArgs({
      prompt: 'hi',
      model: 'opencode/default',
      permission: 'workspace-exec',
      sessionId: 'ses_abc123'
    }),
    ['run', '--format', 'json', '--auto', '--session', 'ses_abc123', 'hi']
  );
  const full = buildOpencodeExecArgs({ prompt: 'hi', model: 'opencode/x/y', permission: 'full-access' });
  assert.equal(full.includes('--auto'), true);
  assert.equal(full.includes('--model'), true);
  assert.equal(full.includes('x/y'), true);
  assert.equal(full.includes('opencode/x/y'), false);
  assert.equal(buildOpencodeExecArgs({ prompt: 'hi', permission: 'workspace-write' }).includes('--auto'), false);
});

test('runOpencodeExec translates JSON events into Powertools NDJSON and resume command', async () => {
  const binDir = makeTempDir('run-bin');
  const binPath = writeFakeOpencode(binDir);
  const argsFile = join(makeTempDir('run-args'), 'args.json');
  const events = [];
  const result = await runOpencodeExec({
    binPath,
    prompt: 'answer me',
    model: 'opencode/anthropic/claude-x',
    permission: 'workspace-exec',
    cwd: makeTempDir('run-cwd'),
    home: makeTempDir('run-home'),
    env: { FAKE_OPENCODE_ARGS_FILE: argsFile },
    onEvent: event => events.push(event),
    timeoutMs: 10_000,
    idleTimeoutMs: 0
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.text, 'Hello world');
  assert.equal(result.sessionId, 'ses_test_1');
  assert.equal(result.resumeCommand, 'opencode run --session ses_test_1');
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 25, cachedInputTokens: 40, totalTokens: 125 });

  const types = events.map(event => event.type);
  for (const expected of ['init', 'phase', 'thinking', 'tool_start', 'tool_end', 'delta', 'usage', 'done']) {
    assert.equal(types.includes(expected), true, `${expected} missing from ${types.join(',')}`);
  }
  const init = events.find(event => event.type === 'init');
  assert.equal(init.sessionId, 'ses_test_1');
  const toolStart = events.find(event => event.type === 'tool_start');
  assert.equal(toolStart.name, 'read_file');
  assert.equal(toolStart.path, 'src/app.js');
  const toolEnd = events.find(event => event.type === 'tool_end');
  assert.equal(toolEnd.ok, true);
  assert.equal(toolEnd.output, 'file body');
  const deltas = events.filter(event => event.type === 'delta').map(event => event.text).join('');
  assert.equal(deltas, 'Hello world');
  const done = events.find(event => event.type === 'done');
  assert.equal(done.resumeCommand, 'opencode run --session ses_test_1');
  assert.equal(done.usage.totalTokens, 125);

  const args = JSON.parse(readFileSync(argsFile, 'utf8'));
  assert.deepEqual(args.slice(0, 4), ['run', '--format', 'json', '--auto']);
  const modelIndex = args.indexOf('--model');
  assert.equal(args[modelIndex + 1], 'anthropic/claude-x');
  assert.equal(args.includes('opencode/anthropic/claude-x'), false);
  assert.equal(args[args.length - 1], 'answer me');
});

test('runOpencodeExec never fakes success on safety denial, spawn error, or non-zero exit', async () => {
  const binDir = makeTempDir('deny-bin');
  const binPath = writeFakeOpencode(binDir);

  // Prompt-level denial happens before spawn.
  const promptEvents = [];
  const denied = await runOpencodeExec({
    binPath,
    prompt: 'please run sudo rm -rf /',
    cwd: makeTempDir('deny-cwd'),
    home: makeTempDir('deny-home'),
    env: {},
    onEvent: event => promptEvents.push(event)
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'permission-denied');
  const promptError = promptEvents.find(event => event.type === 'error');
  assert.equal(promptError.code, 'permission-denied');
  assert.match(promptError.message, /Dangerous command|sudo/);

  // Tool-level denial aborts the stream with an explicit error event.
  const toolEvents = [];
  const toolDenied = await runOpencodeExec({
    binPath,
    prompt: 'inspect the repo',
    cwd: makeTempDir('deny-tool-cwd'),
    home: makeTempDir('deny-tool-home'),
    env: { FAKE_OPENCODE_MODE: 'unsafe-tool' },
    onEvent: event => toolEvents.push(event),
    timeoutMs: 10_000,
    idleTimeoutMs: 0
  });
  assert.equal(toolDenied.ok, false);
  assert.equal(toolDenied.code, 'permission-denied');
  const toolError = toolEvents.find(event => event.type === 'error');
  assert.equal(toolError.code, 'permission-denied');
  assert.equal(toolEvents.some(event => event.type === 'done'), false);

  // Non-zero exit emits an error event and fails.
  const exitEvents = [];
  const failed = await runOpencodeExec({
    binPath,
    prompt: 'hello',
    cwd: makeTempDir('exit-cwd'),
    home: makeTempDir('exit-home'),
    env: { FAKE_OPENCODE_MODE: 'error' },
    onEvent: event => exitEvents.push(event),
    timeoutMs: 10_000,
    idleTimeoutMs: 0
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'opencode-exec-failed');
  assert.match(failed.error, /opencode boom/);
  const exitError = exitEvents.find(event => event.type === 'error');
  assert.equal(exitError.code, 'opencode-exec-failed');

  // Missing binary emits opencode-unavailable.
  const missingEvents = [];
  const missingDir = makeTempDir('missing-bin');
  const missing = await runOpencodeExec({
    binPath: join(missingDir, 'does-not-exist'),
    prompt: 'hello',
    cwd: makeTempDir('missing-cwd'),
    home: makeTempDir('missing-home'),
    env: {},
    onEvent: event => missingEvents.push(event),
    timeoutMs: 2_000,
    idleTimeoutMs: 0
  });
  assert.equal(missing.ok, false);
  assert.equal(missingEvents.find(event => event.type === 'error').code, 'opencode-spawn-failed');
  assert.equal(existsSync(join(missingDir, 'does-not-exist')), false);
});

test('detectOpencodeBinary discovers Windows npm/bun/scoop shims and launches .cmd via cmd.exe', async () => {
  const npmCmd = 'C:\\Users\\demo\\AppData\\Roaming\\npm\\opencode.cmd';
  const launched = [];
  const spawnFn = (cmd, args) => {
    launched.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => child.stdout;
    child.stderr.setEncoding = () => child.stderr;
    child.kill = () => true;
    setImmediate(() => {
      if (cmd === 'where.exe') {
        child.emit('close', 1);
      } else {
        child.stdout.emit('data', 'opencode 1.2.3\n');
        child.emit('close', 0);
      }
    });
    return child;
  };
  const detected = await detectOpencodeBinary({
    home: 'C:\\Users\\demo',
    env: {
      APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      Path: '"C:\\Program Files\\Empty"'
    },
    platform: 'win32',
    existsFn: p => p === npmCmd,
    spawnFn
  });
  assert.equal(detected.available, true);
  assert.equal(detected.path, npmCmd);
  assert.equal(detected.version, '1.2.3');
  const cmdLaunch = launched.find(entry => entry.cmd === 'C:\\Windows\\System32\\cmd.exe');
  assert.ok(cmdLaunch);
  assert.deepEqual(cmdLaunch.args.slice(0, 3), ['/d', '/s', '/c']);
});

test('detectOpencodeBinary discovers Windows .ps1 shims via WinGet/USERPROFILE and invokes PowerShell', async () => {
  const wingetPs1 = 'C:\\Users\\alt\\AppData\\Local\\Microsoft\\WinGet\\Links\\opencode.ps1';
  const launched = [];
  const spawnFn = (cmd, args) => {
    launched.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => child.stdout;
    child.stderr.setEncoding = () => child.stderr;
    child.kill = () => true;
    setImmediate(() => {
      if (cmd.toLowerCase().includes('where.exe')) {
        child.emit('close', 1);
      } else {
        child.stdout.emit('data', 'opencode 1.3.0\n');
        child.emit('close', 0);
      }
    });
    return child;
  };
  const detected = await detectOpencodeBinary({
    home: 'C:\\Users\\demo',
    env: {
      USERPROFILE: 'C:\\Users\\alt',
      LOCALAPPDATA: 'C:\\Users\\alt\\AppData\\Local',
      SystemRoot: 'C:\\Windows',
      Path: ''
    },
    platform: 'win32',
    existsFn: p => p === wingetPs1,
    spawnFn
  });
  assert.equal(detected.available, true);
  assert.equal(detected.path, wingetPs1);
  assert.equal(detected.version, '1.3.0');
  const psLaunch = launched.find(entry => entry.cmd.toLowerCase() === 'powershell.exe');
  assert.ok(psLaunch);
  assert.deepEqual(psLaunch.args.slice(0, 6), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wingetPs1]);
});

test('detectOpencodeBinary falls back to System32\\where.exe and surfaces failure diagnostic', async () => {
  const calls = [];
  const exePath = 'C:\\Users\\demo\\scoop\\apps\\opencode\\current\\opencode.exe';
  const detected = await detectOpencodeBinary({
    home: 'C:\\Users\\demo',
    env: { SystemRoot: 'C:\\Windows', PATH: '' },
    platform: 'win32',
    existsFn: () => false,
    execFn: async cmd => {
      calls.push(cmd);
      if (cmd === 'where.exe') return { ok: false, exitCode: -1, stdout: '', stderr: '', error: 'ENOENT' };
      if (cmd === 'C:\\Windows\\System32\\where.exe') return { ok: true, exitCode: 0, stdout: `${exePath}\r\n`, stderr: '' };
      return { ok: true, exitCode: 0, stdout: '1.4.0\n', stderr: '' };
    }
  });
  assert.equal(detected.available, true);
  assert.equal(detected.path, exePath);
  assert.equal(calls.includes('C:\\Windows\\System32\\where.exe'), true);

  const failed = await detectOpencodeBinary({
    home: 'C:\\Users\\demo',
    env: { SystemRoot: 'C:\\Windows', PATH: '' },
    platform: 'win32',
    existsFn: p => p === exePath,
    execFn: async cmd => {
      if (cmd.includes('where.exe')) return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      return { ok: false, exitCode: -1, stdout: '', stderr: 'spawn EPERM', error: 'spawn EPERM' };
    }
  });
  assert.equal(failed.available, false);
  assert.match(failed.error, /spawn EPERM/);
});

test('runOpencodeExec preserves repeated incremental reasoning tokens', async () => {
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => child.stdout;
    child.stderr.setEncoding = () => child.stderr;
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.emit('data', `${JSON.stringify({ type: 'reasoning', id: 'r1', text: 'a' })}\n`);
      child.stdout.emit('data', `${JSON.stringify({ type: 'reasoning', id: 'r1', text: 'b' })}\n`);
      child.stdout.emit('data', `${JSON.stringify({ type: 'reasoning', id: 'r1', text: 'b' })}\n`);
      child.stdout.emit('data', `${JSON.stringify({ type: 'text', id: 't1', text: 'ok' })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const events = [];
  const result = await runOpencodeExec({
    binPath: '/fake/opencode',
    prompt: 'think twice',
    onEvent: e => events.push(e),
    spawnFn
  });
  assert.equal(result.ok, true);
  assert.equal(events.filter(e => e.type === 'thinking').map(e => e.text).join(''), 'abb');
});
