# AGENTS.md

This file documents the automated CI checks defined in `.github/workflows/ci.yml` and the exact commands to reproduce every check locally.

## Prerequisites

- **Node.js**: `>=22.13.0` (CI pins Node.js `22`).
- **No external API keys required**: All CI checks run offline/locally without Gemini, DeepSeek, or OpenAI credentials.

## Installing Dependencies

Install locked dependencies from `package-lock.json` while avoiding global libvips conflicts:

```sh
SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci
```

Alternatively, `npm run install:ci` runs `scripts/install-ci.mjs` (which defaults to the domestic mirror in `scripts/download-sources.conf`). To use the public npm registry with `scripts/install-ci.mjs` or `scripts/local.mjs`, set:

```sh
LECTUREFLOW_NPM_REGISTRY=https://registry.npmjs.org/
```

## CI Checks and Local Commands

### 1. Quality & Build (`quality-and-build` on `ubuntu-latest`)

Runs TypeScript type checking, ESLint, production build, and release hygiene validation (`scripts/verify-release.mjs`, which strips local sidecars and scans `dist/` for leaked secrets or `.env` files):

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

### 3. Local MCP Smoke Test (`mcp-smoke` on `ubuntu-latest`)

Verifies local server bootstrap, `/api/health`, stdio MCP JSON-RPC protocol, shared classroom reads, and idempotent analysis writeback via `scripts/test-local-integration.mjs`:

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

# 4. Run the local MCP integration smoke test
npm run test:local

# 5. Stop the local server cleanly
kill -TERM "$SERVER_PID"
```

## Full Local Verification Sequence

Before opening or updating a pull request, run:

```sh
SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run verify:release
```

Then run the `mcp-smoke` sequence above to verify local server startup and stdio MCP integration end-to-end.
