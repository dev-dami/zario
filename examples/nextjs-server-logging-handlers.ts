import { randomUUID } from "node:crypto";
import type { Logger } from "../src";

/**
 * Route handlers for the Next.js server-side logging example. Copy this
 * file to `app/lib/route-handlers.ts` and change the `../src` import
 * below to `zario`. See `docs/nextjs.md` for the full setup.
 *
 * `createRouteHandlers` takes the logger as a parameter so the tests can
 * pass in a logger that captures lines instead of writing to the console.
 * In your app, call it once with the module logger from
 * `app/lib/server-logger.ts` and export the handlers it returns.
 */

/**
 * Reuse an incoming `x-request-id` header when it is usable, else make a
 * UUID. An empty, whitespace-only, overlong, or badly formed value counts
 * as missing and falls back to a UUID, so a caller cannot push an empty
 * ID, control characters, or a huge value into logs and response headers.
 */
const MAX_REQUEST_ID_LENGTH = 128;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._~:+-]+$/;

function requestIdOf(request: Request): string {
  const raw = request.headers.get("x-request-id");
  if (raw === null) {
    return randomUUID();
  }
  const id = raw.trim();
  if (
    id.length === 0 ||
    id.length > MAX_REQUEST_ID_LENGTH ||
    !REQUEST_ID_PATTERN.test(id)
  ) {
    return randomUUID();
  }
  return id;
}

/**
 * Route handlers for `app/api/greet/route.ts`. Each request gets a child
 * logger bound to its request ID, so every line for that request carries it.
 */
export function createRouteHandlers(serverLog: Logger) {
  return {
    async GET(request: Request): Promise<Response> {
      const requestId = requestIdOf(request);
      const reqLog = serverLog.child({ requestId });
      const started = Date.now();
      const url = new URL(request.url);
      reqLog.info("request started", {
        method: request.method,
        path: url.pathname,
      });
      try {
        if (url.searchParams.get("fail") === "1") {
          throw new Error("downstream timeout");
        }
        const name = url.searchParams.get("name") || "world";
        reqLog.info("request finished", {
          method: request.method,
          path: url.pathname,
          status: 200,
          durationMs: Date.now() - started,
        });
        return Response.json(
          { hello: name, requestId },
          { headers: { "x-request-id": requestId } },
        );
      } catch (error) {
        reqLog.error(
          error instanceof Error ? error : new Error(String(error)),
          "request failed",
        );
        return Response.json(
          { error: "internal error" },
          { status: 500, headers: { "x-request-id": requestId } },
        );
      }
    },

    async POST(request: Request): Promise<Response> {
      const requestId = requestIdOf(request);
      const reqLog = serverLog.child({ requestId });
      const started = Date.now();
      const url = new URL(request.url);
      reqLog.info("request started", {
        method: request.method,
        path: url.pathname,
      });
      try {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          reqLog.warn("bad request", { reason: "invalid JSON" });
          return Response.json(
            { error: "invalid JSON" },
            { status: 400, headers: { "x-request-id": requestId } },
          );
        }
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          reqLog.warn("bad request", { reason: "body must be a JSON object" });
          return Response.json(
            { error: "body must be a JSON object" },
            { status: 400, headers: { "x-request-id": requestId } },
          );
        }
        const record = body as Record<string, unknown>;
        // Logging the received body helps while debugging, and the redact
        // list on the server logger censors secret fields before any
        // transport sees them. The list is a denylist, so log only the
        // fields you need and never put a secret in the message string.
        reqLog.info("request received", {
          method: request.method,
          path: url.pathname,
          body: record,
        });
        if (typeof record.name !== "string" || record.name === "") {
          reqLog.warn("bad request", { reason: "name is required" });
          return Response.json(
            { error: "name is required" },
            { status: 400, headers: { "x-request-id": requestId } },
          );
        }
        reqLog.info("request finished", {
          method: request.method,
          path: url.pathname,
          status: 200,
          durationMs: Date.now() - started,
        });
        return Response.json(
          { hello: record.name, requestId },
          { headers: { "x-request-id": requestId } },
        );
      } catch (error) {
        reqLog.error(
          error instanceof Error ? error : new Error(String(error)),
          "request failed",
        );
        return Response.json(
          { error: "internal error" },
          { status: 500, headers: { "x-request-id": requestId } },
        );
      }
    },
  };
}
