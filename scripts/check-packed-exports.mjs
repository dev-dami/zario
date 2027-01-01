#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const withBun = process.argv.includes("--bun");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (options.capture) process.stderr.write(result.stderr || "");
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}`);
  }
  return result.stdout || "";
}

const requiredFiles = [
  "dist/index.js",
  "dist/index.cjs",
  "dist/index.d.ts",
  "dist/full.js",
  "dist/full.cjs",
  "dist/full.d.ts",
  "dist/logger.js",
  "dist/transports/index.js",
  "dist/transports/index.cjs",
  "dist/context/index.js",
  "dist/otel/index.js",
  "dist/encryption.js",
  "dist/integrity.js",
  "dist/cli.js",
];

const exportChecks = {
  zario: ["Logger", "zario", "ConsoleTransport"],
  "zario/full": ["FileTransport", "MemoryQueueProvider", "RetryTransport"],
  "zario/logger": ["Logger"],
  "zario/transports": ["FileTransport", "HttpTransport", "RetryTransport", "CircuitBreakerTransport", "DeadLetterQueue"],
  "zario/context": ["RequestContext"],
  "zario/otel": ["getOTelProvider"],
  "zario/encryption": ["FieldEncryptor", "decryptField"],
  "zario/integrity": ["HashChain", "verifyChainFiles"],
  "zario/queue": ["MemoryQueueProvider"],
};

const work = mkdtempSync(path.join(tmpdir(), "zario-packed-exports-"));
const packDir = path.join(work, "pack");
const consumer = path.join(work, "consumer");
mkdirSync(packDir);
mkdirSync(consumer);

try {
  console.log("Checking npm pack --dry-run");
  run(npm, ["pack", "--dry-run", "--ignore-scripts"]);

  console.log("Packing the built package");
  const packOutput = run(npm, ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], { capture: true });
  // npm 12 returns an object keyed by package name, older versions an array.
  const pack = Object.values(JSON.parse(packOutput))[0];
  const packedPaths = new Set(pack.files.map(file => file.path));
  for (const file of requiredFiles) {
    assert(packedPaths.has(file), `package tarball is missing ${file}`);
  }
  const tarball = path.join(packDir, pack.filename);

  writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "zario-consumer", private: true, type: "module" }, null, 2));
  run(npm, ["install", "--no-audit", "--no-fund", "--ignore-scripts", tarball], { cwd: consumer });

  // The installed command, so that the check covers the "bin" mapping.
  const cli = path.join(consumer, "node_modules", ".bin", process.platform === "win32" ? "zario.cmd" : "zario");

  const entrySource = (moduleSystem) => {
    const declarations = Object.entries(exportChecks).map(([specifier, names]) => {
      const load = moduleSystem === "cjs" ? `require(${JSON.stringify(specifier)})` : `await import(${JSON.stringify(specifier)})`;
      const types = JSON.stringify({ RequestContext: "object" });
      return `{ const m = ${load}; for (const name of ${JSON.stringify(names)}) assert.equal(typeof m[name], ${types}[name] || "function", ${JSON.stringify(specifier)} + " missing " + name); }`;
    }).join("\n");
    const prelude = moduleSystem === "cjs"
      ? 'const assert = require("node:assert/strict");\n'
      : 'import assert from "node:assert/strict";\n';
    return `${prelude}${declarations}\nconsole.log(${JSON.stringify(`${moduleSystem} exports OK`)});\n`;
  };

  writeFileSync(path.join(consumer, "esm.mjs"), entrySource("esm"));
  writeFileSync(path.join(consumer, "cjs.cjs"), entrySource("cjs"));
  const node = process.execPath;
  run(node, [path.join(consumer, "esm.mjs")], { cwd: consumer });
  run(node, [path.join(consumer, "cjs.cjs")], { cwd: consumer });

  if (withBun) {
    const bun = process.platform === "win32" ? "bun.exe" : "bun";
    run(bun, [path.join(consumer, "esm.mjs")], { cwd: consumer });
    run(bun, [path.join(consumer, "cjs.cjs")], { cwd: consumer });
    const bunHelp = run(bun, ["--bun", cli, "--help"], { cwd: consumer, capture: true });
    assert.match(bunHelp, /Usage:/);
  }

  const tsconfig = {
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: ["node"],
      typeRoots: [path.join(root, "node_modules", "@types")],
    },
    files: [path.join(consumer, "types.ts")],
  };
  writeFileSync(path.join(consumer, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));
  writeFileSync(path.join(consumer, "types.ts"), `
import { zario, type Logger } from "zario";
import { FileTransport } from "zario/transports";
import { MemoryQueueProvider } from "zario/queue";
import { FieldEncryptor } from "zario/encryption";

const log: Logger = zario({ async: true, queueProvider: new MemoryQueueProvider() });
log.info("packed consumer", { requestId: "123" });
void new FileTransport({ path: "packed.log" });
void FieldEncryptor;
void log.close();
`);
  run(node, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", path.join(consumer, "tsconfig.json")], { cwd: consumer });

  const help = run(cli, ["--help"], { cwd: consumer, capture: true });
  assert.match(help, /Usage:/);
  console.log("TypeScript declarations and CLI OK");
} finally {
  rmSync(work, { recursive: true, force: true });
}
