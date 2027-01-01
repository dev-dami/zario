import { Logger, ConsoleTransport } from "../src";
import type { Transport } from "../src";

/**
 * Next.js server-side logging with Zario (Node.js runtime). Copy this
 * file to `app/lib/server-logger.ts` and change the `../src` imports
 * below to `zario`. See `docs/nextjs.md` for the full setup.
 *
 * Never import this module from a `"use client"` file: client bundles
 * must not get the server logger. The `server-only` package throws at
 * build time if a client bundle imports a module that imports it.
 */

/**
 * One logger per server instance, with JSON output and secret redaction.
 * The redact list is a denylist: it censors the fields named here at any
 * depth, but it cannot know every secret-shaped field your app logs. Log
 * only the fields you need, keep secrets out of message strings, and add
 * your own field names to this list when your payloads carry more.
 */
export function createServerLogger(
  transports: Transport[] = [new ConsoleTransport()],
): Logger {
  return new Logger({
    level: "info",
    json: true,
    // Write before the handler returns, also if another module imports `zario/full`,
    // which turns on the async queue in production.
    async: false,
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
    transports,
  });
}
