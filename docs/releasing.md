# Releasing

`.github/workflows/release.yml` is the only workflow that publishes to npm. A pushed tag
publishes nothing. Start it from the Actions tab, or with `gh workflow run`.

Before you start, give the new version a heading in `CHANGELOG.md`: `## [1.2.3] - Unreleased`. The
workflow stops if the heading is missing, and puts the release date in place of `Unreleased`.

## Dry run

```bash
gh workflow run release.yml --ref main -f bump=patch -f dry_run=true
```

This checks the npm token, runs the quality checks of CI, and does `bun publish --dry-run`. It does
not push, tag or publish. It works on any branch. The packed tarball smoke test runs on Node 22 and
Bun here. Node 20 and 24 run only in CI, so make sure that CI passed on `main`.

## Stable release

```bash
gh workflow run release.yml --ref main -f bump=patch
```

After the same checks, the workflow bumps the version, pushes the commit and the tag together,
publishes to npm, and creates the GitHub release.

## Release on `next`

Add `-f dist_tag=next`. `npm install zario` still gives the old version, and testers use
`npm install zario@next`. To make that version the default later:

```bash
npm dist-tag add zario@1.2.3 latest
```

## Recover from a failed release

| It stopped | Do this |
|---|---|
| Before the push | Nothing was released. Fix the cause and run it again. |
| After the push, before or during the publish | Run it on the tag: `gh workflow run release.yml --ref v1.2.3 -f bump=none`, with the same `dist_tag`. |
| After the publish | Run the same command. It skips the steps that are done, and creates the GitHub release. |

npm does not accept the same version two times. If a published version is broken, release a
new patch version.

## npm token

The workflow uses the `NPM_TOKEN` repository secret. It stops before it tags if the token is expired
or revoked. It cannot check beforehand that the token may publish `zario`.

To replace the token, create a granular token on npm with read and write access to `zario`. Turn on
"Bypass two-factor authentication", because CI cannot enter a code. Then run
`gh secret set NPM_TOKEN`.
