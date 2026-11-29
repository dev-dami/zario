import { KeyObject, createHash, createHmac, createPrivateKey, createPublicKey, createSecretKey, randomBytes, sign, verify } from "crypto";
import { createReadStream } from "fs";
import { createInterface } from "readline";
import { createGunzip, createInflate } from "zlib";

/** A point of a chain, to store where the server cannot change it. */
export interface Checkpoint {
  chainId: string;
  seq: number;
  hash: string;
  time: string;
  /** Ed25519 signature, when the chain has a signingKey. */
  signature?: string | undefined;
}

export interface HashChainOptions {
  /** A secret for HMAC-SHA256. Without it, anyone can compute the hashes, and only checkpoints catch a rewrite. */
  key?: Uint8Array | string;
  /** Called with a checkpoint at the first line, every `checkpointEvery` lines, every `checkpointInterval` ms, and on close. */
  onCheckpoint?: (checkpoint: Checkpoint) => void;
  /** Ed25519 private key that signs each checkpoint, so that checkpoints can be stored anywhere. */
  signingKey?: KeyObject | string;
  /** Default: `1000` lines */
  checkpointEvery?: number;
  /** Default: `60000` ms. `0` turns the timer off. */
  checkpointInterval?: number;
}

export type ChainProblemKind =
  | "modified" | "gap" | "duplicate" | "unchained" | "unverified" | "unknown chain"
  | "truncated" | "checkpoint mismatch" | "bad checkpoint" | "late start";

export interface ChainProblem {
  kind: ChainProblemKind;
  /** File and line number, for a problem at a line. */
  where?: string;
  chainId?: string;
  seq?: number;
  detail: string;
}

export interface ChainReport {
  /** True only when every line was checked from a trusted start, and nothing was changed, removed or added. */
  ok: boolean;
  lines: number;
  /** Lines that were checked from the start of their chain, or from a checkpoint. */
  verified: number;
  chains: Array<{ chainId: string; first: number; last: number; lines: number }>;
  /** At most 100 of each kind. `problemCount` counts all of them. */
  problems: ChainProblem[];
  problemCount: number;
}

const ZERO = Buffer.alloc(32).toString("base64url");
// Strict, so that each chained line has exactly one spelling.
const JSON_SUFFIX = /(,?)"_chain":\{"id":"([\w-]{1,64})","seq":(0|[1-9]\d{0,15}),"hash":"([\w-]{43})"\}\}$/;
const TEXT_SUFFIX = / _chain=([\w-]{1,64}):(0|[1-9]\d{0,15}):([\w-]{43})$/;
const MAX_PER_KIND = 100;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("base64url");

// The line enters as its SHA-256, so the verifier keeps 43 characters per line, not the line.
function digest(key: KeyObject | undefined, chainId: string, seq: number, previous: string, payloadHash: string): string {
  const input = `zario-chain:v1\n${chainId}\n${seq}\n${previous}\n${payloadHash}`;
  return (key ? createHmac("sha256", key) : createHash("sha256")).update(input, "utf8").digest("base64url");
}

// Node sets up an HMAC from a KeyObject about ten times faster than from a Buffer.
function toKey(key: Uint8Array | string | undefined): KeyObject | undefined {
  if (key === undefined) return undefined;
  const bytes = Buffer.from(key as Uint8Array);
  if (bytes.length < 16) throw new Error("HashChain: the key must have at least 16 bytes");
  return createSecretKey(bytes);
}

function ed25519(key: KeyObject | string, type: "private" | "public"): KeyObject {
  const object = typeof key === "string" ? (type === "private" ? createPrivateKey(key) : createPublicKey(key)) : key;
  if (object.asymmetricKeyType !== "ed25519") throw new Error("HashChain: a checkpoint key must be Ed25519");
  return object;
}

const signed = (c: Checkpoint): Buffer => Buffer.from(`zario-checkpoint:v1\n${c.chainId}\n${c.seq}\n${c.hash}\n${c.time}`, "utf8");

/** Sign a checkpoint with an Ed25519 private key. */
export function signCheckpoint(checkpoint: Checkpoint, key: KeyObject | string): Checkpoint {
  const { signature: _old, ...rest } = checkpoint;
  return { ...rest, signature: sign(null, signed(rest), ed25519(key, "private")).toString("base64url") };
}

function checkSignature(checkpoint: Checkpoint, key: KeyObject): boolean {
  if (typeof checkpoint.signature !== "string") return false;
  try {
    return verify(null, signed(checkpoint), key, Buffer.from(checkpoint.signature, "base64url"));
  } catch {
    return false;
  }
}

/**
 * Links each line to the line before it with SHA-256, or HMAC-SHA256 with a key. A change, a
 * removal or an insertion breaks the chain. Each process starts a new chain with a random id.
 */
export class HashChain {
  readonly chainId = randomBytes(9).toString("base64url");
  private readonly key: KeyObject | undefined;
  private readonly onCheckpoint: ((checkpoint: Checkpoint) => void) | undefined;
  private readonly signingKey: KeyObject | undefined;
  private readonly every: number;
  private readonly timer: ReturnType<typeof setInterval> | undefined;
  private seq = 0;
  private previous = ZERO;
  private checkpointed = -1;

  constructor(options: HashChainOptions = {}) {
    this.key = toKey(options.key);
    this.onCheckpoint = options.onCheckpoint;
    this.signingKey = options.signingKey === undefined ? undefined : ed25519(options.signingKey, "private");
    this.every = options.checkpointEvery ?? 1000;
    const interval = options.checkpointInterval ?? 60_000;
    if (this.onCheckpoint && interval > 0) {
      this.timer = setInterval(() => this.checkpoint(), interval);
      this.timer.unref?.();
    }
  }

  /** Add the chain fields to one line. JSON lines get a `_chain` member, other lines a ` _chain=` suffix. */
  chainLine(line: string): string {
    const seq = this.seq++;
    const hash = digest(this.key, this.chainId, seq, this.previous, sha256(line));
    this.previous = hash;
    const chained = line.endsWith("}") && line.startsWith("{")
      ? `${line.slice(0, -1)}${line === "{}" ? "" : ","}"_chain":{"id":"${this.chainId}","seq":${seq},"hash":"${hash}"}}`
      : `${line} _chain=${this.chainId}:${seq}:${hash}`;
    // The first checkpoint names the new chain, so that a verifier knows its id is real.
    if (this.onCheckpoint && (seq === 0 || (seq + 1) % this.every === 0)) this.checkpoint();
    return chained;
  }

  /** The newest point of the chain. It also goes to onCheckpoint, if it is new. */
  checkpoint(): Checkpoint | undefined {
    if (this.seq === 0) return undefined;
    let checkpoint: Checkpoint = { chainId: this.chainId, seq: this.seq - 1, hash: this.previous, time: new Date().toISOString() };
    if (this.signingKey) checkpoint = signCheckpoint(checkpoint, this.signingKey);
    if (this.onCheckpoint && checkpoint.seq !== this.checkpointed) {
      this.checkpointed = checkpoint.seq;
      try {
        this.onCheckpoint(checkpoint);
      } catch (error) {
        console.error("HashChain: onCheckpoint failed:", error);
      }
    }
    return checkpoint;
  }

  /** Send the last checkpoint and stop the timer. */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.checkpoint();
  }
}

/** Split a chained line into the original line and its chain fields. */
export function unchainLine(line: string): { line: string; chainId: string; seq: number; hash: string } | undefined {
  const json = JSON_SUFFIX.exec(line);
  if (json && line.startsWith("{")) {
    const before = line.slice(0, json.index);
    // A comma, unless the original line was "{}".
    if ((before === "{") === (json[1] === ",")) return undefined;
    return { line: before + "}", chainId: json[2]!, seq: Number(json[3]), hash: json[4]! };
  }
  const text = TEXT_SUFFIX.exec(line);
  return text ? { line: line.slice(0, text.index), chainId: text[1]!, seq: Number(text[2]), hash: text[3]! } : undefined;
}

export interface VerifyOptions {
  /** The HMAC key, if the chain used one. */
  key?: Uint8Array | string;
  /**
   * Checkpoints from a store that the log server cannot change. With them, a chain that no checkpoint
   * names is refused, lines cut from the end are found, and a tail after rotation can be checked.
   */
  checkpoints?: Checkpoint[];
  /** Ed25519 public key. With it, only checkpoints with a valid signature count. */
  checkpointKey?: KeyObject | string;
}

/** Check chained lines. Lines of several chains can be mixed, and in any order. */
export function verifyChain(lines: Iterable<string | { line: string; where: string }>, options: VerifyOptions = {}): ChainReport {
  const verifier = new Verifier(options);
  for (const entry of lines) {
    if (typeof entry === "string") verifier.add(entry, "");
    else verifier.add(entry.line, entry.where);
  }
  return verifier.report();
}

/**
 * Check chained log files, in the order given (oldest first). Rotated `.gz` and `.deflate` files are read too.
 * The files are streamed, and the verifier keeps about 150 bytes for each line.
 */
export async function verifyChainFiles(paths: string[], options: VerifyOptions = {}): Promise<ChainReport> {
  const verifier = new Verifier(options);
  for (const path of paths) {
    const raw = createReadStream(path);
    const input = path.endsWith(".gz") ? raw.pipe(createGunzip()) : path.endsWith(".deflate") ? raw.pipe(createInflate()) : raw;
    let number = 0;
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      number++;
      verifier.add(line, `${path}:${number}`);
    }
  }
  return verifier.report();
}

interface Entry { seq: number; hash: string; payloadHash: string; where: string }

class Verifier {
  private readonly key: KeyObject | undefined;
  private readonly checkpointKey: KeyObject | undefined;
  private readonly checkpoints: Checkpoint[];
  private readonly chains = new Map<string, Entry[]>();
  private readonly problems: ChainProblem[] = [];
  private readonly perKind = new Map<ChainProblemKind, number>();
  private problemCount = 0;
  private failures = 0;
  private verified = 0;
  private lines = 0;

  constructor(options: VerifyOptions) {
    this.key = toKey(options.key);
    this.checkpointKey = options.checkpointKey === undefined ? undefined : ed25519(options.checkpointKey, "public");
    this.checkpoints = options.checkpoints ?? [];
  }

  add(line: string, where: string): void {
    this.lines++;
    const parts = unchainLine(line);
    if (!parts) return this.problem({ kind: "unchained", where, detail: "the line has no valid chain fields, so it was added or changed" });
    let entries = this.chains.get(parts.chainId);
    if (!entries) this.chains.set(parts.chainId, entries = []);
    entries.push({ seq: parts.seq, hash: parts.hash, payloadHash: sha256(parts.line), where });
  }

  report(): ChainReport {
    // Trusted hashes: from checkpoints with a valid signature, if a key is given.
    const trusted = new Map<string, Map<number, Checkpoint>>();
    for (const checkpoint of this.checkpoints) {
      if (this.checkpointKey && !checkSignature(checkpoint, this.checkpointKey)) {
        this.problem({ kind: "bad checkpoint", chainId: checkpoint.chainId, seq: checkpoint.seq, detail: "the checkpoint has no valid signature, so it is not used" });
        continue;
      }
      let bySeq = trusted.get(checkpoint.chainId);
      if (!bySeq) trusted.set(checkpoint.chainId, bySeq = new Map());
      bySeq.set(checkpoint.seq, checkpoint);
    }
    const haveCheckpoints = trusted.size > 0;

    const chains: ChainReport["chains"] = [];
    for (const [chainId, entries] of this.chains) {
      // Async writes can reach the file out of order. The order of seq is the order of the chain.
      entries.sort((a, b) => a.seq - b.seq);
      const anchors = trusted.get(chainId);
      if (haveCheckpoints && !anchors) {
        this.problem({ kind: "unknown chain", chainId, where: entries[0]!.where, detail: `no checkpoint names this chain, so its ${entries.length} line(s) may be forged` });
      }
      const first = entries[0]!;
      let previous: Entry | undefined;
      // Whether every line so far was checked from a trusted start.
      let intact = true;
      // The hash of the line before, when it is known from the chain itself or from a checkpoint.
      let trustedPrevious: string | undefined = first.seq === 0 ? ZERO : anchors?.get(first.seq - 1)?.hash;
      intact = trustedPrevious !== undefined;
      if (first.seq !== 0 && trustedPrevious !== undefined) {
        this.problem({ kind: "late start", chainId, seq: first.seq, where: first.where, detail: `the chain starts at line ${first.seq}: older lines were rotated away` });
      }
      for (const entry of entries) {
        if (previous && entry.seq === previous.seq) {
          this.problem({ kind: "duplicate", chainId, seq: entry.seq, where: entry.where, detail: "two lines have the same seq" });
          continue;
        }
        if (previous && entry.seq !== previous.seq + 1) {
          this.problem({ kind: "gap", chainId, seq: previous.seq + 1, where: entry.where, detail: `${entry.seq - previous.seq - 1} line(s) before this line were removed` });
          trustedPrevious = anchors?.get(entry.seq - 1)?.hash;
          intact = trustedPrevious !== undefined;
        }
        const anchor = anchors?.get(entry.seq);
        if (anchor && anchor.hash !== entry.hash) {
          this.problem({ kind: "checkpoint mismatch", chainId, seq: entry.seq, where: entry.where, detail: "the line does not match its checkpoint: the chain was rewritten" });
        }
        if (trustedPrevious === undefined) {
          intact = false;
          this.problem({ kind: "unverified", chainId, seq: entry.seq, where: entry.where, detail: "the line before is unknown, so this line cannot be checked. Keep checkpoints to check a tail after rotation" });
        } else if (digest(this.key, chainId, entry.seq, trustedPrevious, entry.payloadHash) !== entry.hash) {
          this.problem({ kind: "modified", chainId, seq: entry.seq, where: entry.where, detail: this.key ? "the line or its hash was changed, or the key is wrong" : "the line or its hash was changed" });
        } else if (intact) {
          this.verified++;
        }
        // The failure is counted, so go on from the stored hash: one changed line gives one problem.
        // A checkpoint that names this line makes the chain trusted again.
        if (anchor && anchor.hash === entry.hash) intact = true;
        trustedPrevious = entry.hash;
        previous = entry;
      }
      const last = previous!.seq;
      for (const anchor of anchors?.values() ?? []) {
        if (anchor.seq > last) {
          this.problem({ kind: "truncated", chainId, seq: anchor.seq, detail: `a checkpoint names line ${anchor.seq}, but the chain ends at ${last}: lines were cut from the end` });
          break;
        }
      }
      chains.push({ chainId, first: first.seq, last, lines: entries.length });
    }
    // A checkpointed chain that has no line in these files.
    for (const [chainId, anchors] of trusted) {
      if (!this.chains.has(chainId)) {
        this.problem({ kind: "truncated", chainId, seq: Math.max(...anchors.keys()), detail: "a checkpoint names a chain that has no line in these files" });
      }
    }
    return { ok: this.failures === 0, lines: this.lines, verified: this.verified, chains, problems: this.problems, problemCount: this.problemCount };
  }

  private problem(problem: ChainProblem): void {
    // The cap limits the list only. ok counts every problem, so a flood cannot hide one.
    this.problemCount++;
    if (problem.kind !== "late start") this.failures++;
    // A cap for each kind, so that many problems of one kind cannot push another kind out of the list.
    const seen = this.perKind.get(problem.kind) ?? 0;
    this.perKind.set(problem.kind, seen + 1);
    if (seen < MAX_PER_KIND) this.problems.push(problem);
  }
}
