# Tamper-evident logs

A hash chain links each line of a log file to the line before it. If someone
changes, removes or adds a line, the chain breaks, and `verifyChainFiles()` says
where. Use it for audit logs, security events and anything you may have to show
someone later.

```ts
import { zario } from "zario";
import { FileTransport } from "zario/transports";
import { HashChain } from "zario/integrity";

const log = zario({
  json: true,
  transports: [
    new FileTransport({
      path: "./logs/audit.log",
      integrity: new HashChain({
        key: process.env.LOG_CHAIN_KEY,              // optional, see below
        onCheckpoint: (checkpoint) => anchors.info("log checkpoint", checkpoint),
      }),
    }),
  ],
});

log.info("refund approved", { orderId: 42, amount: 90 });
// {"level":"info","message":"refund approved",...,"_chain":{"id":"k2Jx9","seq":0,"hash":"Qm7..."}}
```

JSON lines stay valid JSON, with a `_chain` member at the end. Text lines and
encrypted lines get a ` _chain=<id>:<seq>:<hash>` suffix.

## Verify

```ts
import { verifyChainFiles } from "zario/integrity";

const report = await verifyChainFiles(
  ["logs/audit.log.1795600000000.gz", "logs/audit.log"],   // oldest first
  { key: process.env.LOG_CHAIN_KEY, checkpoints },
);

if (!report.ok) console.error(report.problems);
// [{ kind: "modified", seq: 2, where: "logs/audit.log:3", detail: "the line or its hash was changed" }]
```

Rotated `.gz` and `.deflate` files are read too, and the files are streamed.
`verifyChain(lines)` checks lines that you already have.

A line counts only when it can be checked from a trusted start: the first line of
its chain, or a checkpoint. `report.ok` is true only when every line counts.

| Problem | Meaning |
|---|---|
| `modified` | The line or its hash was changed, or the key is wrong |
| `gap` | Lines were removed |
| `duplicate` | Two lines have the same position |
| `unchained` | A line has no valid chain fields, so it was added or changed |
| `unverified` | The line before is unknown, so this line cannot be checked. Keep checkpoints to check a tail after rotation |
| `unknown chain` | Checkpoints were given, but none names this chain, so its lines may be forged |
| `truncated` | A checkpoint names a line that is not there: lines were cut from the end |
| `checkpoint mismatch` | The chain does not match a checkpoint: it was rewritten |
| `bad checkpoint` | With `checkpointKey`, a checkpoint without a valid signature. It is not used |
| `late start` | The chain starts after its first line, and a checkpoint vouches for it. Normal after rotation. `ok` stays true |

The list keeps at most 100 problems of each kind. `problemCount` counts all of them,
and `ok` uses all of them.

## What it can prove

A chain alone catches changes **inside** the file. Two things need more:

1. **Lines cut from the end.** A shorter chain is still a valid chain. A
   checkpoint stored elsewhere names the last line, so the cut shows.
2. **The whole file rewritten.** Without a key, anyone can build a new valid chain.
   With a `key` (HMAC-SHA256), a rewrite needs the key. With checkpoints, a
   rewrite does not match them.

| Attacker can | Chain | + key | + checkpoints elsewhere |
|---|---|---|---|
| Edit the log files only (backup, log store, shipper) | change, remove, add | + rewrite | + cut |
| Run code as your app on the server | change, remove, add | — | + rewrite, cut, up to the last checkpoint |

Someone who controls the server can read the key, and can change lines written
after the last checkpoint. So send checkpoints often, to a place that the server
can write to but not change: another logging service, a syslog server, or storage
with object lock.

## Checkpoints

`onCheckpoint` gets `{ chainId, seq, hash, time }` at the first line of a chain,
every `checkpointEvery` lines (default 1,000), every `checkpointInterval` ms
(default 60,000), and when the logger closes. Keep them, and pass them to the verifier.

With checkpoints, the verifier also:

- refuses a chain that no checkpoint names. The first checkpoint names each new chain.
- checks a tail after rotation: the checkpoint before the first remaining line gives its start.

Rotation and deletion look the same. If someone removes lines up to exactly a
checkpoint, that looks like rotation. Keep `maxFiles` high enough for the time you must keep logs.

### Signed checkpoints

With `signingKey` (Ed25519), each checkpoint has a signature, so it can be stored
anywhere, also where others can write. Verify with `checkpointKey`:

```ts
const chain = new HashChain({ signingKey: readFileSync("chain.key", "utf8"), onCheckpoint: store });
await verifyChainFiles(files, { checkpoints, checkpointKey: readFileSync("chain.pub", "utf8") });
```

Make the key pair with `openssl genpkey -algorithm ed25519 -out chain.key` and
`openssl pkey -in chain.key -pubout -out chain.pub`. The server that signs holds the
private key, so a signature shows that a checkpoint came from one of your servers. It
does not stop that server from signing a checkpoint for a rewritten chain.

### From the command line

```bash
LOG_CHAIN_KEY=... npx zario verify --key-env LOG_CHAIN_KEY --checkpoints checkpoints.jsonl logs/audit.log.*.gz logs/audit.log
```

## With encryption

Encryption runs first, then the chain. So you can verify a file without the
decryption key, and `decryptLine()` still reads each line.

```ts
new FileTransport({
  path: "./logs/audit.log",
  encryptor: new LineEncryptor({ key: process.env.LOG_PUBLIC_KEY! }),
  integrity: new HashChain({ key: process.env.LOG_CHAIN_KEY }),
});
```

## Details

- Each line: `hash = SHA-256("zario-chain:v1" \n chainId \n seq \n previousHash \n SHA-256(line))`, or HMAC-SHA256 with the key. The first previous hash is 32 zero bytes.
- The chain fields have one exact spelling. Any other spelling is a change.
- Each process starts a new chain with a random id, so restarts are fine.
- Use one `FileTransport` for each file. Two transports or two processes that rotate the same file can lose lines, with or without a chain.
- Async writes can reach the file out of order. The verifier follows `seq`, not the line order.
- A key must have at least 16 bytes. Use 32 random bytes: `openssl rand -base64 32`.
- The verifier streams files and keeps about 150 bytes for each line.
- Cost on a laptop: about 140,000 to 330,000 lines/s, and 92 more characters for each line.

## Limits

- `integrity` covers `FileTransport`. Syslog, HTTP and other transports are not chained.
- This is not a digital signature. It does not prove who wrote a line, and it is not RFC 5848 (signed syslog).
- A chain shows that the file changed. It does not stop the change, and it does not restore the lost lines.

[Encryption](./encryption.md) | [Safety](./safety.md) | [Transports](./transports.md)
