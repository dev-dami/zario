# Migrating to 1.0

This guide describes the changes from 0.9.0 to 1.x. The [changelog](../CHANGELOG.md) lists them
under 1.0.1. Version 1.0.0 has a tag, but it was not published to npm.

Every "after" example below is run by `tests/migration-1.0.test.ts`, and the removed options
are checked by the type tests in `tests/types/logger.ts`.

## Root imports

The root `zario` import is now a small core: `zario`, `Logger`, `ConsoleTransport` and types.
The quickest way to keep using everything else is to change the import:

```diff
- import { Logger, FileTransport } from "zario";
+ import { Logger, FileTransport } from "zario/full";
```

`zario/full` brings back the 0.x exports and default wiring, but it is not a drop-in copy of
0.9. Read [What `zario/full` does not restore](#what-zariofull-does-not-restore) before you rely
on it.

To get the smaller bundle, import each part from its own entry point:

| You use | Import from |
|---|---|
| `zario`, `Logger`, `ConsoleTransport` | `zario` |
| `FileTransport`, `HttpTransport`, `RetryTransport`, `CircuitBreakerTransport`, `DeadLetterQueue`, `SyslogTransport`, `WebSocketTransport`, `ElasticsearchTransport` | `zario/transports` |
| `FieldEncryptor`, `decryptField` | `zario/encryption` |
| `MemoryQueueProvider` | `zario/queue` |
| `HashChain`, `verifyChainFiles` | `zario/integrity` |
| `LevelFilter` and the other filters | `zario/filters` |
| `BatchAggregator` and the other aggregators | `zario/aggregation` |
| `MetadataEnricher`, `LogEnrichmentPipeline` | `zario/structured` |
| `RequestContext` | `zario/context` |
| OpenTelemetry providers | `zario/otel` |
| `Timer`, `Redactor` | `zario/full` |

`zario/logger` still works. It exports `Logger` and `zario`, but not `ConsoleTransport`.

## Default output

Before (0.9), `new Logger()` in production also wrote to `./logs/app.log`, asynchronously:

```ts
import { Logger } from "zario";

const logger = new Logger(); // NODE_ENV=production: console + ./logs/app.log, async
```

After, the root import writes to the console only, synchronously, in every environment. Add the
file output yourself when you need it:

```ts
import { ConsoleTransport, Logger } from "zario";
import { FileTransport } from "zario/transports";

const logger = new Logger({
  transports: [new ConsoleTransport(), new FileTransport({ path: "./logs/app.log" })],
});
```

`zario/full` keeps the 0.9 default of console plus `./logs/app.log`, asynchronously, in
production.

## Async logging needs a queue

Before:

```ts
const logger = new Logger({ async: true });
```

After, with the root import, this throws `Async mode needs a queueProvider, or import from
'zario/full'`. Pass a queue provider:

```ts
import { Logger } from "zario";
import { MemoryQueueProvider } from "zario/queue";

const logger = new Logger({ async: true, queueProvider: new MemoryQueueProvider() });
// ...
await logger.close(); // drains the queue
```

`zario/full` still creates a `MemoryQueueProvider` for you.

## Retries

Before:

```ts
const logger = new Logger({
  transports: [new HttpTransport({ url })],
  retryOptions: { maxAttempts: 5 },
});
```

After, with the root import, `retryOptions` throws `retryOptions needs 'zario/full', or wrap the
transport in a RetryTransport`. Wrap the transport yourself:

```ts
import { Logger } from "zario";
import { HttpTransport, RetryTransport } from "zario/transports";

const logger = new Logger({
  transports: [
    new RetryTransport({ wrappedTransport: new HttpTransport({ url }), maxAttempts: 5 }),
  ],
});
```

`zario/full` still accepts `retryOptions` and wraps each transport in a `RetryTransport`.

## JSON output keeps the built-in fields

Metadata keys named `level`, `message`, `timestamp` or `prefix` can no longer overwrite the
built-in fields. They move under a nested `metadata` object:

```ts
const logger = new Logger({ json: true });
logger.info("saved", { level: "custom", message: "from metadata", id: 1 });
```

Before, the metadata values replaced the built-in ones, so the line said `"level":"custom"` and
`"message":"from metadata"`. After:

```json
{"level":"info","message":"saved","timestamp":"...","id":1,"metadata":{"level":"custom","message":"from metadata"}}
```

If a log pipeline reads these keys, read them from `metadata` instead.

## Levels and errors

- `level: "silent"` turns off all output, `fatal` included. `logger.silent(...)` never writes,
  and `isLevelEnabled("silent")` is always `false`.
- An unknown `level` throws `Unknown log level "..."`. Before, a misspelled level turned off
  every level with no message.
- A transport config that is not a transport instance, such as `{ type: "file" }`, throws a
  `TypeError`. Before, the logger dropped it and wrote nowhere.
- Text output shows an `Error` as its stack with real line breaks, its own fields and its
  causes, in place of one escaped JSON line.

## Safer defaults

- `redact` on a child adds to the paths of its parent and cannot remove them:
  `parent.child({}, { redact: ["token"] })` still redacts the parent's paths. Before, the
  child's list replaced the parent's.
- Redaction ignores letter case, and works on a copy. Custom transports get plain data in place
  of class instances when `redact` or `encryptor` is on. Errors stay errors.
- Text output indents the lines after a newline, and escapes control characters.
- `FileTransport` creates log files with mode `0o640` on POSIX systems. Set `mode` if another
  user must read them, for example `new FileTransport({ path, mode: 0o644 })`.

## Removed options

These options were never read, and are now removed from the types. TypeScript reports them; at
runtime they are ignored.

- `LoggerOptions.deadLetterQueue`. Wrap the transport in a `DeadLetterQueue` instead:
  `new DeadLetterQueue({ transport })`.
- `FileTransportOptions.batchInterval` and `FileTransportOptions.maxQueueSize`.

## What `zario/full` does not restore

`zario/full` restores the 0.x exports, the production file output, the default async queue and
`retryOptions`. Everything else in the `Breaking` section of the changelog applies to
`zario/full` too, including:

- the JSON field collisions, levels and errors, and safer defaults described above;
- the removed options;
- the `CircuitBreakerTransport` state names (`closed`, `open`, `half-open`) and callbacks;
- the short names of private class members in the published build.

`zario/full` also changes shared state. It sets the defaults on the one `Logger` class that every
entry point uses, so after any module imports `zario/full`, `new Logger()` from `"zario"` in the
same process also gets the 0.9 defaults (for example `./logs/app.log` in production). This holds
for both the ESM and CommonJS builds. If you depend on the lean root defaults, do not import
`zario/full` anywhere in the same process, or pass both `transports` and `async: false`.

Other breaking changes are in the [changelog](../CHANGELOG.md).
