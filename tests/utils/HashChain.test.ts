import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HashChain, unchainLine, verifyChain, verifyChainFiles } from '../../src/utils/HashChain';
import type { Checkpoint } from '../../src/utils/HashChain';
import { LineEncryptor, decryptLine } from '../../src/utils/FieldEncryptor';
import { FileTransport } from '../../src/transports/FileTransport';
import { MemoryQueueProvider } from '../../src/core/LogQueue';
import { Logger } from '../../src/core/Logger';

const json = (i: number) => JSON.stringify({ level: 'info', message: `line ${i}`, n: i });
function chain(count: number, options: ConstructorParameters<typeof HashChain>[0] = {}, make = json) {
  const hashChain = new HashChain({ checkpointInterval: 0, ...options });
  return { lines: Array.from({ length: count }, (_, i) => hashChain.chainLine(make(i))), hashChain };
}
const kinds = (report: ReturnType<typeof verifyChain>) => report.problems.map((p) => `${p.kind}@${p.seq}`);

describe('chained lines', () => {
  test('a JSON line stays valid JSON, with a _chain member', () => {
    const { lines } = chain(2);
    const record = JSON.parse(lines[1]!);
    expect(record).toMatchObject({ message: 'line 1', _chain: { seq: 1 } });
    expect(record._chain.hash).toHaveLength(43);
  });

  test('a text line or an empty object can be chained', () => {
    const hashChain = new HashChain({ checkpointInterval: 0 });
    const text = hashChain.chainLine('[INFO] hello {"a":1}');
    expect(text).toMatch(/^\[INFO\] hello \{"a":1\} _chain=[\w-]+:0:[\w-]{43}$/);
    const empty = hashChain.chainLine('{}');
    expect(JSON.parse(empty)._chain.seq).toBe(1);
    expect(verifyChain([text, empty]).problems).toEqual([]);
  });

  test('unchainLine gives back the original line', () => {
    for (const original of [json(1), '{}', '[INFO] text', 'eyJhbGciOi.x.y.z.w']) {
      const chained = new HashChain({ checkpointInterval: 0 }).chainLine(original);
      expect(unchainLine(chained)?.line).toBe(original);
    }
  });

  test('a user field that looks like a chain does not confuse it', () => {
    const hashChain = new HashChain({ checkpointInterval: 0 });
    const lines = [hashChain.chainLine(JSON.stringify({ _chain: 'fake', m: 'x _chain=a:1:b' })), hashChain.chainLine('text _chain=a:0:' + 'x'.repeat(43))];
    expect(verifyChain(lines).ok).toBe(true);
  });
});

describe('verifyChain finds', () => {
  test('nothing in an intact chain', () => {
    const report = verifyChain(chain(50).lines);
    expect(report).toMatchObject({ ok: true, lines: 50, problems: [] });
    expect(report.chains).toEqual([expect.objectContaining({ first: 0, last: 49, lines: 50 })]);
  });

  test('a changed line, and only that line', () => {
    const { lines } = chain(10);
    lines[4] = lines[4]!.replace('line 4', 'line X');
    expect(kinds(verifyChain(lines))).toEqual(['modified@4']);
  });

  test('a removed line', () => {
    const { lines } = chain(10);
    lines.splice(6, 1);
    const report = verifyChain(lines);
    expect(report.ok).toBe(false);
    expect(kinds(report)).toEqual(['gap@6', 'unverified@7']);
  });

  test('an added line without chain fields', () => {
    const { lines } = chain(5);
    lines.splice(2, 0, json(99));
    expect(kinds(verifyChain(lines))).toEqual(['unchained@undefined']);
  });

  test('a forged line that copies the fields of another line', () => {
    const { lines } = chain(5);
    lines.splice(3, 0, lines[2]!.replace('line 2', 'forged'));
    expect(kinds(verifyChain(lines))).toEqual(expect.arrayContaining(['duplicate@2']));
  });

  test('lines in another order are fine: the chain follows seq', () => {
    const { lines } = chain(10);
    expect(verifyChain([...lines].reverse()).ok).toBe(true);
  });

  test('lines cut from the end, with a checkpoint', () => {
    const checkpoints: Checkpoint[] = [];
    const { lines, hashChain } = chain(20, { onCheckpoint: (c) => checkpoints.push(c), checkpointEvery: 10 });
    hashChain.close();
    expect(checkpoints.map((c) => c.seq)).toEqual([0, 9, 19]);
    expect(verifyChain(lines.slice(0, 15)).ok).toBe(true);
    expect(kinds(verifyChain(lines.slice(0, 15), { checkpoints }))).toEqual(['truncated@19']);
  });

  test('a rewritten chain: the checkpoint catches it without a key, the key catches it alone', () => {
    const checkpoints: Checkpoint[] = [];
    const key = crypto.randomBytes(32);
    const original = chain(5, { key, onCheckpoint: (c) => checkpoints.push(c) });
    original.hashChain.close();
    // The attacker builds a new chain with the same id, and has no key.
    const forged = new HashChain({ checkpointInterval: 0 });
    Object.defineProperty(forged, 'chainId', { value: original.hashChain.chainId });
    const rewritten = Array.from({ length: 5 }, (_, i) => forged.chainLine(json(i).replace('line', 'fake')));
    expect(verifyChain(rewritten).ok).toBe(true);
    expect(kinds(verifyChain(rewritten, { checkpoints }))).toEqual(['checkpoint mismatch@0', 'checkpoint mismatch@4']);
    expect(verifyChain(rewritten, { key }).problems.filter((p) => p.kind === 'modified')).toHaveLength(5);
    expect(verifyChain(original.lines, { key, checkpoints }).ok).toBe(true);
  });

  test('a chain that starts after its first line cannot be checked without a checkpoint', () => {
    const report = verifyChain(chain(10).lines.slice(4));
    expect(report.ok).toBe(false);
    expect(report.verified).toBe(0);
    expect(kinds(report)[0]).toBe('unverified@4');
  });

  test('a short key is refused', () => {
    expect(() => new HashChain({ key: 'short' })).toThrow('16 bytes');
  });
});

describe('FileTransport with integrity', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zario-chain-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const files = () => fs.readdirSync(dir).map((name) => path.join(dir, name)).sort();

  test('a chain survives rotation and gzip, sync and async writes, and two files with two chains', async () => {
    const checkpoints: Checkpoint[] = [];
    const file = path.join(dir, 'app.log');
    const shared = new FileTransport({ path: file, maxSize: 2000, maxFiles: 100, compression: 'gzip', integrity: new HashChain({ onCheckpoint: (c) => checkpoints.push(c) }) });
    const other = new FileTransport({ path: path.join(dir, 'other.log'), maxSize: 2000, maxFiles: 100, compression: 'gzip', integrity: new HashChain({ onCheckpoint: (c) => checkpoints.push(c) }) });
    // One transport for each file: a sync logger and an async logger share it.
    const a = new Logger({ json: true, async: false, transports: [shared, other] });
    const b = new Logger({ json: true, async: true, queueProvider: new MemoryQueueProvider(), transports: [shared] });
    for (let i = 0; i < 150; i++) { a.info(`a ${i}`); b.info(`b ${i}`); }
    await a.close();
    await b.close();
    expect(files().some((name) => name.endsWith('.gz'))).toBe(true);
    const report = await verifyChainFiles(files(), { checkpoints });
    expect(report.problems).toEqual([]);
    expect(report.chains).toHaveLength(2);
    expect(report.lines).toBe(450);
  });

  test('encrypted lines are verified without the decryption key, and still decrypt', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    const file = path.join(dir, 'app.log');
    const logger = new Logger({ json: true, async: false, transports: [new FileTransport({ path: file, encryptor: new LineEncryptor({ key: publicKey }), integrity: new HashChain() })] });
    logger.info('secret');
    await logger.close();
    expect((await verifyChainFiles([file])).ok).toBe(true);
    const [line] = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(JSON.parse(decryptLine(line!, privateKey)).message).toBe('secret');
  });

  test('a change to a file on disk is found', async () => {
    const file = path.join(dir, 'app.log');
    const logger = new Logger({ json: true, async: false, transports: [new FileTransport({ path: file, integrity: new HashChain() })] });
    for (let i = 0; i < 5; i++) logger.info(`entry ${i}`, { amount: 10 });
    await logger.close();
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines[2] = lines[2]!.replace('"amount":10', '"amount":99');
    fs.writeFileSync(file, lines.join('\n'));
    const report = await verifyChainFiles([file]);
    expect(report.ok).toBe(false);
    expect(report.problems[0]).toMatchObject({ kind: 'modified', seq: 2, where: `${file}:3` });
  });
});

describe('attacks from the security review', () => {
  const key = crypto.randomBytes(32);
  const setup = (count = 30) => {
    const checkpoints: Checkpoint[] = [];
    const hashChain = new HashChain({ key, checkpointInterval: 0, checkpointEvery: 10, onCheckpoint: (c) => checkpoints.push(c) });
    const lines = Array.from({ length: count }, (_, i) => hashChain.chainLine(json(i)));
    hashChain.close();
    return { lines, checkpoints };
  };

  test('1000 fake chains in front do not hide a real change', () => {
    const { lines, checkpoints } = setup();
    lines[5] = lines[5]!.replace('line 5', 'line X');
    const fakes = Array.from({ length: 1000 }, (_, i) => `x _chain=f${i}:1:${'A'.repeat(43)}`);
    const report = verifyChain([...fakes, ...lines], { key, checkpoints });
    expect(report.ok).toBe(false);
    expect(report.problems.some((p) => p.kind === 'modified')).toBe(true);
  });

  test('a forged line under a new chain id is not accepted', () => {
    const { lines, checkpoints } = setup();
    const forged = `{"message":"refund approved by admin","_chain":{"id":"evil","seq":7,"hash":"${'A'.repeat(43)}"}}`;
    expect(verifyChain([...lines, forged], { key, checkpoints }).ok).toBe(false);
    expect(verifyChain([...lines, forged], { key }).ok).toBe(false);
  });

  test('the first surviving line after rotation cannot be changed unseen', () => {
    const { lines, checkpoints } = setup();
    const tail = lines.slice(15);
    tail[0] = tail[0]!.replace('"n":15', '"n":99999');
    expect(verifyChain(tail, { key, checkpoints }).ok).toBe(false);
    expect(verifyChain(tail, { key }).ok).toBe(false);
  });

  test('a tail that a checkpoint vouches for verifies', () => {
    const { lines, checkpoints } = setup();
    // The checkpoint at seq 9 gives the hash that line 10 needs.
    expect(verifyChain(lines.slice(10), { key, checkpoints }).ok).toBe(true);
  });

  test('lines removed from the head, checkpointed lines included, are found', () => {
    const { lines, checkpoints } = setup();
    expect(verifyChain(lines.slice(15), { key, checkpoints }).problems.some((p) => p.kind === 'gap' || p.kind === 'unverified')).toBe(true);
    expect(verifyChain(lines.slice(15), { key, checkpoints }).ok).toBe(false);
  });

  test('a byte change in the chain fields is found', () => {
    const { lines } = setup(3);
    expect(verifyChain([lines[0]!, lines[1]!.replace(',"_chain"', '"_chain"'), lines[2]!], { key }).ok).toBe(false);
    expect(verifyChain([lines[0]!, lines[1]!.replace('"seq":1,', '"seq":01,'), lines[2]!], { key }).ok).toBe(false);
  });

  test('many checkpoints do not make verification slow', () => {
    const hashChain = new HashChain({ checkpointInterval: 0, checkpointEvery: 10, onCheckpoint: (c) => checkpoints.push(c) });
    const checkpoints: Checkpoint[] = [];
    const lines = Array.from({ length: 40000 }, (_, i) => hashChain.chainLine(json(i)));
    const start = Date.now();
    expect(verifyChain(lines, { checkpoints }).ok).toBe(true);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
