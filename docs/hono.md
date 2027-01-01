# Hono request logging

A minimal Hono integration lives in [examples/hono-server.ts](../examples/hono-server.ts).
There is no separate Hono adapter package yet; that is still under discussion
(see [issue #102](https://github.com/dev-dami/zario/issues/102)). The example
keeps the middleware inline and the Zario core stays zero-runtime-dependency.

## Install

Hono is a dependency of your app, not of Zario:

```bash
bun add hono
bun add @hono/node-server   # Node only; Bun serves with Bun.serve instead
```

The example and its tests use Hono 4 and `@hono/node-server` 2, installed as
dev dependencies of this repo.

## The middleware

`zarioHonoLogger(logger)` in the example returns a Hono middleware that:

- creates one child logger per request, carrying a generated `requestId`;
- exposes it to handlers as `c.get("logger")`;
- logs one completion record with `requestId`, `method`, `route`, `status`
  and `durationMs`;
- picks the level from the status: `info` below 400, `warn` for 4xx,
  `error` for 5xx;
- never logs the request body or request headers.

```ts
import { Hono } from "hono";
import { Logger, ConsoleTransport } from "zario";
// Copy zarioHonoLogger out of examples/hono-server.ts into your app;
// the function is small and has no dependency on the example. The import
// path below is relative to this guide; point it at wherever you put the
// function in your own project.
import { zarioHonoLogger } from "../examples/hono-server";

const logger = new Logger({
  transports: [new ConsoleTransport()],
  redact: ["**.authorization", "**.cookie", "**.token", "**.password"],
});

const app = new Hono<{ Variables: { logger: Logger } }>();
app.use(zarioHonoLogger(logger));

app.get("/", (c) => {
  c.get("logger").info("Handling home route");
  return c.text("Hello with Zario logging!");
});
```

The `Variables` type is what makes `c.get("logger")` type-check: an
untyped `new Hono()` does not know the context carries a logger.

A completion record looks like this in JSON output:

```json
{"level":"info","message":"Request completed","requestId":"a1b2c3d4-...","method":"GET","route":"/users/:id","status":200,"durationMs":1.23}
```

`route` is the matched route template (for example `/users/:id`); unmatched
paths fall back to the concrete path. If the middleware itself is mounted on
a prefix (`app.use("/api/*", ...)`), an unmatched path still logs its
concrete path, not the `/api/*` pattern. `durationMs` is the wall time of the
handler chain, rounded to two decimals. A route from `app.all()` that ends in
`/*` looks like middleware, so it also logs its concrete path. A concrete path
can hold a secret, so do not put secrets in paths.

## Redaction

The middleware itself logs no headers and no bodies, so a request body can
never leak through the completion record. A handler that logs request
metadata is still covered by the logger `redact` paths: configure the paths
for the secret-bearing headers and fields your handlers may log, as in the
example above. Redaction works on fields, not on arbitrary message text; see
the [safety guide](./safety.md).

## Errors

A handler error still reaches Hono error handling and returns its usual 500
response; the middleware logs the completion at `error` level with
`status: 500`. The error object itself is reported by Hono `onError`
(the default logs it to `console.error`). To log the error with the request
logger, set a custom `onError` that reads the logger back from the context:

```ts
const app = new Hono<{ Variables: { logger: Logger } }>();
app.use(zarioHonoLogger(logger));
app.onError((error, c) => {
  c.get("logger").error("Request failed", error);
  return c.text("Internal Server Error", 500);
});
```

The typed `Hono` above is the same requirement as in the middleware
snippet: without the `Variables` type, `c.get("logger")` does not
type-check. Returning `c.text(...)` from `onError` is allowed; the handler
may return a `Response`.

## Node and Bun

On Node, serve the app with `@hono/node-server` (continuing the `app`
from the middleware snippet above):

```ts
import { serve } from "@hono/node-server";

serve({ fetch: app.fetch, port: 3000 });
```

On Bun, the built-in server is enough and no extra package is needed:

```ts
Bun.serve({ fetch: app.fetch, port: 3000 });
```

`Bun.serve` is a Bun global, so that snippet needs no import. Both are
covered by tests: the middleware is exercised in-process with
`app.request()` plus a real-server smoke test on Node in
`tests/hono.test.ts`, and a real `Bun.serve` smoke test in
`tests/bun/hono.test.ts`.

## What is not supported

Cloudflare Workers and other edge runtimes are not tested; do not claim
Workers support from this example. The middleware uses `performance.now()`
and `node:crypto` for request IDs, both available on Node and Bun.
