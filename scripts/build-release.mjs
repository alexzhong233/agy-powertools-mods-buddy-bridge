/**
 * @author zhongzhaorui
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { atomicWriteFile } from '../lib/atomic-fs.mjs';
import { PLUGIN_ID } from '../lib/lifecycle.mjs';

const ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))));
const DIST = join(ROOT, 'dist');
const EXCLUDED_DIRS = new Set(['.git', 'dist', 'node_modules', 'tests']);
const REQUIRED_FILES = [
  'package.json',
  'plugin.json',
  'subagent-adapter.json',
  'adapter.mjs',
  'LICENSE',
  'assets/logo.svg',
  'lib/atomic-fs.mjs',
  'lib/lifecycle.mjs',
  'lib/safety-guard.mjs',
  'lib/probe-cache.mjs',
  'lib/settings.mjs',
  'lib/session-store.mjs',
  'lib/codebuddy-bridge.mjs',
  'lib/codebuddy-acp.mjs',
  'lib/opencode-bridge.mjs',
  'lib/dsh-bridge.mjs',
  'lib/codebuddy-service.mjs',
  'lib/sidecar-ui.mjs',
  'lib/cdp-pin.mjs',
  'lib/worker-process.mjs',
  'sidecars/codebuddy/sidecar.json',
  'sidecars/codebuddy/main.mjs',
  'scripts/install.mjs',
  'scripts/uninstall.mjs',
  'scripts/build-release.mjs',
  'install.ps1',
  'uninstall.ps1',
  'install.sh',
  'uninstall.sh',
  'README.md',
  'README_EN.md'
];

function octal(value, width) {
  const num = Math.max(0, Math.floor(Number(value) || 0));
  return num.toString(8).padStart(width, '0');
}

function writeField(buf, value, offset, length) {
  const bytes = Buffer.from(String(value ?? ''), 'utf8');
  buf.fill(0, offset, offset + length);
  bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function tarHeader(relName, size, mode, mtimeMs) {
  const header = Buffer.alloc(512);
  writeField(header, relName, 0, 100);
  writeField(header, `${octal(mode & 0o7777, 7)}\0`, 100, 8);
  writeField(header, `${octal(0, 7)}\0`, 108, 8);
  writeField(header, `${octal(0, 7)}\0`, 116, 8);
  writeField(header, `${octal(size, 11)}\0`, 124, 12);
  writeField(header, `${octal(Math.floor(mtimeMs / 1000), 11)}\0`, 136, 12);
  writeField(header, '        ', 148, 8);
  header[156] = 0x30;
  writeField(header, 'ustar\0', 257, 6);
  writeField(header, '00', 263, 2);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeField(header, `${octal(checksum, 6)}\0 `, 148, 8);
  return header;
}

function collectFiles(root) {
  const files = [];
  const stack = [{ dir: root, prefix: '' }];
  while (stack.length > 0) {
    const { dir, prefix } = stack.pop();
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`Symlink is not allowed in a release: ${rel}`);
      if (st.isDirectory()) {
        stack.push({ dir: abs, prefix: rel });
      } else if (st.isFile()) {
        files.push({ abs, rel, mode: st.mode, mtimeMs: st.mtimeMs });
      }
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

function buildTarGz(files) {
  const chunks = [];
  for (const file of files) {
    if (Buffer.byteLength(file.rel, 'utf8') > 100) {
      throw new Error(`Archive name is too long for the tar header: ${file.rel}`);
    }
    const data = readFileSync(file.abs);
    chunks.push(tarHeader(file.rel, data.length, file.mode, file.mtimeMs));
    chunks.push(data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks), { level: 9, mtime: 0 });
}

// --- Pure Node ZIP writer (store/deflate, UTF-8 names, no external tools) ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(mtimeMs) {
  const date = new Date(Number.isFinite(mtimeMs) ? mtimeMs : Date.now());
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime = ((date.getUTCHours() & 0x1f) << 11)
    | ((date.getUTCMinutes() & 0x3f) << 5)
    | Math.floor(date.getUTCSeconds() / 2);
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((date.getUTCMonth() + 1) & 0x0f) << 5)
    | (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuffer = Buffer.from(file.rel.replaceAll('\\', '/'), 'utf8');
    const data = readFileSync(file.abs);
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const { dosTime, dosDate } = dosDateTime(file.mtimeMs);
    const flags = 0x0800; // UTF-8 names

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuffer, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4); // made by Unix, ZIP 3.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    const unixMode = 0o100000 | (file.mode & 0o777);
    centralHeader.writeUInt32LE((unixMode << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuffer);

    offset += localHeader.length + nameBuffer.length + payload.length;
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralSize, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, endRecord]);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function main() {
  const missing = REQUIRED_FILES.filter(rel => {
    try {
      return !lstatSync(join(ROOT, rel)).isFile();
    } catch {
      return true;
    }
  });
  if (missing.length > 0) throw new Error(`Missing required files: ${missing.join(', ')}`);

  const files = collectFiles(ROOT);
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  if (typeof version !== 'string' || !version) throw new Error('package.json must contain a version');

  mkdirSync(DIST, { recursive: true });
  const baseName = `${PLUGIN_ID}-v${version}`;
  const tarGzName = `${baseName}.tar.gz`;
  const zipName = `${baseName}.zip`;
  const sumsName = 'SHA256SUMS.txt';
  const tarGzPath = join(DIST, tarGzName);
  const zipPath = join(DIST, zipName);
  const sumsPath = join(DIST, sumsName);

  const tarGz = buildTarGz(files);
  const tarDigest = sha256(tarGz);
  atomicWriteFile(tarGzPath, tarGz);

  const zipBuffer = buildZip(files);
  const zipDigest = sha256(zipBuffer);
  atomicWriteFile(zipPath, zipBuffer);

  const sums = [
    `${tarDigest}  ${tarGzName}`,
    `${zipDigest}  ${zipName}`
  ].join('\n');
  atomicWriteFile(sumsPath, `${sums}\n`);

  // Keep per-archive legacy checksum files alongside SHA256SUMS.txt.
  atomicWriteFile(join(DIST, `${tarGzName}.sha256`), `${tarDigest}  ${tarGzName}\n`);
  atomicWriteFile(join(DIST, `${zipName}.sha256`), `${zipDigest}  ${zipName}\n`);

  process.stdout.write(`${JSON.stringify({
    ok: true,
    pluginId: PLUGIN_ID,
    version,
    distDir: DIST,
    archive: { file: tarGzName, bytes: tarGz.length, sha256: tarDigest, fileCount: files.length },
    zip: { file: zipName, bytes: zipBuffer.length, sha256: zipDigest, created: true, tool: 'node' },
    checksums: { file: sumsName, entries: [tarGzName, zipName] },
    checksum: { file: `${tarGzName}.sha256` }
  })}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
  process.exitCode = 1;
}
