<div align="center">

<a id="top"></a>

# Contributing to Zario

## We're thrilled you're here and excited to see you contribute!

</div>

<br/>

Welcome to the `Zario` community! We appreciate every contribution, from focused bug fixes and tests to documentation and integrations. This guide covers the v1.0 architecture, local setup, Bun vs. Node test commands, and our pull request workflow.

For project direction and upcoming milestones, see the [Roadmap](docs/roadmap.md). For copy-paste setup recipes (rather than duplicating them here), see [issue #89](https://github.com/dev-dami/zario/issues/89).

<br/>

## How You Can Contribute

<table>
<tr>
<td width="25%" align="center">
<strong>Report Bugs</strong><br/>
<sub>Found something broken?</sub><br/>
<a href="https://github.com/Dev-Dami/zario/issues/new?template=bug_report.md">Report it →</a>
</td>
<td width="25%" align="center">
<strong>Request Features</strong><br/>
<sub>Have a great idea?</sub><br/>
<a href="https://github.com/Dev-Dami/zario/issues/new?template=feature_request.md">Suggest it →</a>
</td>
<td width="25%" align="center">
<strong>Improve Docs</strong><br/>
<sub>Found a gap or typo?</sub><br/>
<a href="https://github.com/Dev-Dami/zario/pulls">Submit PR →</a>
</td>
<td width="25%" align="center">
<strong>Write Code</strong><br/>
<sub>Ready to get started?</sub><br/>
<a href="#development-setup">Start here →</a>
</td>
</tr>
</table>

<br/>

## Architecture & Entry Points (v1.0)

In Zario 1.0, the root entry point (`zario`, `src/index.ts`) **is** the small zero-dependency core (`Logger`, `zario`, `ConsoleTransport`, and TypeScript types). `zario/logger` (`src/logger.ts`) re-exports the same lean `Logger` core without `ConsoleTransport`. Nothing in the core runs at import time, so bundlers keep only what an application imports.

Optional capabilities are exported from dedicated subpaths, and `zario/full` (`src/full.ts`) re-exports everything:

- `zario` / `zario/logger` — lean core logger
- `zario/full` — full API surface
- `zario/transports`, `zario/filters`, `zario/aggregation`, `zario/structured`, `zario/context`, `zario/encryption`, `zario/queue`, `zario/integrity`, `zario/otel` — focused subpath entry points

<br/>

## Development Setup

CI runs on **Node.js 22** and **Bun 1.4.0** (`.github/workflows/ci.yml`). Install both if you plan to run the full verification suite locally.

1. **Fork and Clone**
   ```bash
   git clone https://github.com/<your-username>/zario.git
   cd zario
   ```

2. **Install Dependencies (Bun only)**
   `bun.lock` is authoritative and `bunfig.toml` uses isolated installs. Do not run `npm install` or mix package managers in this working tree.
   ```bash
   bun install --frozen-lockfile
   ```

3. **Fast Single-Test Workflow**
   When iterating on a single bug or feature, run just the relevant test file before running the full suite:
   ```bash
   # Bun native test runner (fast default)
   bun test ./tests/index.test.ts
   bun test ./tests/index.test.ts -t "your test name"

   # Node.js / Jest compatibility runner for one file
   bun run test:compat -- tests/index.test.ts
   ```

<br/>

## Verification Checks (Bun vs. Node)

The commands below match `.github/workflows/ci.yml`:

| Command | Runtime | What it checks |
| :--- | :--- | :--- |
| `bun run lint` | Bun (ESLint) | Lints `src` and `benchmarks` with `--max-warnings=0` |
| `bun run check-package-schema` | Bun | Validates `package.json` exports and metadata (`scripts/validate-package-json.cjs`) |
| `bun run check-benchmark-schema` | Bun | Validates benchmark result markdown tables (`scripts/check-benchmark-schema.js`) |
| `bun run typecheck` | Bun (`tsc`) | Type-checks source (`tsconfig.json`) and public type tests (`tests/types/tsconfig.json`) |
| `bun test` | **Bun** | Primary unit, integration, and Bun-specific test suite |
| `bun run test:compat` | **Node / Jest** (`jest --runInBand`) | Node.js CommonJS/ESM compatibility suite |
| `bun run build` | Bun (`tsup`) | Compiles ESM/CJS bundles and `.d.ts` files into `dist/` |
| `bun run check-bundle-size` | Bun (`bun build`) | Verifies built root `zario` (`dist/index.js`) stays within budget (`<= 12,800 B` minified, `<= 5,100 B` gzip) and reports `zario/full` (`dist/full.js`) size |
| `bun run check:packed-exports` | Node | Packs the tarball, installs it in a temporary project, and checks ESM, CommonJS, declarations and the CLI. Use `node scripts/check-packed-exports.mjs --bun` to include Bun |

> **Important:** Run `bun run build` **before** `bun run check-bundle-size` and `bun run check:packed-exports`, because both use the compiled files from `dist/`.

### Environment-Specific Notes

- **Node compatibility (`test:compat`)** runs Jest in-band (`jest --runInBand`) against Node's runtime behavior; keep Node 22 installed alongside Bun so both runtimes are exercised.
- **Native Bun tests (`bun test`)** cover Bun-specific code paths (including `tests/bun/`) that Jest under Node does not run.
- **Network/socket tests** (such as syslog or local WebSocket tests) bind loopback ports locally; sandboxed environments that disallow loopback sockets may fail those tests even when library code is healthy. Report any environment-specific skips or failures honestly in your PR description rather than hiding them.
- **Windows path/shell differences:** scripts in `package.json` invoke Bun directly, so running them via `bun run ...` works across macOS, Linux, and Windows; shell-only commands in troubleshooting below assume POSIX `mv`/`/tmp`.

<br/>

## Project Structure

```text
/
├── docs/                # Documentation (including docs/roadmap.md)
├── src/                 # TypeScript source code
│   ├── core/            # Core logger, levels, formatting, queues
│   ├── transports/      # Built-in transports (Console, File, HTTP, Syslog, etc.)
│   ├── filters/         # Log filtering primitives
│   ├── aggregation/     # Log aggregation helpers
│   ├── structured/      # Structured logging extensions
│   ├── context/         # Async/contextual logging helpers
│   ├── otel/            # OpenTelemetry integration
│   ├── types/           # Shared TypeScript types
│   ├── utils/           # Redaction, formatting, and internal utilities
│   ├── index.ts         # Root lean core entry point (`zario`)
│   ├── logger.ts        # Lean logger-only alias (`zario/logger`)
│   ├── full.ts          # Full-featured entry point (`zario/full`)
│   ├── encryption.ts    # JWE log encryption (`zario/encryption`)
│   ├── queue.ts         # Queue providers (`zario/queue`)
│   ├── integrity.ts     # Tamper-evident audit logs (`zario/integrity`)
│   └── cli.ts           # CLI helper
├── tests/               # Bun unit/integration tests, Jest compat tests, and `tests/types/`
├── scripts/             # Build, schema, and bundle-size verification scripts
├── benchmarks/          # Performance benchmarks
├── examples/            # Usage examples (see issue #89 for recipes)
├── package.json         # Exports map, dependencies, and scripts
└── tsconfig.json        # TypeScript configuration
```

<br/>

## Selecting an Issue & Submitting a Focused PR

1. **Pick a Scoped Issue**
   Browse [open issues](https://github.com/Dev-Dami/zario/issues) or the [Roadmap](docs/roadmap.md). If you plan to change a public API or introduce a breaking change, discuss it on the issue before implementing.
2. **Reproduce First**
   Write a minimal failing test (for example in `tests/regressions.test.ts` or the matching module test file) and confirm it fails with `bun test <path>` before editing `src/`.
3. **Keep the Diff Focused**
   Solve one issue per PR. Follow TypeScript strict typing, match existing ESLint rules (`bun run lint`), and add tests for every behavior change.
4. **Create a Branch & Use Conventional Commits**
   ```bash
   git checkout -b fix/short-description
   git commit -m "fix: brief description of the change"
   ```
   Supported prefixes: `feat:`, `fix:`, `docs:`, `style:`, `refactor:`, `test:`, `chore:`.
5. **Run Relevant Checks & Open the PR**
   Run `bun run lint`, `bun run typecheck`, `bun test`, `bun run test:compat`, `bun run build`, and `bun run check-bundle-size` before pushing. Link the issue in your PR description (e.g., `Closes #123`) and list the exact checks you ran (including any environment-specific caveats).

<br/>

## Community

Have questions or want to discuss ideas? Join the conversation on [GitHub Discussions](https://github.com/Dev-Dami/zario/discussions).

---

By contributing, you agree that your contributions will be licensed under the **MIT License**.

## Bun Dependency Troubleshooting

`bun.lock` is authoritative. Use `bun install --frozen-lockfile`; do not overlay
an npm install on this tree. `bunfig.toml` selects isolated dependency installs.
The native tests include a Chalk/ANSI compatibility regression check.

A previously mixed installation can corrupt cached package manifests (for
example, `ansi-styles@4.3.0` containing a `6.2.3` manifest). A nested npm-style
override cannot fix that and is unsupported by Bun. If the cache is corrupted,
start from a fresh dependency tree and a fresh cache directory:

```bash
mv node_modules node_modules.before-repair
bun install --frozen-lockfile --cache-dir /tmp/zario-clean-bun-cache --backend copyfile
bun test
bun run test:compat
```

Use an unused backup/cache path if those paths already exist. After verification,
remove the old dependency backup at your discretion. No edits to installed
package code or package manifests are required.

See [Bun overrides](https://bun.com/docs/pm/overrides) and
[isolated installs](https://bun.com/docs/pm/isolated-installs).
