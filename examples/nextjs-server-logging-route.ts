import { createServerLogger } from "./nextjs-server-logging";
import { createRouteHandlers } from "./nextjs-server-logging-handlers";

/**
 * Route handlers for `app/api/greet/route.ts`. Copy this file to a route
 * file such as `app/api/greet/route.ts`, then change the two import paths
 * below to `../../lib/server-logger` and `../../lib/route-handlers`.
 * See `docs/nextjs.md` for the full setup. This file holds only `GET`,
 * `POST`, and `runtime`.
 */

const log = createServerLogger();

/** Zario needs the Node.js runtime, not the Edge runtime. */
export const runtime = "nodejs";

export const { GET, POST } = createRouteHandlers(log);
