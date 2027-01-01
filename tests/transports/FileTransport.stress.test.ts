import { FileTransport, CompressionType } from '../../src/transports/FileTransport';
import { Formatter } from '../../src/core/Formatter';
import { LogData } from '../../src/types';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as zlib from 'zlib';

// Sustained file transport stress coverage for dev-dami/zario#93.
//
// The CI default is a bounded smoke run: a few hundred writes per test, small
// enough to finish in well under a second. Longer local runs are opt-in through
// environment variables, for example:
//   ZARIO_STRESS_WRITES=50000 ZARIO_STRESS_CONCURRENCY=16 bun test ./tests/transports/FileTransport.stress.test.ts
//
// What is asserted, and what is not:
// - With retention sized to hold every rotation, every written sequence id is
//   present exactly once and every retained line parses as JSON. That is the
//   tested configuration only; it is not a promise of zero loss for other
//   configurations (shared files, tiny retention, mixed sync/async writes).
// - Rotation and compression are themselves asserted, not just assumed: the
//   tests check more than one file was retained and at least one retained
//   file is compressed whenever compression is on. A transport that stopped
//   rotating or stopped compressing would fail even though the no-loss
//   assertions alone would still pass.
// - Compression order is never assumed: retained files are read in directory
//   order and records are compared as a set.
// - Duration, throughput, memory and file descriptor usage are recorded and
//   reported, but only asserted for sanity (finite, non-negative). Absolute
//   numbers depend on the machine and are not part of the pass criteria.
// - File descriptor counts come from /proc/self/fd, so they are Linux only.
//   On other platforms that metric is null and its assertion is skipped.

const readIntEnv = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const STRESS_WRITES = readIntEnv('ZARIO_STRESS_WRITES', 500);
const STRESS_CONCURRENCY = readIntEnv('ZARIO_STRESS_CONCURRENCY', 8);
const STRESS_MAX_SIZE = readIntEnv('ZARIO_STRESS_MAX_SIZE', 1024);
const STRESS_SYNC_WRITES = readIntEnv('ZARIO_STRESS_SYNC_WRITES', 500);
const STRESS_COMPRESSION = ((): CompressionType => {
  const raw = process.env.ZARIO_STRESS_COMPRESSION;
  return raw === 'deflate' || raw === 'none' ? raw : 'gzip';
})();

// A JSON line is about 43 bytes at these sequence ids (measured). Size retention so no
// rotation is ever deleted: expected rotations plus headroom.
const retentionFor = (writes: number, maxSize: number): number =>
  Math.max(50, Math.ceil((writes * 200) / maxSize) + 10);

interface RetainedRead {
  seqs: number[];
  corruptLines: string[];
  fileCount: number;
  compressedFileCount: number;
}

const readRetainedFiles = (dir: string, baseName: string): RetainedRead => {
  const seqs: number[] = [];
  const corruptLines: string[] = [];
  const files = fs.readdirSync(dir).filter(f => f.startsWith(baseName)).sort();
  let compressedFileCount = 0;
  for (const file of files) {
    const filePath = path.join(dir, file);
    let text: string;
    if (file.endsWith('.gz')) {
      compressedFileCount++;
      text = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf-8');
    } else if (file.endsWith('.deflate')) {
      compressedFileCount++;
      text = zlib.inflateSync(fs.readFileSync(filePath)).toString('utf-8');
    } else {
      text = fs.readFileSync(filePath, 'utf-8');
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed.seq !== 'number') {
          corruptLines.push(`no seq field: ${line.slice(0, 120)}`);
        } else {
          seqs.push(parsed.seq);
        }
      } catch {
        corruptLines.push(line.slice(0, 120));
      }
    }
  }
  return { seqs, corruptLines, fileCount: files.length, compressedFileCount };
};

// Every record exactly once, no corrupt lines. `expected` is the count of
// records written; the set must be exactly 0..expected-1.
const expectAllRecordsIntact = (read: RetainedRead, expected: number): void => {
  expect(read.corruptLines).toEqual([]);
  expect(read.seqs.length).toBe(expected);
  const unique = new Set(read.seqs);
  expect(unique.size).toBe(expected);
  for (let i = 0; i < expected; i++) {
    expect(unique.has(i)).toBe(true);
  }
};

// Compression actually happened: at least one retained file is compressed.
// Without this, a transport that silently stopped compressing would still
// pass every no-loss assertion, because the reader falls back to plaintext.
// Only meaningful when rotation happened: only rotated files are compressed,
// so with a single unrotated file there is nothing to count.
const expectCompressionOccurred = (read: RetainedRead, compression: CompressionType): void => {
  if (compression !== 'none' && read.fileCount > 1) {
    expect(read.compressedFileCount).toBeGreaterThan(0);
  }
};

// Rotation actually happened: more than one retained file exists. Only
// asserted when the workload must have exceeded maxSize: each JSON line is
// at least 40 bytes (measured 43 bytes for seq 0), so writes * 40 is a safe
// lower bound on the total bytes written.
const expectRotationOccurred = (read: RetainedRead, writes: number, maxSize: number): void => {
  if (writes * 40 > maxSize) {
    expect(read.fileCount).toBeGreaterThan(1);
  }
};

const fdCount = (): number | null => {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readdirSync('/proc/self/fd').length;
  } catch {
    return null;
  }
};

interface RunMetrics {
  durationMs: number;
  writesPerSecond: number;
  heapUsedDelta: number;
  rssDelta: number;
  fdsBefore: number | null;
  fdsAfter: number | null;
}

const summarize = (label: string, writes: number, metrics: RunMetrics): void => {
  const fds = metrics.fdsBefore !== null && metrics.fdsAfter !== null
    ? ` fds ${metrics.fdsBefore}->${metrics.fdsAfter}`
    : ' fds n/a (not Linux)';
  // One line per run: duration, throughput, memory and fd usage.
  console.log(
    `[stress] ${label}: ${writes} writes in ${metrics.durationMs}ms, ` +
    `${Math.round(metrics.writesPerSecond)} writes/s, ` +
    `heap ${metrics.heapUsedDelta} bytes, rss ${metrics.rssDelta} bytes,${fds}`,
  );
};

const expectMetricsSane = (metrics: RunMetrics): void => {
  expect(Number.isFinite(metrics.durationMs)).toBe(true);
  expect(metrics.durationMs).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(metrics.writesPerSecond)).toBe(true);
  expect(metrics.writesPerSecond).toBeGreaterThan(0);
  expect(Number.isFinite(metrics.heapUsedDelta)).toBe(true);
  expect(Number.isFinite(metrics.rssDelta)).toBe(true);
  if (metrics.fdsBefore !== null && metrics.fdsAfter !== null) {
    expect(metrics.fdsAfter).toBeLessThanOrEqual(metrics.fdsBefore + 2);
  }
};

describe('FileTransport stress', () => {
  let testDir: string;
  let testFilePath: string;
  let formatter: Formatter;
  const transports: FileTransport[] = [];

  const track = (transport: FileTransport): FileTransport => {
    transports.push(transport);
    return transport;
  };

  const createLogData = (seq: number): LogData => ({
    level: 'info',
    message: 'stress',
    timestamp: new Date(),
    metadata: { seq },
  });

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filetransport-stress-'));
    testFilePath = path.join(testDir, 'app.log');
    formatter = new Formatter({ json: true, colorize: false });
  });

  afterEach(async () => {
    for (const transport of transports.splice(0)) {
      try {
        await transport.destroy();
      } catch {
        // Ignore destroy errors during cleanup.
      }
    }
    if (fs.existsSync(testDir)) {
      try {
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  });

  it('retains every record under concurrent async writes, rotation and compression', async () => {
    const writes = STRESS_WRITES;
    const maxFiles = retentionFor(writes, STRESS_MAX_SIZE);
    const transport = track(new FileTransport({
      path: testFilePath,
      maxSize: STRESS_MAX_SIZE,
      maxFiles,
      compression: STRESS_COMPRESSION,
      compressOldFiles: true,
    }));

    const memBefore = process.memoryUsage();
    const fdsBefore = fdCount();
    const startedAt = Date.now();
    let next = 0;
    const workers = Array.from({ length: STRESS_CONCURRENCY }, async () => {
      for (;;) {
        const seq = next++;
        if (seq >= writes) return;
        await transport.writeAsync(createLogData(seq), formatter);
      }
    });
    await Promise.all(workers);
    await transport.flush();
    await transport.destroy();
    const durationMs = Date.now() - startedAt;
    const memAfter = process.memoryUsage();
    const metrics: RunMetrics = {
      durationMs,
      writesPerSecond: writes / Math.max(durationMs, 1) * 1000,
      heapUsedDelta: memAfter.heapUsed - memBefore.heapUsed,
      rssDelta: memAfter.rss - memBefore.rss,
      fdsBefore,
      fdsAfter: fdCount(),
    };
    summarize(`async/${STRESS_COMPRESSION}`, writes, metrics);
    expectMetricsSane(metrics);

    const read = readRetainedFiles(testDir, 'app.log');
    expect(read.fileCount).toBeLessThanOrEqual(maxFiles + 1);
    expectCompressionOccurred(read, STRESS_COMPRESSION);
    expectRotationOccurred(read, writes, STRESS_MAX_SIZE);
    expectAllRecordsIntact(read, writes);
  }, 120000);

  it('retains every record under sustained sync writes, rotation and compression', async () => {
    const writes = STRESS_SYNC_WRITES;
    const maxFiles = retentionFor(writes, STRESS_MAX_SIZE);
    const transport = track(new FileTransport({
      path: testFilePath,
      maxSize: STRESS_MAX_SIZE,
      maxFiles,
      compression: STRESS_COMPRESSION,
      compressOldFiles: true,
    }));

    const memBefore = process.memoryUsage();
    const fdsBefore = fdCount();
    const startedAt = Date.now();
    for (let seq = 0; seq < writes; seq++) {
      transport.write(createLogData(seq), formatter);
    }
    await transport.flush();
    await transport.destroy();
    const durationMs = Date.now() - startedAt;
    const memAfter = process.memoryUsage();
    const metrics: RunMetrics = {
      durationMs,
      writesPerSecond: writes / Math.max(durationMs, 1) * 1000,
      heapUsedDelta: memAfter.heapUsed - memBefore.heapUsed,
      rssDelta: memAfter.rss - memBefore.rss,
      fdsBefore,
      fdsAfter: fdCount(),
    };
    summarize(`sync/${STRESS_COMPRESSION}`, writes, metrics);
    expectMetricsSane(metrics);

    const read = readRetainedFiles(testDir, 'app.log');
    expect(read.fileCount).toBeLessThanOrEqual(maxFiles + 1);
    expectCompressionOccurred(read, STRESS_COMPRESSION);
    expectRotationOccurred(read, writes, STRESS_MAX_SIZE);
    expectAllRecordsIntact(read, writes);
  }, 120000);

  it('retains every record from writeBatch under rotation and deflate compression', async () => {
    const batches = 20;
    const batchSize = 50;
    const writes = batches * batchSize;
    const maxSize = 512;
    const maxFiles = retentionFor(writes, maxSize);
    const transport = track(new FileTransport({
      path: testFilePath,
      maxSize,
      maxFiles,
      compression: 'deflate',
      compressOldFiles: true,
    }));

    const memBefore = process.memoryUsage();
    const fdsBefore = fdCount();
    const startedAt = Date.now();
    for (let b = 0; b < batches; b++) {
      const batch = Array.from({ length: batchSize }, (_, k) => createLogData(b * batchSize + k));
      await transport.writeBatch(batch, formatter);
    }
    await transport.flush();
    await transport.destroy();
    const durationMs = Date.now() - startedAt;
    const memAfter = process.memoryUsage();
    const metrics: RunMetrics = {
      durationMs,
      writesPerSecond: writes / Math.max(durationMs, 1) * 1000,
      heapUsedDelta: memAfter.heapUsed - memBefore.heapUsed,
      rssDelta: memAfter.rss - memBefore.rss,
      fdsBefore,
      fdsAfter: fdCount(),
    };
    summarize('batch/deflate', writes, metrics);
    expectMetricsSane(metrics);

    const read = readRetainedFiles(testDir, 'app.log');
    expect(read.fileCount).toBeLessThanOrEqual(maxFiles + 1);
    expectCompressionOccurred(read, 'deflate');
    expectRotationOccurred(read, writes, maxSize);
    expectAllRecordsIntact(read, writes);
  }, 120000);

  it('keeps compressed rotated files readable after flush and close', async () => {
    const writes = 300;
    const maxFiles = retentionFor(writes, 256);
    const transport = track(new FileTransport({
      path: testFilePath,
      maxSize: 256,
      maxFiles,
      compression: 'gzip',
      compressOldFiles: true,
    }));

    for (let seq = 0; seq < writes; seq++) {
      await transport.writeAsync(createLogData(seq), formatter);
    }
    await transport.flush();
    await transport.destroy();
    // Closing twice must not throw.
    await expect(transport.destroy()).resolves.toBeUndefined();

    const read = readRetainedFiles(testDir, 'app.log');
    expect(read.fileCount).toBeGreaterThan(1);
    expect(read.fileCount).toBeLessThanOrEqual(maxFiles + 1);
    expectCompressionOccurred(read, 'gzip');
    expectAllRecordsIntact(read, writes);
  }, 120000);

  it('compression waits for an append that started before the rotation', async () => {
    const transport = track(new FileTransport({
      path: testFilePath, maxSize: 60, maxFiles: 50, compression: 'gzip', compressOldFiles: true,
    }));
    // The first append has the file open, but writes its line after the rotation.
    const spy = jest.spyOn(fs.promises, 'appendFile').mockImplementationOnce(async (file, data) => {
      const handle = await fs.promises.open(file as string, 'a');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await handle.write(String(data));
      await handle.close();
    });
    try {
      const late = transport.writeAsync(createLogData(0), formatter);
      await new Promise((resolve) => setTimeout(resolve, 20));
      transport.write(createLogData(1), formatter);
      transport.write(createLogData(2), formatter);
      await late;
      await transport.flush();
      await transport.destroy();
    } finally {
      spy.mockRestore();
    }
    const read = readRetainedFiles(testDir, 'app.log');
    expect(read.compressedFileCount).toBeGreaterThan(0);
    expectAllRecordsIntact(read, 3);
  }, 120000);

  it('reports loss when retention is too small instead of silently passing', async () => {
    // Negative control: with maxFiles far below the rotation count, records
    // must be missing. If this test ever passes with zero loss, the intact
    // assertions above cannot detect loss and are worthless.
    const writes = 500;
    const transport = track(new FileTransport({
      path: testFilePath,
      maxSize: 256,
      maxFiles: 2,
      compression: 'gzip',
      compressOldFiles: true,
    }));

    for (let seq = 0; seq < writes; seq++) {
      await transport.writeAsync(createLogData(seq), formatter);
    }
    await transport.flush();
    await transport.destroy();

    const read = readRetainedFiles(testDir, 'app.log');
    expect(read.fileCount).toBeLessThanOrEqual(3);
    expect(read.corruptLines).toEqual([]);
    expect(new Set(read.seqs).size).toBe(read.seqs.length);
    expect(read.seqs.length).toBeLessThan(writes);
    // The current file is never deleted, so the newest record survives.
    expect(new Set(read.seqs).has(writes - 1)).toBe(true);
  }, 120000);

  it('does not corrupt or duplicate records when sync and async writes mix', async () => {
    // Weaker assertions on purpose: the transport does not serialize sync
    // writes against async rotation, so zero loss is not promised for a mixed
    // writer. Corruption and duplication are still never acceptable.
    const writes = 500;
    const maxFiles = retentionFor(writes, 512);
    const transport = track(new FileTransport({
      path: testFilePath,
      maxSize: 512,
      maxFiles,
      compression: 'gzip',
      compressOldFiles: true,
    }));

    const pending: Promise<void>[] = [];
    for (let seq = 0; seq < writes; seq++) {
      if (seq % 2 === 0) {
        pending.push(transport.writeAsync(createLogData(seq), formatter));
      } else {
        transport.write(createLogData(seq), formatter);
      }
    }
    await Promise.all(pending);
    await transport.flush();
    await transport.destroy();

    const read = readRetainedFiles(testDir, 'app.log');
    expect(read.corruptLines).toEqual([]);
    expect(new Set(read.seqs).size).toBe(read.seqs.length);
    expect(read.seqs.length).toBeGreaterThan(0);
  }, 120000);
});
