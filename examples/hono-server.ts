import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { Hono, type Context, type Next } from "hono";
import { matchedRoutes } from "hono/route";
import { Logger, ConsoleTransport } from "../src";

// A separate Hono adapter package is still under discussion (see issue #102),
// so this example keeps the middleware inline and the core dependency-free.
// Hono itself is a dev dependency of this repo, used by the example and its tests.
//
// Run it with Bun:
//   bun run examples/hono-server.ts
// Run it with Node after compiling it to JavaScript, or with a TypeScript
// runner of your choice. The server part needs @hono/node-server; on Bun the
// built-in server works instead: Bun.serve({ fetch: app.fetch, port: 3000 })
// The server package is loaded lazily in the isMain block below, so importing
// the middleware (as the tests do) never pulls in the Node-only dependency.

const logger = new Logger({
    prefix: "[HonoServer]",
    transports: [new ConsoleTransport()],
    // Never log raw bodies or secret-bearing headers. A handler that logs request
    // metadata still gets these fields redacted by the logger configuration.
    redact: ["**.authorization", "**.cookie", "**.token", "**.password"],
});

export type HonoLoggerVariables = {
    logger: Logger;
};

type HonoLoggerContext = Context<{ Variables: HonoLoggerVariables }>;

/**
 * Minimal Hono request logging middleware.
 *
 * - One child logger per request, carrying a generated requestId.
 * - Logs one completion record with method, route, status and duration.
 * - Level follows the status: info below 400, warn for 4xx, error for 5xx.
 * - Never logs the request body or request headers. Handlers that log metadata
 *   get the logger redaction rules above.
 * - Preserves response and error semantics: a handler error still reaches
 *   Hono error handling and returns its usual 500 response.
 */
export function zarioHonoLogger(parent: Logger) {
    return async function honoLogger(c: HonoLoggerContext, next: Next): Promise<void> {
        const requestId = randomUUID();
        const started = performance.now();
        // No path in a prefix: a path such as /reset/<token> can hold a secret.
        const requestLogger = parent.child({ requestId });
        c.set("logger", requestLogger);
        let failed = false;
        try {
            await next();
        } catch (error) {
            // Hono rethrows a thrown value that is not an Error.
            failed = true;
            throw error;
        } finally {
            const durationMs = Math.round((performance.now() - started) * 100) / 100;
            // The entry that ran last is the route only after next() runs. app.use()
            // registers a pattern for method ALL, so an ALL entry that ends in /* counts
            // as middleware, and the path had no route: log the concrete path.
            const last = matchedRoutes(c)[c.req.routeIndex];
            const isRoute = last && !(last.method === "ALL" && last.path.endsWith("/*"));
            const route = isRoute ? last.path : c.req.path;
            const status = failed ? 500 : c.res.status;
            const fields = { requestId, method: c.req.method, route, status, durationMs };
            if (status >= 500) requestLogger.error("Request completed", fields);
            else if (status >= 400) requestLogger.warn("Request completed", fields);
            else requestLogger.info("Request completed", fields);
        }
    };
}

const app = new Hono<{ Variables: HonoLoggerVariables }>();
app.use(zarioHonoLogger(logger));

app.get("/", (c) => {
    c.get("logger").info("Handling home route");
    return c.text("Hello with Zario logging!");
});

app.get("/users/:id", (c) => {
    c.get("logger").info("Handling user route", { userId: c.req.param("id") });
    return c.json({ id: c.req.param("id") });
});

app.get("/error", () => {
    throw new Error("Simulated failure");
});

app.post("/login", async (c) => {
    const body = await c.req.json<{ user?: string; password?: string }>();
    // The password is redacted by the logger configuration; the raw body is
    // never logged by the middleware.
    c.get("logger").info("Login attempt", {
        user: body.user,
        password: body.password,
        headers: { authorization: c.req.header("authorization") },
    });
    return c.json({ ok: true });
});

// The example only starts a server when it is run directly, so tests can
// import zarioHonoLogger without opening a port. The entry file name is
// compared, not the full path, so it still matches when the file is run from
// another directory or as compiled output.
const entryFile = basename(process.argv[1] ?? "");
const isMain = entryFile === "hono-server.ts" || entryFile === "hono-server.js";
if (isMain) {
    // Loaded here, not at the top of the file, so importing the middleware
    // never pulls in the Node-only server package.
    void import("@hono/node-server").then(({ serve }) => {
        serve({ fetch: app.fetch, port: 3000 });
        logger.info("Server started on http://localhost:3000");
        logger.info("On Bun, serve it without @hono/node-server: Bun.serve({ fetch: app.fetch, port: 3000 })");
    });
}
