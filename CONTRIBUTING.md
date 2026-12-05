<div align="center">

<a id="top"></a>

# Contributing to Zario

## We're thrilled you're here and excited to see you contribute!

</div>

<br/>

Welcome to the `Zario` community! We believe in the power of collaboration and appreciate every contribution, from a simple typo fix to a major new feature. This guide will help you get started and ensure a smooth and positive experience.

<br/>

![separator](https://raw.githubusercontent.com/andreasbm/readme/master/assets/lines/rainbow.png)

<br/>

## How You Can Contribute

There are many ways to contribute to the project, and we welcome all of them!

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
<sub>Found a typo?</sub><br/>
<a href="https://github.com/Dev-Dami/zario/pulls">Submit PR →</a>
</td>
<td width="25%" align="center">
<strong>Write Code</strong><br/>
<sub>Ready to get started?</sub><br/>
<a href="#-development-setup">Start here →</a>
</td>
</tr>
</table>

<br/>

![separator](https://raw.githubusercontent.com/andreasbm/readme/master/assets/lines/rainbow.png)

<br/>

## Development Setup

Ready to start coding? Here’s how to set up `Zario` for local development.

1.  **Fork the Repository**
    Click the "Fork" button at the top right of the [main repository page](https://github.com/Dev-Dami/zario). This creates your own copy of the project.

2.  **Clone Your Fork**
    Clone your forked repository to your local machine.
    ```bash
    git clone https://github.com/<your-username>/zario.git
    cd zario
    ```

    Replace `<your-username>` with your GitHub username.

3.  **Install Dependencies**
    Use Bun and the committed `bun.lock`. The isolated linker keeps different
    ANSI dependency versions separate; do not mix package managers in this tree.
    ```bash
    bun install --frozen-lockfile
    ```

4.  **Run the Build**
    The project is written in TypeScript and needs to be compiled into JavaScript.
    ```bash
    bun run build
    ```

    After building, `bun run check:packed-exports` packs the tarball, installs it in a temporary
    project outside the checkout, and checks ESM, CommonJS, declarations and the CLI. Use
    `node scripts/check-packed-exports.mjs --bun` to include Bun's ESM import path.

5.  **Run Tests**
    Make sure everything is working as expected by running the test suite.
    ```bash
    bun test
    bun run test:compat
    ```

6.  **Run Benchmark Schema Check**
    Ensure the markdown benchmark results table schemas are consistent.
    ```bash
    bun run check-benchmark-schema
    ```

7.  **Run Bundle Size Smoke Check**
    Compare and verify that the bundle size of the lean `zario/logger` entrypoint is smaller than the root entrypoint.
    ```bash
    bun run check-bundle-size
    ```
    This script will compile minimal fixtures for both entrypoints and fail with exit code 1 if the lean entrypoint size is not strictly smaller.

<br/>

## Project Structure

Here's a map of the `Zario` codebase to help you find your way around.

```bash
/
├── docs/                # 📚 Documentation files for the library
├── src/                 # TypeScript source code
│   ├── core/            # Core logic: Logger, Formatter, etc.
│   ├── transports/      # Handles log output destinations (Console, File)
│   ├── utils/           # Helper utilities (e.g., color and time formatting)
│   ├── types/           # Shared TypeScript interfaces and type definitions
│   └── index.ts         # Main entry point that exports the public API
├── tests/               # Unit and integration tests
├── examples/            # Example usage scripts
├── package.json         # Project dependencies and scripts
└── tsconfig.json        # TypeScript compiler configuration
```

<br/>

## Coding Guidelines

To keep the codebase consistent and easy to read, please follow these guidelines:

-   **TypeScript First**: All new code should be written in TypeScript with strong typing.
-   **Code Style**: We use ESLint for code linting. Please run `bun run lint` before committing to ensure your code matches the project's style.
-   **Comments**: Write comments for complex logic. Well-documented code is easier for everyone to understand and maintain.
-   **Tests**: All new features and bug fixes **must** be accompanied by tests. This ensures stability and prevents future regressions.

<br/>

## Submitting a Pull Request

Ready to share your work? Follow these steps to submit a pull request (PR).

1.  **Create a Branch**: Start from the `main` branch and create a new, descriptive branch for your changes.
    ```bash
    # Example for a new feature
    git checkout -b feat/your-awesome-feature

    # Example for a bug fix
    git checkout -b fix/bug-description
    ```
2.  **Commit Your Changes**: Make your changes and commit them with a descriptive message. We follow the [Conventional Commits](https://www.conventionalcommits.org/) specification, which helps us automate releases and generate changelogs.
    -   `feat:` for new features.
    -   `fix:` for bug fixes.
    -   `docs:` for documentation changes.
    -   `style:` for code style changes (formatting, etc.).
    -   `refactor:` for code refactoring without changing functionality.
    -   `test:` for adding or fixing tests.
    -   `chore:` for build process or auxiliary tool changes.

    ```bash
    git commit -m "feat: add support for custom log levels with colors"
    ```

3.  **Push to Your Fork**:
    ```bash
    git push origin feat/your-awesome-feature
    ```

4.  **Create the Pull Request**: Open a pull request from your fork's branch to the `main` branch of the Dev-Dami/zario repository.

5.  **Describe Your PR**: Provide a clear title and a detailed description of your changes. If your PR addresses an open issue, link to it (e.g., `Closes #123`).

Once submitted, we'll review your PR, provide feedback, and merge it when it's ready. Thank you for your contribution!

<br/>

![separator](https://raw.githubusercontent.com/andreasbm/readme/master/assets/lines/rainbow.png)

<br/>

## Community

Have questions or want to discuss ideas? Join the conversation on our [GitHub Discussions](https://github.com/Dev-Dami/zario/discussions) page!

---

By contributing, you agree that your contributions will be licensed under the **MIT License**.

## Bun dependency troubleshooting

`bun.lock` is authoritative. Use `bun install --frozen-lockfile`; do not overlay
an npm install on this tree. `bunfig.toml` selects isolated dependency installs.
The native tests include a Chalk/ANSI compatibility regression check.

A previously mixed installation had corrupted cached package manifests (for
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
