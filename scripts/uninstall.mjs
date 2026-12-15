/** @author zhongzhaorui */
import { homedir } from 'node:os';
import { uninstallPlugin, PLUGIN_ID } from '../lib/lifecycle.mjs';

const MIN_MAJOR = 22;
const MIN_MINOR = 13;

function assertSupportedNode() {
  const version = String(process.versions.node || '');
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (!(major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR))) {
    throw new Error(`Node.js >= ${MIN_MAJOR}.${MIN_MINOR} is required (found ${version || 'unknown'})`);
  }
  return version;
}

function parseArgs(argv) {
  const opts = { home: homedir(), json: false, purgeData: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--home') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --home');
      opts.home = argv[++i];
    } else if (arg.startsWith('--home=')) {
      opts.home = arg.slice('--home='.length);
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--purge-data') {
      opts.purgeData = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.home.trim()) throw new Error('--home must not be empty');
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: node scripts/uninstall.mjs [--home PATH] [--purge-data] [--json]\n');
    return;
  }
  const nodeVersion = assertSupportedNode();
  const result = uninstallPlugin({
    home: opts.home,
    purgeData: opts.purgeData,
    platform: process.platform,
    env: process.env
  });
  const payload = { ...result, nodeVersion };
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    process.stdout.write(`Uninstalled ${PLUGIN_ID}. Plugin directory removed: ${result.removedPluginDir}.\n`);
    process.stdout.write(`Config entry removed: ${result.configUpdated}. Data purged: ${result.purgedData}.\n`);
  }
}

try {
  main();
} catch (err) {
  const message = err?.message || String(err);
  if (process.argv.includes('--json')) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  } else {
    process.stderr.write(`Uninstall failed: ${message}\n`);
  }
  process.exitCode = 1;
}
