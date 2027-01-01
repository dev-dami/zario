# Next.js server-side logging

Log from App Router route handlers on the Node.js runtime. Every line
carries a request ID, and secrets are censored before any transport sees
them. The full working code is split in three files:
[`examples/nextjs-server-logging.ts`](../examples/nextjs-server-logging.ts)
(the logger, for `app/lib/server-logger.ts`),
[`examples/nextjs-server-logging-handlers.ts`](../examples/nextjs-server-logging-handlers.ts)
(the handlers, for `app/lib/route-handlers.ts`), and
[`examples/nextjs-server-logging-route.ts`](../examples/nextjs-server-logging-route.ts)
(the route file, for `app/api/greet/route.ts`).
`tests/examples/nextjs-server-logging.test.ts` drives them with real
`Request` objects.

## Setup

Install Zario in your Next.js app. The example uses only Zario and Node
built-ins.

```bash
npm install zario
```

Copy `createServerLogger` into `app/lib/server-logger.ts`, the handlers
into `app/lib/route-handlers.ts`, and the route file into a route file
such as `app/api/greet/route.ts`. After copying, change the two import
paths at the top of the route file to `../../lib/server-logger` and
`../../lib/route-handlers`, and change the `../src` imports in the two
`app/lib` files to `zario`. A real `route.ts` may only export HTTP
methods and route segment config, so the route file holds only `GET`,
`POST`, and `runtime`; the logger factory lives in
`app/lib/server-logger.ts`, the handlers live in
`app/lib/route-handlers.ts`, and the route imports both. The logger is
created once per server instance:

```ts
import { Logger, ConsoleTransport } from "zario";

export function createServerLogger() {
  return new Logger({
    level: "info",
    json: true,
    async: false, // write before the handler returns
    redact: [
      "**.password",
      "**.authorization",
      "**.token",
      "**.secret",
      "**.apiKey",
      "**.api_key",
      "**.access_token",
      "**.refresh_token",
    ],
    transports: [new ConsoleTransport()],
  });
}
```

Keep the route on the Node.js runtime:

```ts
export const runtime = "nodejs";
```

## Request IDs

Each request gets a child logger bound to its ID, so every line for that
request carries the same `requestId`. An incoming `x-request-id` header is
reused when it is usable; otherwise a UUID is made with `node:crypto`. A
header that is empty, whitespace-only, over 128 characters, or contains
characters outside letters, digits, `.`, `_`, `~`, `:`, `+`, and `-` counts
as missing and falls back to a UUID, so a caller cannot push an empty ID,
control characters, or a huge value into logs and response headers.

```ts
const requestId = requestIdOf(request);
const reqLog = serverLog.child({ requestId });
reqLog.info("request started", { method: request.method, path: url.pathname });
```

The ID is also returned in the `x-request-id` response header on every
response, including 400 and 500 responses, so a caller can match a response
to its log lines. If your code cannot take a logger parameter,
`requestContext()` from `zario/context` with `withContext()` adds the same
fields to every record inside the block, including after `await`.

## Structured errors

Pass the caught error to `log.error`. It lands in the record as an `err`
field with name, message and stack, and the client still gets a plain 500
with no internals.

```ts
} catch (error) {
  reqLog.error(error instanceof Error ? error : new Error(String(error)), "request failed");
  return Response.json(
    { error: "internal error" },
    { status: 500, headers: { "x-request-id": requestId } },
  );
}
```

Malformed JSON and non-object bodies are not server errors: the POST
handler returns 400 for them before any other work, with the request ID in
the response header. Only unexpected failures reach the catch and return
500.

## Sample output

Real lines from running the example (`x-request-id: req-9`, `req-10`,
`req-11`). The password in the POST body is censored by the `redact` list;
the error stack is trimmed to its first line here.

```json
{"level":"info","message":"request finished","timestamp":"2026-12-08T23:21:49.777Z","requestId":"req-9","method":"GET","path":"/api/greet","status":200,"durationMs":1}
{"level":"info","message":"request received","timestamp":"2026-12-08T23:21:49.779Z","requestId":"req-10","method":"POST","path":"/api/greet","body":{"name":"amy","password":"[REDACTED]"}}
{"level":"error","message":"request failed","timestamp":"2026-12-08T23:21:49.779Z","requestId":"req-11","err":{"name":"Error","message":"downstream timeout","stack":"Error: downstream timeout"}}
```

The 500 response for `req-11` returns `{"error":"internal error"}` with
the `x-request-id: req-11` response header, so the caller can match it to
the error line above.

Redaction covers metadata fields, not message text. Put data in metadata
and keep secrets out of the message string. The redact list is a denylist:
it censors the field names it lists at any depth, but it cannot know every
secret-shaped field your app logs, so log only the fields you need and add
your own field names to the list. [Safety](./safety.md) lists what
redaction covers and what it does not.

## Keep the logger out of client bundles

Import the server logger only from route handlers and server components.
Never import it from a `"use client"` file: the logger would ship to the
browser and break the server-only boundary. The `server-only` package makes
this fail at build time instead of silently: install it in your app and add
`import "server-only"` at the top of `app/lib/server-logger.ts`.

## Serverless shutdown

On Vercel and other serverless hosts the function freezes after the
response, so anything still buffered is lost. The default console transport
writes at once, so plain request logs are safe. A transport that sends in the
background, such as `OtlpTransport` or `HttpTransport`, is not: call `await log.flush()` before
the handler returns, or flush in `after()` from `next/server` (needs
Next.js 15 or later), so the batch leaves before the freeze. Do not rely on
a background flush after the response.

## Edge runtime

The Edge runtime is not supported. The example uses `node:crypto`, and
`requestContext()` uses `AsyncLocalStorage` from `node:async_hooks`, neither
of which runs on Edge. Use `export const runtime = "nodejs"` on every route
that logs with Zario.

## Smoke test

In this repo, the test file is the reproducible check. It runs the handlers
and reads the JSON lines back:

```bash
bun test ./tests/examples/nextjs-server-logging.test.ts
```

In a real Next.js app, start the dev server and call the route:

```bash
npm run dev
curl "http://localhost:3000/api/greet?name=amy"
curl -X POST http://localhost:3000/api/greet \
  -H "content-type: application/json" \
  -d '{"name": "amy", "password": "s3cret"}'
curl "http://localhost:3000/api/greet?fail=1"
```

The first call returns `{"hello":"amy","requestId":"..."}`. The POST logs the
body with `"password":"[REDACTED]"`. The last call returns
`{"error":"internal error"}` with status 500 and logs the structured error.

[API Reference](./api-reference.md) | [Safety](./safety.md) | [OpenTelemetry](./opentelemetry.md)
