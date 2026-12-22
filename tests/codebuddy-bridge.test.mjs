import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  buildCodebuddyChildEnv,
  buildCodebuddyPermissionArgs,
  buildCodebuddyResumeCommand,
  parseCodebuddyHelpModels,
  readCodebuddyLocalCredits,
  resolveCodebuddyCycleBounds,
  normalizeCodebuddyResetDay,
  runCodebuddyExec
} from '../lib/codebuddy-bridge.mjs';

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `ptmod-bridge-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCodebuddyHelpModels parses the --model scope and deduplicates slugs', () => {
  const help = [
    'Usage: codebuddy [options]',
    '  --model <model>        Model to use.',
    '  Currently supported: (opus, sonnet, haiku, opus, -bad, , sonnet)',
    '--other <value>        Something else.',
    'Currently supported: (ignored-from-outside-scope)'
  ].join('\n');
  assert.deepEqual(parseCodebuddyHelpModels(help), ['opus', 'sonnet', 'haiku']);
  assert.deepEqual(parseCodebuddyHelpModels('no model flag here'), []);
  assert.deepEqual(parseCodebuddyHelpModels(''), []);
  assert.deepEqual(parseCodebuddyHelpModels(undefined), []);
  assert.deepEqual(parseCodebuddyHelpModels(42), []);
});

test('buildCodebuddyPermissionArgs maps each permission tier and disableAllTools', () => {
  const readOnly = buildCodebuddyPermissionArgs();
  assert.deepEqual(readOnly, [
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Glob,Grep,LSP',
    '--disallowedTools', 'Write,Edit,NotebookEdit,Bash,PowerShell,Agent,WebFetch,WebSearch'
  ]);

  assert.deepEqual(buildCodebuddyPermissionArgs('workspace-write'), [
    '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Glob,Grep,Edit,Write,NotebookEdit,LSP',
    '--disallowedTools', 'Bash,PowerShell'
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('workspace-exec'), ['--permission-mode', 'auto']);
  assert.deepEqual(buildCodebuddyPermissionArgs('full-access'), ['--permission-mode', 'bypassPermissions']);
  assert.deepEqual(buildCodebuddyPermissionArgs('anything-else'), readOnly);
  assert.deepEqual(buildCodebuddyPermissionArgs('full-access', { disableAllTools: true }), [
    '--permission-mode', 'dontAsk', '--tools', ''
  ]);
});

test('buildCodebuddyResumeCommand quotes paths per platform and validates ids', () => {
  const id = 'sess_abc123';
  assert.equal(buildCodebuddyResumeCommand({ sessionId: id, fromPath: true }), `codebuddy --resume ${id}`);

  const winPath = 'C:\\Program Files\\CodeBuddy\\codebuddy.exe';
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: winPath, sessionId: id, platform: 'win32' }),
    `"${winPath}" --resume ${id}`
  );
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: 'C:\\Tools\\a"b.exe', sessionId: id, platform: 'win32' }),
    `"C:\\Tools\\a\\"b.exe" --resume ${id}`
  );

  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/usr/local/bin/codebuddy', sessionId: id, platform: 'linux' }),
    `/usr/local/bin/codebuddy --resume ${id}`
  );
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/opt/my tools/codebuddy', sessionId: id, platform: 'linux' }),
    `'/opt/my tools/codebuddy' --resume ${id}`
  );
  const quoteExe = "/opt/a'b/codebuddy";
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: quoteExe, sessionId: id, platform: 'linux' }),
    `'${quoteExe.replaceAll("'", "'\\''")}' --resume ${id}`
  );

  assert.equal(buildCodebuddyResumeCommand({ binPath: 'codebuddy', sessionId: '' }), '');
  assert.equal(buildCodebuddyResumeCommand({ binPath: 'codebuddy', sessionId: 'ab' }), '');
  assert.equal(buildCodebuddyResumeCommand({ binPath: 'codebuddy', sessionId: 'bad id!' }), '');
});

// isPathWithinWorkspace is an internal helper; exercise its observable effect
// (workspace-write tool boundary enforcement) through the public runCodebuddyExec API.
function execWithWorkspaceWrite(cwd, filePath, permission = 'workspace-write') {
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdout.setEncoding = () => child.stdout;
    child.stderr.setEncoding = () => child.stderr;
    child.stdin.end = (_data, _encoding, callback) => {
      if (typeof callback === 'function') callback();
    };
    child.kill = () => true;

    setImmediate(() => {
      const toolUse = {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool_1',
            name: 'Write',
            input: { file_path: filePath, content: 'hello\n' }
          }]
        }
      };
      child.stdout.emit('data', `${JSON.stringify(toolUse)}\n`);
      child.stdout.emit('data', `${JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'written' }]
        }
      })}\n`);
      child.stdout.emit('data', `${JSON.stringify({ type: 'result', subtype: 'success', result: 'done' })}\n`);
      child.emit('exit', 0);
      child.emit('close', 0);
    });
    return child;
  };

  return runCodebuddyExec({
    binPath: 'codebuddy',
    prompt: 'write a file',
    cwd,
    permission,
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    spawnFn,
    timeoutMs: 2000,
    idleTimeoutMs: 0
  });
}

test('workspace-write rejects traversal and outside paths but permits in-workspace paths', async () => {
  const cwd = makeTempDir('workspace');
  const outside = resolve(cwd, '..', 'outside.txt');

  const traversal = await execWithWorkspaceWrite(cwd, '../outside.txt');
  assert.equal(traversal.ok, false);
  assert.equal(traversal.code, 'workspace-boundary-violation');
  assert.match(traversal.error, /Blocked Write outside workspace/);

  const absoluteOutside = await execWithWorkspaceWrite(cwd, outside);
  assert.equal(absoluteOutside.code, 'workspace-boundary-violation');

  const emptyPath = await execWithWorkspaceWrite(cwd, '   ');
  assert.equal(emptyPath.code, 'workspace-boundary-violation');

  const relativeInside = await execWithWorkspaceWrite(cwd, 'sub/../inside.txt');
  assert.equal(relativeInside.ok, true, relativeInside.error);
  assert.equal(relativeInside.text, 'done');

  const nestedInside = await execWithWorkspaceWrite(cwd, 'sub/inside.txt');
  assert.equal(nestedInside.ok, true, nestedInside.error);
  assert.deepEqual(nestedInside.touchedFiles[0], { path: 'sub/inside.txt', added: 1, removed: 0 });
});

test('workspace-exec enforces write boundary while full-access permits outside paths', async () => {
  const cwd = makeTempDir('workspace-exec');
  const outside = resolve(cwd, '..', 'outside.txt');

  const traversal = await execWithWorkspaceWrite(cwd, '../outside.txt', 'workspace-exec');
  assert.equal(traversal.ok, false);
  assert.equal(traversal.code, 'workspace-boundary-violation');

  const absoluteOutside = await execWithWorkspaceWrite(cwd, outside, 'workspace-exec');
  assert.equal(absoluteOutside.code, 'workspace-boundary-violation');

  const emptyPath = await execWithWorkspaceWrite(cwd, '   ', 'workspace-exec');
  assert.equal(emptyPath.code, 'workspace-boundary-violation');

  const nestedInside = await execWithWorkspaceWrite(cwd, 'sub/inside.txt', 'workspace-exec');
  assert.equal(nestedInside.ok, true, nestedInside.error);

  const fullAccessOutside = await execWithWorkspaceWrite(cwd, outside, 'full-access');
  assert.equal(fullAccessOutside.ok, true, fullAccessOutside.error);
});

test('buildCodebuddyChildEnv strips unsafe keys, sets NO_COLOR, and never adds personal paths', async () => {
  const home = makeTempDir('child-env-home');

  const plain = await buildCodebuddyChildEnv({}, { home });
  assert.deepEqual(plain, { NO_COLOR: '1' });

  const out = await buildCodebuddyChildEnv({
    PATH: '/usr/bin',
    CODEBUDDY_IS_SANDBOX: '1',
    CODEBUDDY_SESSION_ID: 'must-not-leak',
    MY_FLAG: 'ok'
  }, { home });
  assert.equal(out.CODEBUDDY_IS_SANDBOX, undefined);
  assert.equal(out.CODEBUDDY_SESSION_ID, undefined);
  assert.equal(out.MY_FLAG, 'ok');
  assert.equal(out.NO_COLOR, '1');
  assert.equal(Object.values(out).some(value => String(value).includes(home)), false);

  const proxied = await buildCodebuddyChildEnv({ PATH: '/usr/bin' }, {
    home,
    proxyUrl: 'http://127.0.0.1:8899',
    proxyBypass: 'localhost,example.test'
  });
  assert.equal(proxied.HTTPS_PROXY, 'http://127.0.0.1:8899');
  assert.equal(proxied.HTTP_PROXY, 'http://127.0.0.1:8899');
  assert.equal(proxied.NO_PROXY, 'localhost,example.test');
  assert.equal(proxied.NO_COLOR, '1');

  const socks = await buildCodebuddyChildEnv({}, { home, proxyUrl: 'socks5://127.0.0.1:1080' });
  assert.equal(socks.ALL_PROXY, 'socks5://127.0.0.1:1080');
  assert.equal(socks.HTTPS_PROXY, undefined);

  const kept = await buildCodebuddyChildEnv({ HTTPS_PROXY: 'http://proxy.test:3128' }, {
    home,
    proxyUrl: 'http://127.0.0.1:8899'
  });
  assert.equal(kept.HTTPS_PROXY, 'http://proxy.test:3128');

  const fromSystem = await buildCodebuddyChildEnv({}, {
    home,
    readSystemProxies: () => ['http://127.0.0.1:9999']
  });
  assert.equal(fromSystem.HTTPS_PROXY, 'http://127.0.0.1:9999');
});

test('resolveCodebuddyCycleBounds clamps resetDay 1..31 and handles short months', () => {
  assert.equal(normalizeCodebuddyResetDay(0), 1);
  assert.equal(normalizeCodebuddyResetDay(32), 31);
  assert.equal(normalizeCodebuddyResetDay('abc'), 1);
  assert.equal(normalizeCodebuddyResetDay(15.6), 16);

  const feb = new Date(2026, 1, 10, 12).getTime();
  const febCycle = resolveCodebuddyCycleBounds(feb, 31);
  assert.equal(febCycle.resetDay, 31);
  assert.equal(febCycle.cycleStartMs, new Date(2026, 0, 31).getTime());
  assert.equal(febCycle.nextResetMs, new Date(2026, 1, 28).getTime());
  assert.equal(febCycle.cycleStartAt, Math.floor(febCycle.cycleStartMs / 1000));
  assert.equal(febCycle.resetsAt, Math.floor(febCycle.nextResetMs / 1000));

  const mar = new Date(2026, 2, 10, 12).getTime();
  const shortMonth = resolveCodebuddyCycleBounds(mar, 31);
  assert.equal(shortMonth.cycleStartMs, new Date(2026, 1, 28).getTime());
  assert.equal(shortMonth.nextResetMs, new Date(2026, 2, 31).getTime());

  const before = resolveCodebuddyCycleBounds(new Date(2026, 5, 10, 12).getTime(), 15);
  assert.equal(before.cycleStartMs, new Date(2026, 4, 15).getTime());
  assert.equal(before.nextResetMs, new Date(2026, 5, 15).getTime());

  const after = resolveCodebuddyCycleBounds(new Date(2026, 5, 20, 12).getTime(), 15);
  assert.equal(after.cycleStartMs, new Date(2026, 5, 15).getTime());
  assert.equal(after.nextResetMs, new Date(2026, 6, 15).getTime());
});

// parseCodebuddyProjectJsonlCredits is internal; its deduplication and cycle
// filtering are observed through readCodebuddyLocalCredits.
function makeJsonlFs(home, raw, now) {
  const cbHome = join(home, '.codebuddy');
  const projectsDir = join(cbHome, 'projects');
  const projectDir = join(projectsDir, 'projA');
  const jsonlPath = join(projectDir, 'session.jsonl');
  let reads = 0;

  const existsFn = path => [cbHome, projectsDir, projectDir, jsonlPath].includes(path);
  const readdirFn = path => {
    if (path === projectsDir) return ['projA'];
    if (path === projectDir) return ['session.jsonl'];
    return [];
  };
  const statFn = path => ({
    size: path === jsonlPath ? Buffer.byteLength(raw, 'utf8') : 0,
    mtimeMs: now,
    isFile: () => path === jsonlPath,
    isDirectory: () => path !== jsonlPath
  });
  const readFileFn = path => {
    if (path !== jsonlPath) throw new Error(`Unexpected read: ${path}`);
    reads += 1;
    return raw;
  };

  return { cbHome, projectsDir, jsonlPath, readFileFn, existsFn, readdirFn, statFn, getReads: () => reads };
}

test('readCodebuddyLocalCredits deduplicates message ids and splits today vs cycle credits', () => {
  const home = makeTempDir('credits-home');
  const now = new Date(2026, 5, 20, 12).getTime();
  const ts = day => new Date(2026, 5, day, 10).getTime();
  const line = (day, id, credit) => JSON.stringify({
    timestamp: ts(day),
    providerData: { messageId: id, rawUsage: { credit } }
  });
  const raw = [
    line(20, 'm1', 2),
    line(10, 'm2', 3),
    line(20, 'm1', 5), // duplicate id -> ignored
    JSON.stringify({ timestamp: new Date(2026, 4, 20).getTime(), providerData: { messageId: 'm3', rawUsage: { credit: 9 } } }),
    line(19, 'm4', 1)
  ].join('\n');

  const mock = makeJsonlFs(home, raw, now);
  const opts = {
    home,
    env: {},
    now,
    resetDay: 1,
    existsFn: mock.existsFn,
    readdirFn: mock.readdirFn,
    readFileFn: mock.readFileFn,
    statFn: mock.statFn
  };

  const result = readCodebuddyLocalCredits(opts);
  assert.equal(result.todayCredits, 2);
  assert.equal(result.monthCredits, 6);
  assert.equal(result.resetDay, 1);
  assert.equal(result.cycleStartAt, Math.floor(new Date(2026, 5, 1).getTime() / 1000));
  assert.equal(result.observedAt, now);
  assert.equal(mock.getReads(), 1);

  // A stable file cache avoids re-reading the same file.
  const fileCache = new Map();
  readCodebuddyLocalCredits({ ...opts, fileCache });
  assert.equal(fileCache.size, 1);
  readCodebuddyLocalCredits({ ...opts, fileCache });
  assert.equal(fileCache.size, 1);
  const cachedResult = readCodebuddyLocalCredits({ ...opts, fileCache });
  assert.equal(cachedResult.monthCredits, 6);
});

test('readCodebuddyLocalCredits returns zeros when projects are absent and null without a home', () => {
  const home = makeTempDir('empty-credits-home');
  const cbHome = join(home, '.codebuddy');
  const now = new Date(2026, 5, 20).getTime();
  const base = {
    home,
    env: {},
    now,
    resetDay: 1,
    readdirFn: () => [],
    readFileFn: () => { throw new Error('must not read'); },
    statFn: () => ({ size: 0, mtimeMs: now })
  };

  assert.equal(readCodebuddyLocalCredits({ ...base, existsFn: () => false }), null);
  assert.equal(readCodebuddyLocalCredits({
    ...base,
    existsFn: path => path === cbHome
  }).monthCredits, 0);
});

function createMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdout.setEncoding = () => child.stdout;
  child.stderr.setEncoding = () => child.stderr;
  child.stdin.end = (_data, _encoding, callback) => {
    if (typeof callback === 'function') callback();
  };
  child.kill = () => true;
  return child;
}

test('boundary violation returns accumulated touchedFiles and usage telemetry', async () => {
  const workspace = makeTempDir('boundary-stats-ws');
  const fakeChild = () => {
    const child = createMockChild();
    setImmediate(() => {
      child.stdout.emit('data', JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: join(workspace, 'ok.txt'), content: 'a\nb\n' } }]
        }
      }) + '\n');
      child.stdout.emit('data', JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
      }) + '\n');
      child.stdout.emit('data', JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/outside/evil.txt', old_string: 'a', new_string: 'b' } }]
        }
      }) + '\n');
      child.emit('close', 1);
    });
    return child;
  };
  const res = await runCodebuddyExec({
    binPath: '/fake/codebuddy',
    prompt: 'update files',
    cwd: workspace,
    permission: 'workspace-exec',
    spawnFn: fakeChild
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'workspace-boundary-violation');
  assert.equal(res.totalAdded, 2);
  assert.equal(res.touchedFiles.length, 1);
  assert.equal(res.touchedFiles[0].path, 'ok.txt');
});

test('error_during_execution preserves stderr details when result message is empty', async () => {
  const workspace = makeTempDir('stderr-detail-ws');
  const fakeChild = () => {
    const child = createMockChild();
    setImmediate(() => {
      child.stderr.emit('data', 'HTTP 429 Too Many Requests: model quota exceeded\n');
      child.stdout.emit('data', JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true
      }) + '\n');
      child.emit('close', 1);
    });
    return child;
  };
  await assert.rejects(
    () => runCodebuddyExec({
      binPath: '/fake/codebuddy',
      prompt: 'say hi',
      cwd: workspace,
      permission: 'read-only',
      spawnFn: fakeChild
    }),
    err => err.code === 'codebuddy-exec-failed'
      && /error_during_execution/.test(err.message)
      && /429 Too Many Requests/.test(err.message)
  );
});

test('speedTps suppresses sub-500ms early spikes and win32 .cmd shims launch via cmd.exe', async () => {
  const workspace = makeTempDir('win-cmd-ws');
  let capturedCmd = '';
  let capturedArgs = [];
  let earlySpeed = 'unset';
  let t = 1000;
  const fakeChild = (cmd, args) => {
    capturedCmd = cmd;
    capturedArgs = args;
    const child = createMockChild();
    setImmediate(() => {
      t = 1004;
      child.stdout.emit('data', JSON.stringify({
        type: 'system',
        subtype: 'usage_update',
        _meta: { 'codebuddy.ai/turnUsage': { total: { usage: { input_tokens: 100, output_tokens: 500 } } } }
      }) + '\n');
      t = 2000;
      child.stdout.emit('data', JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'done',
        duration_api_ms: 1000,
        usage: { input_tokens: 100, output_tokens: 500 }
      }) + '\n');
      child.emit('close', 0);
    });
    return child;
  };
  const res = await runCodebuddyExec({
    binPath: 'C:\\Users\\demo\\AppData\\Roaming\\npm\\codebuddy.cmd',
    prompt: 'hello',
    cwd: workspace,
    permission: 'read-only',
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    now: () => t,
    onStepUpdate: snap => {
      if (snap.eventType === 'system.usage_update') earlySpeed = snap.speedTps;
    },
    spawnFn: fakeChild
  });
  assert.equal(capturedCmd, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(capturedArgs.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(earlySpeed, null);
  assert.equal(res.speedTps, 500);
});
