import fs from "fs";
import os from "os";
import path from "path";
import type { Formatter } from "../src/core/Formatter";
import type { LogData } from "../src/types";

/**
 * Runs the examples in docs/migrating-to-1.0.md.
 *
 * `zario/full` changes defaults on the Logger class that every entry point shares, so each
 * test loads the entry points it needs in a fresh module registry.
 */
type RootModule = typeof import("../src/index");
type FullModule = typeof import("../src/full");
type TransportsModule = typeof import("../src/transports");
type QueueModule = typeof import("../src/queue");

function load<T>(modulePath: string): T {
  let loaded: T | undefined;
  jest.isolateModules(() => {
    loaded = require(modulePath) as T;
  });
  return loaded as T;
}

/** Loads several entry points into one fresh registry, as one application would. */
function loadTogether<T extends unknown[]>(...modulePaths: string[]): T {
  const loaded: unknown[] = [];
  jest.isolateModules(() => {
    for (const modulePath of modulePaths) loaded.push(require(modulePath));
  });
  return loaded as T;
}

function capture() {
  const lines: string[] = [];
  const records: LogData[] = [];
  return {
    lines,
    records,
    transport: {
      write(data: LogData, formatter: Formatter) {
        records.push(data);
        lines.push(formatter.format(data));
      },
    },
  };
}

const transportNames = (logger: { getTransports(): unknown[] }) =>
  logger.getTransports().map((t) => (t as object).constructor.name);

describe("Migrating to 1.0 guide", () => {
  const originalEnv = process.env.NODE_ENV;
  const originalCwd = process.cwd();
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zario-migration-"));
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("default output", () => {
    test("the root import writes to the console only, also in production", () => {
      process.env.NODE_ENV = "production";
      const { Logger } = load<RootModule>("../src/index");
      expect(transportNames(new Logger())).toEqual(["ConsoleTransport"]);
    });

    test("after: add a FileTransport explicitly; new files get mode 0o640", async () => {
      const [{ ConsoleTransport, Logger }, { FileTransport }] = loadTogether<
        [RootModule, TransportsModule]
      >("../src/index", "../src/transports");
      const file = path.join(tmp, "app.log");
      const umask = process.umask(0o022);
      const logger = new Logger({
        transports: [new ConsoleTransport(), new FileTransport({ path: file })],
        level: "warn",
      });
      logger.warn("disk space low");
      await logger.close();
      process.umask(umask);

      expect(fs.readFileSync(file, "utf8")).toContain("disk space low");
      if (process.platform !== "win32") {
        expect(fs.statSync(file).mode & 0o777).toBe(0o640);
      }
    });

    test("zario/full keeps console plus ./logs/app.log in production", async () => {
      process.env.NODE_ENV = "production";
      process.chdir(tmp);
      const { Logger } = load<FullModule>("../src/full");
      const logger = new Logger();
      expect(transportNames(logger)).toEqual(["ConsoleTransport", "FileTransport"]);
      await logger.close();
    });
  });

  describe("async logging", () => {
    test("before: async: true without a queue throws with the root import", () => {
      const { Logger } = load<RootModule>("../src/index");
      expect(() => new Logger({ async: true })).toThrow(
        "Async mode needs a queueProvider, or import from 'zario/full'",
      );
    });

    test("after: pass a MemoryQueueProvider; close() drains the queue", async () => {
      const [{ Logger }, { MemoryQueueProvider }] = loadTogether<[RootModule, QueueModule]>(
        "../src/index",
        "../src/queue",
      );
      const out = capture();
      const logger = new Logger({
        async: true,
        queueProvider: new MemoryQueueProvider(),
        transports: [out.transport],
      });
      logger.info("queued");
      await logger.close();
      expect(out.records.map((r) => r.message)).toEqual(["queued"]);
    });

    test("zario/full still creates the queue", async () => {
      const { Logger } = load<FullModule>("../src/full");
      const out = capture();
      const logger = new Logger({ async: true, transports: [out.transport] });
      logger.info("queued");
      await logger.close();
      expect(out.records.map((r) => r.message)).toEqual(["queued"]);
    });
  });

  describe("retries", () => {
    test("before: retryOptions throws with the root import", () => {
      const { Logger } = load<RootModule>("../src/index");
      expect(() => new Logger({ transports: [capture().transport], retryOptions: { maxAttempts: 5 } }))
        .toThrow("retryOptions needs 'zario/full', or wrap the transport in a RetryTransport");
    });

    test("after: wrap the transport in a RetryTransport", () => {
      const [{ Logger }, { RetryTransport }] = loadTogether<[RootModule, TransportsModule]>(
        "../src/index",
        "../src/transports",
      );
      const logger = new Logger({
        transports: [new RetryTransport({ wrappedTransport: capture().transport, maxAttempts: 5 })],
      });
      expect(logger.getTransports()[0]).toBeInstanceOf(RetryTransport);
    });

    test("zario/full still wraps transports for retryOptions", () => {
      const { Logger, RetryTransport } = load<FullModule>("../src/full");
      const logger = new Logger({ transports: [capture().transport], retryOptions: { maxAttempts: 5 } });
      expect(logger.getTransports()[0]).toBeInstanceOf(RetryTransport);
    });
  });

  test("JSON output moves colliding metadata keys under `metadata`", () => {
    const { Logger } = load<RootModule>("../src/index");
    const out = capture();
    const logger = new Logger({ json: true, transports: [out.transport] });
    logger.info("saved", { level: "custom", message: "from metadata", id: 1 });

    const line = JSON.parse(out.lines[0]!);
    expect(line).toMatchObject({
      level: "info",
      message: "saved",
      id: 1,
      metadata: { level: "custom", message: "from metadata" },
    });
    expect(typeof line.timestamp).toBe("string");
  });

  describe("levels and errors", () => {
    test('level "silent" turns off all output, and logger.silent() never writes', () => {
      const { Logger } = load<RootModule>("../src/index");
      const out = capture();
      const silent = new Logger({ level: "silent", transports: [out.transport] });
      silent.fatal("not written");
      silent.silent("not written");
      new Logger({ level: "debug", transports: [out.transport] }).silent("not written");
      expect(out.records).toHaveLength(0);
      expect(silent.isLevelEnabled("silent")).toBe(false);
    });

    test("an unknown level throws", () => {
      const { Logger } = load<RootModule>("../src/index");
      expect(() => new Logger({ level: "verbose" as never })).toThrow('Unknown log level "verbose"');
    });

    test("a transport config object throws a TypeError", () => {
      const { Logger } = load<RootModule>("../src/index");
      expect(() => new Logger({ transports: [{ type: "file" } as never] })).toThrow(TypeError);
    });

    test("text output shows an Error as its stack on real lines", () => {
      const { Logger } = load<RootModule>("../src/index");
      const out = capture();
      const logger = new Logger({ json: false, colorize: false, transports: [out.transport] });
      logger.error(new Error("boom"));
      const text = out.lines[0]!;
      expect(text).toContain("Error: boom");
      expect(text.split("\n").length).toBeGreaterThan(1);
      expect(text).toMatch(/\n\s+at /);
    });
  });

  test("a child adds redact paths to its parent's and cannot remove them", () => {
    const { Logger } = load<RootModule>("../src/index");
    const out = capture();
    const parent = new Logger({ redact: ["password"], transports: [out.transport] });
    parent.child({}, { redact: ["token"] }).info("login", { password: "a", Password: "b", token: "c" });
    expect(out.records[0]!.metadata).toEqual({
      password: "[REDACTED]",
      Password: "[REDACTED]",
      token: "[REDACTED]",
    });
  });

  test("removed options are ignored at runtime", () => {
    const [{ Logger }, { FileTransport }] = loadTogether<[RootModule, TransportsModule]>(
      "../src/index",
      "../src/transports",
    );
    expect(() => new Logger({ deadLetterQueue: {} } as never)).not.toThrow();
    const file = new FileTransport({ path: path.join(tmp, "a.log"), batchInterval: 10, maxQueueSize: 5 } as never);
    expect(file).toBeInstanceOf(FileTransport);
  });

  test("importing zario/full changes the defaults of the root Logger in the same process", async () => {
    process.env.NODE_ENV = "production";
    process.chdir(tmp);
    const [root, full] = loadTogether<[RootModule, FullModule]>("../src/index", "../src/full");
    expect(root.Logger).toBe(full.Logger);
    const logger = new root.Logger();
    expect(transportNames(logger)).toEqual(["ConsoleTransport", "FileTransport"]);
    await logger.close();
  });
});
