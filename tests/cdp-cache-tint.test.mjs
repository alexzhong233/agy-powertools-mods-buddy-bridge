import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCacheTintScript,
  CACHE_COLD_MS,
  CACHE_COOLING_MS,
  CACHE_WARM_MS,
  createCacheTimestampScanner,
  extractLatestPlannerTimestamp
} from '../lib/cdp-cache-tint.mjs';
import { normalizeSettings } from '../lib/settings.mjs';

test('extractLatestPlannerTimestamp prefers latest PLANNER_RESPONSE created_at', () => {
  const ts = Date.parse('2026-12-26T06:00:00Z');
  const tail = [
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-26T05:59:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-26T06:00:00Z' }),
    JSON.stringify({ type: 'GENERIC', created_at: '2026-12-26T06:01:00Z' })
  ].join('\n');
  assert.equal(extractLatestPlannerTimestamp(tail, 12345), ts);
  assert.equal(extractLatestPlannerTimestamp('no planner lines', 12345), 12345);
});

test('createCacheTimestampScanner reads only recent transcripts and caches unchanged files', () => {
  const root = mkdtempSync(join(tmpdir(), 'bb-cache-tint-'));
  try {
    const now = Date.parse('2026-12-26T06:10:00Z');
    const recentCid = '3e11412b-77dd-4aa8-bef7-2fc0945ef757';
    const oldCid = '09ece2e6-6e43-4bf4-b182-71e35a22724d';
    const recentLog = join(root, 'brain', recentCid, '.system_generated', 'logs', 'transcript.jsonl');
    const oldLog = join(root, 'brain', oldCid, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(root, 'brain', recentCid, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(root, 'brain', oldCid, '.system_generated', 'logs'), { recursive: true });

    const recentTs = now - 90_000;
    const oldTs = now - 45 * 60_000;
    writeFileSync(recentLog, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(recentTs).toISOString() }) + '\n');
    writeFileSync(oldLog, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(oldTs).toISOString() }) + '\n');
    utimesSync(recentLog, recentTs / 1000, recentTs / 1000);
    utimesSync(oldLog, oldTs / 1000, oldTs / 1000);

    const scan = createCacheTimestampScanner({ env: { ANTIGRAVITY_APP_DATA_DIR: root } });
    const first = scan(now);
    assert.deepEqual(first, { [recentCid]: recentTs });
    assert.deepEqual(scan(now), { [recentCid]: recentTs });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildCacheTintScript outputs syntactically valid JS with 5m/15m/30m thresholds and cleanup', () => {
  assert.equal(CACHE_WARM_MS, 5 * 60_000);
  assert.equal(CACHE_COOLING_MS, 15 * 60_000);
  assert.equal(CACHE_COLD_MS, 30 * 60_000);
  const script = buildCacheTintScript({ timestamps: { '3e11412b-77dd-4aa8-bef7-2fc0945ef757': Date.now() } });
  new Function(script);
  assert.ok(script.includes('data-bb-cache-tier'));
  assert.ok(script.includes('[data-bb-cache-tier="red"]'));
  assert.ok(script.includes('data-bb-native-time'));
  assert.ok(script.includes('restoreSpan'));
  assert.equal(normalizeSettings({}).sidebarCacheTint, true);
  assert.equal(normalizeSettings({ sidebarCacheTint: false }).sidebarCacheTint, false);
});
