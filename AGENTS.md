# AGENTS.md

This file documents the automated CI checks defined in `.github/workflows/ci.yml`, the local verification checks for `lectureflow`, and the pre-commit hooks enforced in this repository.

## Prerequisites

- **Node.js**: `>=22.13.0` (see `engines.node` in `package.json`; CI pins Node.js `22`).
- **No external API keys required**: All CI and required local checks run offline/locally without Gemini, DeepSeek, or OpenAI credentials.

## Installing Dependencies

Install locked dependencies from `package-lock.json` while avoiding global libvips conflicts:

```sh
SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci
```

Alternatively, `npm run install:ci` runs `scripts/install-ci.mjs` (which defaults to the domestic mirror in `scripts/download-sources.conf`). To use the public npm registry with `scripts/install-ci.mjs` or `scripts/local.mjs`, set:

```sh
LECTUREFLOW_NPM_REGISTRY=https://registry.npmjs.org/
```

## Required Local Checks

Run all of the following checks from the repository root and confirm each exits with code `0`:

| Command | Purpose | Pass Criteria |
| --- | --- | --- |
| `npm run typecheck` | Runs `tsc --noEmit` across the TypeScript project. | Exits `0` with zero type errors. |
| `npm run lint` | Runs ESLint across the repository (including `build/` Vite and Worker source files) with `--max-warnings=0`. | Exits `0` with zero errors and zero warnings. |
| `npm test` | Runs the Node.js unit test suite (`node --test`). | Exits `0` with all tests passing. |
| `npm run test:endurance` | Runs the accelerated virtual-clock endurance suite (`node --test scripts/endurance.test.mjs`) offline without external API keys. | Exits `0` with all tests passing. |
| `npm run build` | Builds the application and Cloudflare Worker bundles via `scripts/run-framework.mjs build`. | Exits `0` and produces `dist/`. |
| `npm run verify:release` | Runs `node scripts/verify-release.mjs` to strip local sidecars and audit `dist/` for leaked runtime secrets or local environment files (`.env`, `.dev.vars`). | Exits `0` and prints `PASS release output contains no configured API keys or local environment files.` |

## CI Checks and Local Commands

### 1. Quality & Build (`quality-and-build` on `ubuntu-latest`)

Runs TypeScript type checking, strict ESLint (`--max-warnings=0`, including `build/`), production build, and release hygiene validation:

```sh
npm run typecheck
npm run lint
npm run build
npm run verify:release
```

### 2. Multi-OS Unit Tests (`unit-tests` on `ubuntu-latest` and `windows-latest`)

Runs the `node --test` unit test suite configured in `package.json` (covering audio, semantic processing, translation and streaming, connection handling, save queue, local runtime, MCP configuration, and installer/uninstaller behavior):

```sh
npm test
```

- On Linux/macOS, Windows-only PowerShell uninstall tests in `scripts/installers.test.mjs` are skipped automatically (`process.platform !== 'win32'`).
- On Windows (`windows-latest`), the full unit test suite executes, including the Windows-only PowerShell uninstall tests in `scripts/installers.test.mjs`.

### 3. Simulated Endurance Suite (`endurance-tests` on `ubuntu-latest` and `windows-latest`)

Runs the accelerated simulated 2.5-hour endurance and interruption-matrix suite in `scripts/endurance.test.mjs` (clean baseline plus five isolated single-fault scenarios over real failover, key-pool, journal, save-queue, and disposable file-backed SQLite reopen paths, running offline without external API keys):

```sh
npm run test:endurance
```

### 4. Local MCP Smoke Test (`mcp-smoke` on `ubuntu-latest`)

Verifies local server bootstrap, `/api/health`, stdio MCP JSON-RPC protocol, HTTP API security and concurrency behavior, and official MCP SDK interoperability across `scripts/test-local-integration.mjs`, `scripts/test-integration.mjs`, and `scripts/test-mcp-sdk.mjs` (all offline without external API keys):

```sh
# 1. Build the production bundle
npm run build

# 2. Start the local server in headless mode
LECTUREFLOW_NPM_REGISTRY=https://registry.npmjs.org/ \
  LECTUREFLOW_NPM_CLI="$(node -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$(command -v npm)")" \
  node scripts/local.mjs --no-open --port 5173 &
SERVER_PID=$!

# 3. Wait until /api/health returns HTTP 200
until curl --silent --fail http://127.0.0.1:5173/api/health >/dev/null; do sleep 1; done

# 4. Run the local server, HTTP integration, and MCP SDK suites
npm run test:local
npm run test:integration
npm run test:mcp

# 5. Stop the local server cleanly
kill -TERM "$SERVER_PID"
```

## Optional Runtime Integration Checks

For additional non-CI checks, you can also run:

- `npm run test:downloads` — verifies download/installer scripts.

## Pre-Commit Hook

This repository uses `husky` and `lint-staged` (configured in `package.json` and `.husky/pre-commit`) to automatically run `eslint --max-warnings=0` on staged `*.{js,mjs,cjs,ts,tsx}` files before every commit.

- The `prepare` script (`husky || true`) installs hooks automatically on `npm ci` / `npm install` while remaining safe in non-git or archive installs.
- Do not bypass pre-commit checks with `--no-verify` unless explicitly requested.

## Release Workflow & Local Packaging Check

Tag-triggered releases are automated by `.github/workflows/release.yml`:

- Pushing a semantic version tag matching `v[0-9]+.[0-9]+.[0-9]+` triggers a split-job workflow:
  1. `verify-and-package` (read-only `contents: read`): validates tag parity against `package.json` and `CHANGELOG.md`, runs `npm ci`, `typecheck`, `lint`, `test`, `build`, and `verify:release`, packages versioned `.zip` and `.tar.gz` archives honoring `.gitattributes` line endings (`CRLF` for `.cmd`/`.ps1`, `LF` for `.sh`/`.conf`), generates `SHA256SUMS.txt` and `RELEASE_NOTES.md`, verifies checksums, and uploads staged artifacts.
  2. `publish-release` (`contents: write`, `id-token: write`, `attestations: write`, tag pushes only): downloads staged artifacts, re-verifies `SHA256SUMS.txt`, runs `actions/attest-build-provenance` on the archives and `SHA256SUMS.txt`, and publishes the GitHub Release via `gh release create`.
- `workflow_dispatch` runs `verify-and-package` in dry-run mode (uploading staged artifacts for inspection) and skips `publish-release`.

Before cutting and pushing a release tag (`git tag -a vX.Y.Z -m "Release vX.Y.Z"`), run the local release packaging and checksum verification check:

```sh
# 1. Verify release hygiene after building
npm run build
npm run verify:release

# 2. Validate tag/package.json/CHANGELOG.md parity, build archives, and generate SHA256SUMS.txt
npm run package:release

# 3. Verify generated SHA256 checksums
node scripts/package-release.mjs --verify-only --out-dir release-artifacts
# Or on Linux / macOS:
(cd release-artifacts && sha256sum -c SHA256SUMS.txt)
```

To test metadata validation for a specific candidate tag without writing archives:

```sh
node scripts/package-release.mjs --check-only --tag v1.2.1
```

## Full Local Verification Sequence

Before opening or updating a pull request, run:

```sh
SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci
npm run typecheck
npm run lint
npm test
npm run test:endurance
npm run build
npm run verify:release
```

Then run the `mcp-smoke` sequence above (`npm run test:local`, `npm run test:integration`, and `npm run test:mcp`) to verify local server startup, HTTP API integration checks, and stdio/Streamable HTTP MCP interoperability end-to-end.
