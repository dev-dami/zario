#!/usr/bin/env node
// zario pretty | verify | decrypt. Reads files, or stdin when no file is given.
import { createReadStream, readFileSync } from "fs";
import { createInterface } from "readline";
import { parseArgs } from "util";
import { Formatter } from "./core/Formatter.js";
import { decryptLine } from "./utils/FieldEncryptor.js";
import { unchainLine, verifyChainFiles } from "./utils/HashChain.js";
import type { Checkpoint } from "./utils/HashChain.js";
import type { LogData } from "./types/index.js";

const HELP = `Usage:
  zario pretty [files...]                 Readable, colored logs from JSON lines (Zario or Pino)
  zario verify <files...>                 Check hash-chained files, oldest first
      --key-env NAME                      The HMAC key is in this environment variable
      --checkpoints FILE                  JSON lines of checkpoints
  zario decrypt [files...] --key FILE     Decrypt lines that LineEncryptor wrote
      --pretty                            Also make them readable

pretty and decrypt read stdin when no file is given.`;

const PINO_LEVELS: Record<number, string> = { 10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };
const RESERVED = new Set(["level", "message", "msg", "time", "timestamp", "prefix", "_chain"]);

function toError(value: unknown): unknown {
  if (value === null || typeof value !== "object" || typeof (value as { message?: unknown }).message !== "string") return value;
  const { name, message, stack, cause, ...rest } = value as Record<string, unknown>;
  const error = Object.assign(new Error(String(message), cause === undefined ? undefined : { cause: toError(cause) }), rest);
  error.name = String(name ?? "Error");
  error.stack = typeof stack === "string" ? stack : `${error.name}: ${error.message}`;
  return error;
}

/** A JSON line from Zario or Pino as a record, or undefined for any other line. */
export function parseRecord(line: string): LogData | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const level = typeof raw.level === "number" ? PINO_LEVELS[raw.level] ?? String(raw.level) : String(raw.level ?? "info");
  const time = raw.timestamp ?? raw.time;
  const metadata: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(raw)) {
    if (!RESERVED.has(key)) metadata[key] = key === "err" || key === "error" ? toError(field) : field;
  }
  const date = new Date(typeof time === "number" || typeof time === "string" ? time : Date.now());
  return {
    level,
    message: String(raw.message ?? raw.msg ?? ""),
    timestamp: Number.isNaN(date.getTime()) ? new Date() : date,
    ...(Object.keys(metadata).length ? { metadata } : {}),
    ...(typeof raw.prefix === "string" ? { prefix: raw.prefix } : {}),
  };
}

async function* lines(files: string[]): AsyncGenerator<string> {
  const inputs = files.length ? files.map((file) => createReadStream(file)) : [process.stdin];
  for (const input of inputs) {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) yield line;
  }
}

export async function main(argv: string[], write: (text: string) => void = (text) => process.stdout.write(text)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      key: { type: "string" }, "key-env": { type: "string" }, checkpoints: { type: "string" },
      pretty: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...files] = positionals;
  if (values.help || !command) {
    write(HELP + "\n");
    return command || values.help ? 0 : 2;
  }

  const formatter = new Formatter({
    colorize: !!process.stdout.isTTY && !process.env.NO_COLOR, json: false, timestamp: true, timestampFormat: "YYYY-MM-DD HH:mm:ss.SSS",
  });
  const pretty = (line: string): string => {
    const record = parseRecord(unchainLine(line)?.line ?? line);
    return record ? formatter.format(record) : line;
  };

  if (command === "pretty") {
    for await (const line of lines(files)) write(pretty(line) + "\n");
    return 0;
  }

  if (command === "decrypt") {
    if (!values.key) {
      write("zario decrypt: --key FILE is required\n");
      return 2;
    }
    const key = readFileSync(values.key, "utf8").trim();
    let failed = 0;
    for await (const line of lines(files)) {
      if (!line) continue;
      try {
        const plain = decryptLine(line, key);
        write((values.pretty ? pretty(plain) : plain) + "\n");
      } catch (error) {
        failed++;
        write(`[cannot decrypt: ${(error as Error).message}]\n`);
      }
    }
    return failed ? 1 : 0;
  }

  if (command === "verify") {
    if (!files.length) {
      write("zario verify: give the files, oldest first\n");
      return 2;
    }
    const key = values["key-env"] ? process.env[values["key-env"]] : undefined;
    if (values["key-env"] && !key) {
      write(`zario verify: the variable ${values["key-env"]} is empty\n`);
      return 2;
    }
    const checkpoints = values.checkpoints
      ? readFileSync(values.checkpoints, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Checkpoint)
      : undefined;
    const report = await verifyChainFiles(files, { ...(key ? { key } : {}), ...(checkpoints ? { checkpoints } : {}) });
    write(`${report.ok ? "OK" : "FAILED"}: ${report.lines} lines in ${report.chains.length} chain(s), ${report.problems.length} problem(s)\n`);
    for (const problem of report.problems) {
      write(`  ${problem.kind}${problem.where ? ` at ${problem.where}` : ""}${problem.seq !== undefined ? ` (seq ${problem.seq})` : ""}: ${problem.detail}\n`);
    }
    return report.ok ? 0 : 1;
  }

  write(`Unknown command "${command}"\n\n${HELP}\n`);
  return 2;
}

// Run only as a program, not when a test imports the file.
const entry = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (/\/(cli\.(c?js|ts)|zario)$/.test(entry)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  });
}
