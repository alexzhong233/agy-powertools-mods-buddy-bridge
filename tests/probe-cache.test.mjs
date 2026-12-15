import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PROBE_CACHE_TTL_MS,
  clearProbeCache,
  createProbeCache,
  isProbeCacheFresh,
  probeCachePath,
  readProbeCache,
  readProbeCacheEntry,
  writeProbeCache
} from '../lib/probe-cache.mjs';

const tempDirs = [];
function makeTempDir(label) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `ptmod-cache-${label}-`));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('probe cache persists model catalogs with a 60s TTL', () => {
  assert.equal(PROBE_CACHE_TTL_MS, 60_000);
  const dir = makeTempDir('ttl');
  const payload = { available: true, defaultModel: 'codebuddy/default', models: [{ model: 'codebuddy/default' }] };
  const written = writeProbeCache(dir, payload, { now: 10_000, backends: { codebuddy: { available: true } } });
  assert.equal(written.cachedAt, 10_000);
  assert.equal(existsSync(join(dir, 'probe-cache.json')), true);
  assert.equal(probeCachePath(dir), join(dir, 'probe-cache.json'));

  const onDisk = JSON.parse(readFileSync(join(dir, 'probe-cache.json'), 'utf8'));
  assert.equal(onDisk.cachedAt, 10_000);
  assert.equal(onDisk.payload.available, true);
  assert.equal(onDisk.backends.codebuddy.available, true);

  assert.deepEqual(readProbeCache(dir, { now: 10_000 + 59_999 }), payload);
  assert.equal(isProbeCacheFresh(dir, { now: 10_000 + 59_999 }), true);
  assert.equal(readProbeCache(dir, { now: 10_000 + 60_001 }), null);
  assert.equal(readProbeCacheEntry(dir, { now: 10_000 + 60_001 }), null);
  assert.equal(isProbeCacheFresh(dir, { now: 10_000 + 60_001 }), false);

  // Returned payloads are cloned so callers cannot mutate the cache.
  const first = readProbeCache(dir, { now: 11_000 });
  first.models.push({ model: 'mutated' });
  assert.equal(readProbeCache(dir, { now: 11_000 }).models.length, 1);
});

test('probe cache handles corrupt files, factory API, and clear', () => {
  const dir = makeTempDir('corrupt');
  writeFileSync(probeCachePath(dir), '{not-json');
  assert.equal(readProbeCache(dir), null);

  const cache = createProbeCache(dir, { now: () => 50_000 });
  cache.write({ available: true, models: [] });
  assert.equal(cache.read().available, true);
  assert.equal(cache.filePath, join(dir, 'probe-cache.json'));
  assert.equal(clearProbeCache(dir), true);
  assert.equal(existsSync(join(dir, 'probe-cache.json')), false);
  assert.equal(clearProbeCache(dir), false);
  assert.equal(cache.read(), null);
});
