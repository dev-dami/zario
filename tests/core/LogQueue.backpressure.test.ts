import * as http from 'http';
import { MemoryQueueProvider, OverflowStrategy } from '../../src/core/LogQueue.js';
import { Formatter } from '../../src/core/Formatter.js';
import { LogData } from '../../src/types/index.js';
import { HttpTransport } from '../../src/transports/HttpTransport.js';
import { RetryTransport } from '../../src/transports/RetryTransport.js';
import { CircuitBreakerTransport } from '../../src/transports/CircuitBreakerTransport.js';

// Fault-injection harness for issue #94. A local HTTP receiver stands in for
// the log endpoint, so no external service or credentials are needed. The
// chain under test is MemoryQueueProvider -> CircuitBreakerTransport ->
// RetryTransport -> HttpTransport. HttpTransport retries are set to 0 so
// RetryTransport owns retry timing and the counts below stay exact.
//
// The default run is the short deterministic CI case. The soak case scales
// with environment variables, for example:
//   ZARIO_BACKPRESSURE_WRITES=20000 ZARIO_BACKPRESSURE_MAX_QUEUE=5000 \
//   ZARIO_BACKPRESSURE_BATCH=100 ZARIO_BACKPRESSURE_DELAY_MS=1 \
//   bun test ./tests/core/LogQueue.backpressure.test.ts -t soak

const formatter = new Formatter();

function log(seq: number): LogData {
  return { level: 'info', message: `seq-${seq}`, timestamp: new Date(), metadata: { seq } };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Receiver delay for the soak case. Unset, empty, or invalid values use the
// default, the same fallback envInt gives the other soak variables. An
// explicit 0 disables the delay.
function envDelayMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Metrics {
  offered: number;
  delivered: number;
  elapsedMs: number;
  highWater: number;
  // How the high-water figure was derived, printed next to it. The soak
  // figure is an upper bound, the slow receiver figure is exact.
  highWaterCaveat?: string;
  heapDelta: number;
  rssDelta: number;
}

// Throughput uses the full run, first enqueue to flush complete, so the
// numbers cover delivery and not enqueue alone. Only sanity is asserted:
// absolute rates and memory deltas depend on the machine.
function reportMetrics(name: string, metrics: Metrics): void {
  // A fast run can finish inside one timer tick and report 0 ms elapsed.
  // Clamp to at least 1 ms so the rates stay finite instead of dividing
  // by zero and printing Infinity.
  const elapsedMs = Math.max(1, metrics.elapsedMs);
  const seconds = elapsedMs / 1000;
  const offeredPerSec = metrics.offered / seconds;
  const deliveredPerSec = metrics.delivered / seconds;
  const dropped = metrics.offered - metrics.delivered;
  const caveat = metrics.highWaterCaveat ? ` (${metrics.highWaterCaveat})` : '';
  console.log(
    `[backpressure] ${name}: offered ${metrics.offered} (${offeredPerSec.toFixed(1)}/s), ` +
    `delivered ${metrics.delivered} (${deliveredPerSec.toFixed(1)}/s), dropped ${dropped}, ` +
    `elapsed ${metrics.elapsedMs.toFixed(1)}ms, queue high-water ${metrics.highWater}${caveat}, ` +
    `heap delta ${metrics.heapDelta} bytes, rss delta ${metrics.rssDelta} bytes`
  );
  expect(Number.isFinite(offeredPerSec)).toBe(true);
  expect(offeredPerSec).toBeGreaterThan(0);
  expect(Number.isFinite(deliveredPerSec)).toBe(true);
  expect(metrics.highWater).toBeGreaterThan(0);
  expect(Number.isFinite(metrics.heapDelta)).toBe(true);
  expect(Number.isFinite(metrics.rssDelta)).toBe(true);
}

class Receiver {
  requests = 0;
  deliveredSeqs: number[] = [];
  delayMs = 0;
  private failRemaining = 0;
  private failStatus = 503;
  private failBody = 'Service Unavailable';
  private destroyRemaining = 0;
  private gated = false;
  private held: Array<() => void> = [];
  private server: http.Server;
  url = '';

  constructor() {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += String(chunk); });
      req.on('end', () => {
        this.requests++;
        if (this.destroyRemaining > 0) {
          this.destroyRemaining--;
          req.socket.destroy();
          return;
        }
        const respond = () => {
          if (this.failRemaining > 0) {
            this.failRemaining--;
            res.writeHead(this.failStatus, { 'Content-Type': 'text/plain' });
            res.end(this.failBody);
            return;
          }
          const parsed = JSON.parse(body) as
            | { metadata?: { seq?: number } }
            | Array<{ metadata?: { seq?: number } }>;
          const entries = Array.isArray(parsed) ? parsed : [parsed];
          for (const entry of entries) {
            if (typeof entry.metadata?.seq === 'number') {
              this.deliveredSeqs.push(entry.metadata.seq);
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        };
        if (this.gated) {
          this.held.push(respond);
        } else if (this.delayMs > 0) {
          setTimeout(respond, this.delayMs);
        } else {
          respond();
        }
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', resolve);
    });
    const address = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${address.port}/log`;
  }

  async stop(): Promise<void> {
    this.release();
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  failNext(count: number, status: number, body: string): void {
    this.failRemaining = count;
    this.failStatus = status;
    this.failBody = body;
  }

  destroyNext(count: number): void {
    this.destroyRemaining = count;
  }

  gate(): void {
    this.gated = true;
  }

  release(): void {
    this.gated = false;
    const held = this.held;
    this.held = [];
    for (const respond of held) respond();
  }
}

interface Chain {
  httpTransport: HttpTransport;
  retry: RetryTransport;
  breaker: CircuitBreakerTransport;
  retryAttempts: () => number;
  retryExhausted: () => number;
}

function makeChain(
  receiver: Receiver,
  options: { maxAttempts?: number; breakerThreshold?: number; breakerTimeout?: number } = {}
): Chain {
  let attempts = 0;
  let exhausted = 0;
  const httpTransport = new HttpTransport({ url: receiver.url, retries: 0, timeout: 2000 });
  const retry = new RetryTransport({
    wrappedTransport: httpTransport,
    maxAttempts: options.maxAttempts ?? 3,
    baseDelay: 5,
    maxDelay: 20,
    jitter: false,
    // Isolate CircuitBreakerTransport: the retry layer breaker stays closed.
    circuitBreakerThreshold: 1000,
    onRetryAttempt: () => { attempts++; },
    onRetryExhausted: () => { exhausted++; },
  });
  const breaker = new CircuitBreakerTransport(retry, {
    threshold: options.breakerThreshold ?? 100,
    timeout: options.breakerTimeout ?? 80,
  });
  return {
    httpTransport,
    retry,
    breaker,
    retryAttempts: () => attempts,
    retryExhausted: () => exhausted,
  };
}

describe('LogQueue backpressure and receiver outages (#94)', () => {
  let receiver: Receiver;

  beforeEach(async () => {
    receiver = new Receiver();
    await receiver.start();
  });

  afterEach(async () => {
    await receiver.stop();
  });

  // No flush runs until flush() is called, so the queue alone decides which
  // records survive. Delivered sequence ids make the drops observable: the
  // missing ids are the dropped records, and the delivered count is the
  // queue high-water mark because the queue held exactly its cap.
  async function overflowRun(strategy: OverflowStrategy): Promise<number[]> {
    const chain = makeChain(receiver);
    const queue = new MemoryQueueProvider({
      maxQueueSize: 10,
      batchSize: 1000,
      flushInterval: 60000,
      overflowStrategy: strategy,
    });
    for (let seq = 0; seq < 30; seq++) queue.enqueue(log(seq), formatter, [chain.breaker]);
    await queue.flush();
    await chain.breaker.flush();
    await queue.destroy();
    return receiver.deliveredSeqs;
  }

  it('drop-oldest keeps the queue bounded and drops are observable by sequence gap', async () => {
    const delivered = await overflowRun('drop-oldest');
    expect(delivered).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    expect(30 - delivered.length).toBe(20);
  });

  it('drop-newest keeps the first records and rejects the rest', async () => {
    const delivered = await overflowRun('drop-newest');
    expect(delivered).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(30 - delivered.length).toBe(20);
  });

  it('sync overflow delivers every record, queued and overflow alike', async () => {
    const delivered = await overflowRun('sync');
    expect([...delivered].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 30 }, (_, seq) => seq)
    );
  });

  it('slow receiver: sustained enqueue during an outage stays bounded, then recovers', async () => {
    const chain = makeChain(receiver);
    const queue = new MemoryQueueProvider({
      maxQueueSize: 10,
      batchSize: 1,
      flushInterval: 60000,
      overflowStrategy: 'drop-oldest',
    });
    const heapBefore = process.memoryUsage().heapUsed;
    const rssBefore = process.memoryUsage().rss;
    const start = performance.now();

    receiver.gate();
    queue.enqueue(log(0), formatter, [chain.breaker]);
    // The first record is in flight and held by the receiver. The next 25
    // enqueues land in the pending queue, which caps at 10, so 15 drop.
    await waitFor(() => receiver.requests === 1);
    for (let seq = 1; seq <= 25; seq++) queue.enqueue(log(seq), formatter, [chain.breaker]);
    receiver.release();
    await queue.flush();
    await chain.breaker.flush();
    const elapsedMs = performance.now() - start;
    await queue.destroy();

    expect(receiver.deliveredSeqs).toEqual([0, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
    reportMetrics('slow receiver drop-oldest', {
      offered: 26,
      delivered: receiver.deliveredSeqs.length,
      elapsedMs,
      highWater: 11,
      highWaterCaveat: 'exact, 1 in flight plus pending cap of 10',
      heapDelta: process.memoryUsage().heapUsed - heapBefore,
      rssDelta: process.memoryUsage().rss - rssBefore,
    });
  });

  it('429 responses retry and deliver after the receiver recovers, with no stray retries', async () => {
    receiver.failNext(3, 429, 'Too Many Requests');
    const chain = makeChain(receiver, { maxAttempts: 5 });
    const queue = new MemoryQueueProvider({ maxQueueSize: 100, batchSize: 1000, flushInterval: 60000 });
    for (let seq = 0; seq < 5; seq++) queue.enqueue(log(seq), formatter, [chain.breaker]);
    await queue.flush();
    await chain.breaker.flush();
    await queue.destroy();

    expect(receiver.deliveredSeqs).toEqual([0, 1, 2, 3, 4]);
    expect(receiver.requests).toBe(8);
    expect(chain.retryAttempts()).toBe(3);
    expect(chain.retryExhausted()).toBe(0);
    // Retry cleanup: nothing is left scheduled after the flush settles.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(receiver.requests).toBe(8);
  });

  it('connection failures retry and deliver after the receiver recovers', async () => {
    receiver.destroyNext(2);
    const chain = makeChain(receiver, { maxAttempts: 4 });
    const queue = new MemoryQueueProvider({ maxQueueSize: 100, batchSize: 1000, flushInterval: 60000 });
    for (let seq = 0; seq < 3; seq++) queue.enqueue(log(seq), formatter, [chain.breaker]);
    await queue.flush();
    await chain.breaker.flush();
    await queue.destroy();

    expect(receiver.deliveredSeqs).toEqual([0, 1, 2]);
    expect(receiver.requests).toBe(5);
    expect(chain.retryAttempts()).toBe(2);
  });

  it('503 outage opens the circuit breaker, flush rejects, and a probe closes it on recovery', async () => {
    receiver.failNext(100, 503, 'Service Unavailable');
    const chain = makeChain(receiver, { maxAttempts: 2, breakerThreshold: 2, breakerTimeout: 80 });
    const queue = new MemoryQueueProvider({ maxQueueSize: 100, batchSize: 1000, flushInterval: 60000 });
    // One record per flush. A transport failure ends that drain, so records
    // queued behind a failed record in the same snapshot are not attempted.
    queue.enqueue(log(0), formatter, [chain.breaker]);
    await expect(queue.flush()).rejects.toThrow('503');
    queue.enqueue(log(1), formatter, [chain.breaker]);
    await expect(queue.flush()).rejects.toThrow('503');
    // Two records exhaust retries (2 requests each) and trip the breaker.
    expect(receiver.requests).toBe(4);
    expect(receiver.deliveredSeqs).toEqual([]);
    expect(chain.retryExhausted()).toBe(2);
    expect(chain.breaker.getMetrics().currentState).toBe('open');

    queue.enqueue(log(3), formatter, [chain.breaker]);
    await expect(queue.flush()).rejects.toThrow('Circuit breaker is open');
    expect(receiver.requests).toBe(4);

    // Recovery: receiver healthy again, breaker timeout passes, probe closes it.
    receiver.failNext(0, 503, 'Service Unavailable');
    await new Promise((resolve) => setTimeout(resolve, 120));
    queue.enqueue(log(4), formatter, [chain.breaker]);
    await queue.flush();
    await chain.breaker.flush();
    await queue.destroy();

    expect(receiver.deliveredSeqs).toEqual([4]);
    expect(chain.breaker.getMetrics().currentState).toBe('closed');
  });

  it('flush, destroy, and close outcomes are observable in health and in outage', async () => {
    const chain = makeChain(receiver, { maxAttempts: 1 });
    const queue = new MemoryQueueProvider({ maxQueueSize: 100, batchSize: 1000, flushInterval: 60000 });
    for (let seq = 0; seq < 4; seq++) queue.enqueue(log(seq), formatter, [chain.breaker]);
    // destroy performs the final flush.
    await queue.destroy();
    expect(receiver.deliveredSeqs).toEqual([0, 1, 2, 3]);
    await chain.breaker.close();
    // Closing and destroying again settle without throwing.
    await chain.breaker.close();
    await queue.destroy();

    receiver.failNext(100, 503, 'Service Unavailable');
    const failingChain = makeChain(receiver, { maxAttempts: 1 });
    const failingQueue = new MemoryQueueProvider({
      maxQueueSize: 100,
      batchSize: 1000,
      flushInterval: 60000,
    });
    const requestsBefore = receiver.requests;
    for (let seq = 10; seq < 13; seq++) failingQueue.enqueue(log(seq), formatter, [failingChain.breaker]);
    await expect(failingQueue.destroy()).rejects.toThrow('503');
    // The first failure ends the drain. Records 11 and 12 were in the same
    // snapshot, so they are not attempted and do not arrive later.
    expect(receiver.requests).toBe(requestsBefore + 1);
    expect(receiver.deliveredSeqs).toEqual([0, 1, 2, 3]);

    // The same queue and chain deliver again once the receiver recovers.
    receiver.failNext(0, 503, 'Service Unavailable');
    failingQueue.enqueue(log(13), formatter, [failingChain.breaker]);
    await failingQueue.flush();
    await failingChain.breaker.close();
    await failingQueue.destroy();
    expect(receiver.deliveredSeqs).toEqual([0, 1, 2, 3, 13]);
  });

  it('soak: sustained enqueue reports offered and delivered throughput, high-water upper bound, and memory trend', async () => {
    const writes = envInt('ZARIO_BACKPRESSURE_WRITES', 200);
    const maxQueueSize = envInt('ZARIO_BACKPRESSURE_MAX_QUEUE', writes + 100);
    const batchSize = envInt('ZARIO_BACKPRESSURE_BATCH', 50);
    receiver.delayMs = envDelayMs('ZARIO_BACKPRESSURE_DELAY_MS', 1);

    const chain = makeChain(receiver);
    const queue = new MemoryQueueProvider({
      maxQueueSize,
      batchSize,
      flushInterval: 0,
      overflowStrategy: 'drop-oldest',
    });
    const heapBefore = process.memoryUsage().heapUsed;
    const rssBefore = process.memoryUsage().rss;
    const start = performance.now();
    let highWaterUpperBound = 0;
    for (let seq = 0; seq < writes; seq++) {
      queue.enqueue(log(seq), formatter, [chain.breaker]);
      // Pending plus in flight, sampled from harness accounting. The queue
      // exposes no size getter. Offered minus delivered also counts dropped
      // records, so on its own it overstates occupancy when drops happen.
      // Pending records are capped at maxQueueSize and one drain snapshot
      // of at most maxQueueSize can be in flight, so records held by the
      // queue never exceed twice the cap. The sample is the smaller of the
      // two figures: an upper bound on occupancy, not an exact size.
      highWaterUpperBound = Math.max(
        highWaterUpperBound,
        Math.min(seq + 1 - receiver.deliveredSeqs.length, 2 * maxQueueSize)
      );
      if (seq % 50 === 49) await new Promise((resolve) => setImmediate(resolve));
    }
    const heapAfterEnqueue = process.memoryUsage().heapUsed;
    await queue.flush();
    await chain.breaker.flush();
    const elapsedMs = performance.now() - start;
    await queue.destroy();

    // With the default cap above the offered load, nothing drops. A tighter
    // cap may drop records under drop-oldest; either way delivery stays
    // duplicate-free and never exceeds the offered count.
    if (maxQueueSize >= writes) {
      expect(receiver.deliveredSeqs.length).toBe(writes);
    }
    expect(receiver.deliveredSeqs.length).toBeLessThanOrEqual(writes);
    expect(new Set(receiver.deliveredSeqs).size).toBe(receiver.deliveredSeqs.length);
    // The upper bound never exceeds twice the queue cap, even when drops
    // push offered minus delivered far past it.
    expect(highWaterUpperBound).toBeLessThanOrEqual(2 * maxQueueSize);
    expect(highWaterUpperBound).toBeLessThanOrEqual(writes);
    console.log(
      `[backpressure] soak memory trend: heap before ${heapBefore}, ` +
      `after enqueue ${heapAfterEnqueue}, after flush ${process.memoryUsage().heapUsed} bytes`
    );
    reportMetrics('soak', {
      offered: writes,
      delivered: receiver.deliveredSeqs.length,
      elapsedMs,
      highWater: highWaterUpperBound,
      highWaterCaveat:
        'upper bound from offered minus delivered, includes dropped records, capped at twice the queue cap',
      heapDelta: process.memoryUsage().heapUsed - heapBefore,
      rssDelta: process.memoryUsage().rss - rssBefore,
    });
  }, envInt('ZARIO_BACKPRESSURE_TIMEOUT_MS', 60000));
});

describe('backpressure harness helpers (#94)', () => {
  it('reportMetrics stays finite when elapsed time is zero', () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try {
      reportMetrics('zero elapsed', {
        offered: 10,
        delivered: 10,
        elapsedMs: 0,
        highWater: 10,
        heapDelta: 0,
        rssDelta: 0,
      });
    } finally {
      console.log = original;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('Infinity');
    expect(lines[0]).not.toContain('NaN');
  });

  it('empty delay env value uses the default, like unset', () => {
    const name = 'ZARIO_BACKPRESSURE_DELAY_MS';
    const original = process.env[name];
    try {
      delete process.env[name];
      expect(envDelayMs(name, 1)).toBe(1);
      process.env[name] = '';
      expect(envDelayMs(name, 1)).toBe(1);
      process.env[name] = '   ';
      expect(envDelayMs(name, 1)).toBe(1);
      process.env[name] = '0';
      expect(envDelayMs(name, 1)).toBe(0);
      process.env[name] = '5';
      expect(envDelayMs(name, 1)).toBe(5);
      process.env[name] = 'abc';
      expect(envDelayMs(name, 1)).toBe(1);
    } finally {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
  });
});
