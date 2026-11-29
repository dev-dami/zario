import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { Logger, LoggerOptions, zario } from '../src/core/Logger';
import { OtlpTransport } from '../src/transports/OtlpTransport';
import { requestContext, withContext } from '../src/context/RequestContext';
import { HashChain, signCheckpoint, verifyChain } from '../src/utils/HashChain';
import type { Checkpoint } from '../src/utils/HashChain';
import { FileTransport } from '../src/transports/FileTransport';
import { LineEncryptor } from '../src/utils/FieldEncryptor';
import { main, parseRecord } from '../src/cli';

function capture(options: LoggerOptions = {}) {
  const lines: string[] = [];
  const logger = new Logger({
    async: false, json: true, timestamp: false, colorize: false,
    transports: [{ write(data, formatter) { lines.push(formatter.format(data)); } }],
    ...options,
  });
  return { logger, lines, last: () => JSON.parse(lines[lines.length - 1]!) };
}

describe('trace level', () => {
  test('trace is below debug, and keeps the numbers of the other levels', () => {
    const { logger, lines } = capture({ level: 'trace' });
    logger.trace('t');
    expect(JSON.parse(lines[0]!).level).toBe('trace');
    expect(zario({ level: 'debug' }).isLevelEnabled('trace')).toBe(false);
    expect(zario({ level: 'trace' }).isLevelEnabled('boring')).toBe(false);
    const custom = capture({ level: 'info', customLevels: { notice: 3.5 } });
    custom.logger.logWithLevel('notice', 'kept');
    expect(custom.lines).toHaveLength(1);
  });

  test('LOG_LEVEL=trace works', () => {
    process.env.LOG_LEVEL = 'trace';
    try { expect(zario().isLevelEnabled('trace')).toBe(true); } finally { delete process.env.LOG_LEVEL; }
  });
});

describe('request context', () => {
  test('every log inside withContext() gets its fields, also after await', async () => {
    const { logger, lines } = capture({ enrichers: [requestContext()] });
    await withContext({ requestId: 'r-1' }, async () => {
      logger.info('before');
      await new Promise((resolve) => setTimeout(resolve, 5));
      logger.info('after', { status: 200 });
    });
    logger.info('outside');
    expect(lines.map((line) => JSON.parse(line).requestId)).toEqual(['r-1', 'r-1', undefined]);
  });

  test('a call field wins over a context field, and fields can be picked', () => {
    const { logger, last } = capture({ enrichers: [requestContext(['requestId'])] });
    withContext({ requestId: 'ctx', userId: 'u' }, () => logger.info('m', { requestId: 'call' }));
    expect(last()).toEqual({ level: 'info', message: 'm', requestId: 'call' });
  });

  test('context fields are redacted too', () => {
    const { logger, lines } = capture({ enrichers: [requestContext()], redact: ['token'] });
    withContext({ token: 'S3CRET' }, () => logger.info('m'));
    expect(lines[0]).not.toContain('S3CRET');
  });
});

describe('OtlpTransport', () => {
  let server: http.Server;
  let url: string;
  let requests: Array<{ headers: http.IncomingHttpHeaders; body: any }>;
  let reply: (res: http.ServerResponse, count: number) => void;

  beforeEach(async () => {
    requests = [];
    reply = (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); };
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c)).on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString() : raw.toString();
        requests.push({ headers: req.headers, body: JSON.parse(text) });
        reply(res, requests.length);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/logs`;
  });
  afterEach(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

  test('sends the OTLP JSON shape, with severity, trace ids and exception fields', async () => {
    const logger = new Logger({ async: false, level: 'debug', transports: [new OtlpTransport({ url, serviceName: 'api', headers: { 'x-api-key': 'k' } })] });
    const error = new Error('boom');
    logger.warn('disk low', { free: 3, ratio: 0.5, ok: true, tags: ['a'], nested: { b: null }, trace_id: '0af7651916cd43dd8448eb211c80319c', span_id: 'b7ad6b7169203331' });
    logger.error('failed', error);
    await logger.close();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers['x-api-key']).toBe('k');
    const { resource, scopeLogs } = requests[0]!.body.resourceLogs[0];
    expect(resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'api' } });
    const [warn, failed] = scopeLogs[0].logRecords;
    expect(warn).toMatchObject({ severityNumber: 13, severityText: 'warn', body: { stringValue: 'disk low' }, traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' });
    expect(warn.timeUnixNano).toMatch(/^\d{19}$/);
    expect(warn.attributes).toEqual([
      { key: 'free', value: { intValue: '3' } }, { key: 'ratio', value: { doubleValue: 0.5 } }, { key: 'ok', value: { boolValue: true } },
      { key: 'tags', value: { arrayValue: { values: [{ stringValue: 'a' }] } } },
      { key: 'nested', value: { kvlistValue: { values: [{ key: 'b', value: {} }] } } },
    ]);
    expect(failed.severityNumber).toBe(17);
    expect(failed.attributes).toEqual(expect.arrayContaining([{ key: 'exception.type', value: { stringValue: 'Error' } }, { key: 'exception.message', value: { stringValue: 'boom' } }]));
  });

  test('reads the standard OTEL_ variables', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { OTEL_EXPORTER_OTLP_ENDPOINT: url.replace('/v1/logs', '/'), OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20t', OTEL_SERVICE_NAME: 'svc', OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=prod', OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip' });
    try {
      const transport = new OtlpTransport();
      const logger = new Logger({ async: false, transports: [transport] });
      logger.info('m');
      await logger.close();
    } finally { process.env = saved; }
    expect(requests[0]!.headers.authorization).toBe('Bearer t');
    expect(requests[0]!.headers['content-encoding']).toBe('gzip');
    expect(requests[0]!.body.resourceLogs[0].resource.attributes).toEqual(expect.arrayContaining([
      { key: 'service.name', value: { stringValue: 'svc' } }, { key: 'deployment.environment', value: { stringValue: 'prod' } },
    ]));
  });

  test('retries 503, then succeeds', async () => {
    reply = (res, count) => { res.writeHead(count < 3 ? 503 : 200, { 'Retry-After': '0' }); res.end('{}'); };
    const transport = new OtlpTransport({ url, maxRetries: 3 });
    transport.write({ level: 'info', message: 'm', timestamp: new Date() }, undefined as never);
    await transport.close();
    expect(requests).toHaveLength(3);
  });

  test('a 400 and a partial success fail flush(), without a retry', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    reply = (res) => { res.writeHead(400); res.end('bad'); };
    const transport = new OtlpTransport({ url });
    transport.write({ level: 'info', message: 'm', timestamp: new Date() }, undefined as never);
    await expect(transport.flush()).rejects.toThrow('400');
    reply = (res) => { res.writeHead(200); res.end('{"partialSuccess":{"rejectedLogRecords":"1","errorMessage":"too big"}}'); };
    transport.write({ level: 'info', message: 'm', timestamp: new Date() }, undefined as never);
    await expect(transport.flush()).rejects.toThrow('rejected 1 records: too big');
    expect(requests).toHaveLength(2);
    jest.restoreAllMocks();
  });

  test('batches by size', async () => {
    const transport = new OtlpTransport({ url, batchSize: 10 });
    for (let i = 0; i < 25; i++) transport.write({ level: 'info', message: `m${i}`, timestamp: new Date() }, undefined as never);
    await transport.close();
    expect(requests.map((r) => r.body.resourceLogs[0].scopeLogs[0].logRecords.length)).toEqual([10, 10, 5]);
  });
});

describe('signed checkpoints', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

  test('a checkpoint signed with Ed25519 verifies, and a forged one does not', () => {
    const checkpoints: Checkpoint[] = [];
    const chain = new HashChain({ checkpointInterval: 0, signingKey: privateKey, onCheckpoint: (c) => checkpoints.push(c) });
    const lines = [chain.chainLine('{"a":1}'), chain.chainLine('{"a":2}')];
    chain.close();
    expect(checkpoints[0]!.signature).toMatch(/^[\w-]{86}$/);
    expect(verifyChain(lines, { checkpoints, checkpointKey: publicKey }).ok).toBe(true);
    const forged = { ...checkpoints[0]!, seq: 5 };
    expect(verifyChain(lines, { checkpoints: [forged], checkpointKey: publicKey }).problems.map((p) => p.kind)).toEqual(['bad checkpoint']);
    expect(verifyChain(lines, { checkpoints: [{ ...checkpoints[0]!, signature: undefined }], checkpointKey: publicKey }).ok).toBe(false);
  });

  test('signCheckpoint signs a checkpoint that came from elsewhere', () => {
    const signed = signCheckpoint({ chainId: 'c', seq: 0, hash: 'h', time: 't' }, privateKey);
    expect(verifyChain([], { checkpoints: [signed], checkpointKey: publicKey }).problems.map((p) => p.kind)).toEqual(['truncated']);
  });

  test('only Ed25519 keys are accepted', () => {
    expect(() => new HashChain({ signingKey: crypto.generateKeyPairSync('x25519').privateKey })).toThrow('Ed25519');
  });
});

describe('zario CLI', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zario-cli-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const run = async (...argv: string[]) => { let out = ''; const code = await main(argv, (t) => { out += t; }); return { code, out }; };

  test('pretty reads Zario and Pino lines, and shows errors as stacks', async () => {
    const file = path.join(dir, 'a.log');
    fs.writeFileSync(file, [
      JSON.stringify({ level: 'error', message: 'failed', timestamp: '2026-01-02T03:04:05.000Z', err: { name: 'Error', message: 'boom', stack: 'Error: boom\n    at x' } }),
      JSON.stringify({ level: 30, time: 1767323045000, msg: 'from pino', id: 1 }),
      'not json',
    ].join('\n'));
    const { code, out } = await run('pretty', file);
    expect(code).toBe(0);
    expect(out).toMatch(/\[ERROR\] failed\n {4}Error: boom\n {8}at x/);
    expect(out).toMatch(/\[INFO\] from pino \{"id":1\}/);
    expect(out).toContain('not json');
  });

  test('parseRecord maps Pino levels', () => {
    expect(parseRecord('{"level":50,"msg":"x"}')?.level).toBe('error');
    expect(parseRecord('[1,2]')).toBeUndefined();
  });

  test('verify finds a change, and returns 1', async () => {
    const file = path.join(dir, 'audit.log');
    const logger = new Logger({ json: true, async: false, transports: [new FileTransport({ path: file, integrity: new HashChain() })] });
    logger.info('a'); logger.info('b');
    await logger.close();
    expect((await run('verify', file)).code).toBe(0);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"b"', '"c"'));
    const { code, out } = await run('verify', file);
    expect(code).toBe(1);
    expect(out).toMatch(/FAILED[\s\S]*modified at .*audit\.log:2/);
  });

  test('decrypt reads encrypted, chained lines', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    const keyFile = path.join(dir, 'log.key');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const file = path.join(dir, 'app.log');
    const logger = new Logger({ json: true, async: false, transports: [new FileTransport({ path: file, encryptor: new LineEncryptor({ key: publicKey }), integrity: new HashChain() })] });
    logger.info('secret message');
    await logger.close();
    const { code, out } = await run('decrypt', file, '--key', keyFile, '--pretty');
    expect(code).toBe(0);
    expect(out).toContain('[INFO] secret message');
    expect((await run('decrypt', file)).code).toBe(2);
  });

  test('help, and an unknown command', async () => {
    expect((await run('--help')).out).toContain('zario verify');
    expect((await run('nope')).code).toBe(2);
  });
});
