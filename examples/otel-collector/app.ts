import http from "node:http";
import { randomUUID } from "node:crypto";
import { Logger } from "../../src/index.js";
import { OtlpTransport } from "../../src/transports/OtlpTransport.js";

export interface QuickstartOptions {
  /** Port the example server listens on. Default: 3000, or PORT. */
  port?: number;
  /** Full OTLP/HTTP logs endpoint. Default: the transport default, http://localhost:4318/v1/logs. */
  endpoint?: string;
  /** service.name sent with every record. Default: "zario-otel-quickstart". */
  serviceName?: string;
}

export interface QuickstartServer {
  server: http.Server;
  logger: Logger;
  port: number;
  close: () => Promise<void>;
}

/**
 * Start a small HTTP server that logs every request to an OTLP endpoint
 * with a child logger per request, so all records for one request share
 * the same requestId attribute. No dependency beyond node:http.
 */
export async function startQuickstartServer(options: QuickstartOptions = {}): Promise<QuickstartServer> {
  const logger = new Logger({
    level: "info",
    transports: [
      new OtlpTransport({
        serviceName: options.serviceName ?? "zario-otel-quickstart",
        url: options.endpoint,
      }),
    ],
  });

  const server = http.createServer((req, res) => {
    const requestId = randomUUID();
    const requestLogger = logger.createChild({ context: { requestId } });
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      // Node accepts a target such as "//", which is not a valid URL.
      requestLogger.warn("bad request", { reason: "invalid URL" });
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad Request");
      return;
    }

    requestLogger.info("request started", { method: req.method, route: url.pathname });

    if (url.pathname === "/") {
      requestLogger.info("home page served");
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Hello from the Zario OpenTelemetry quickstart!");
      return;
    }

    if (url.pathname === "/checkout") {
      const orderId = Number(url.searchParams.get("orderId") ?? 42);
      const amount = Number(url.searchParams.get("amount") ?? 90);
      requestLogger.info("order paid", {
        orderId: Number.isFinite(orderId) ? orderId : 42,
        amount: Number.isFinite(amount) ? amount : 90,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, orderId: Number.isFinite(orderId) ? orderId : 42 }));
      return;
    }

    if (url.pathname === "/boom") {
      requestLogger.error("checkout failed", new Error("payment provider timed out"));
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Internal Server Error");
      return;
    }

    requestLogger.warn("unknown route", { route: url.pathname });
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  const port = options.port ?? Number(process.env.PORT ?? 3000);
  await new Promise<void>((resolve) => {
    server.listen(port, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  logger.info("quickstart server listening", { port: actualPort, url: `http://localhost:${actualPort}` });

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await logger.close();
  };

  return { server, logger, port: actualPort, close };
}

async function main(): Promise<void> {
  const quickstart = await startQuickstartServer();
  const shutdown = async (): Promise<void> => {
    await quickstart.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

// Run the server only when this file is executed directly, not when the
// test imports startQuickstartServer. The argv check works under both
// Bun and Node, where import.meta.main is not available in both.
if (process.argv[1]?.replace(/\\/g, "/").endsWith("examples/otel-collector/app.ts")) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
