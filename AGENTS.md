# AGENTS.md

This file documents the local verification checks for `lectureflow`. Run these commands from the repository root before committing or opening a pull request.

## Prerequisites

- Node.js `>=22.13.0` (see `engines.node` in `package.json`).
- Install dependencies with `npm ci` (or `npm run install:ci`).

## Required Local Checks

Run all of the following checks and confirm each exits with code `0`:

| Command | Purpose | Pass Criteria |
| --- | --- | --- |
| `npm run lint` | Runs ESLint across the repository (including `build/` Vite and Worker source files) with `--max-warnings=0`. | Exits `0` with zero errors and zero warnings. |
| `npm run typecheck` | Runs `tsc --noEmit` across the TypeScript project. | Exits `0` with zero type errors. |
| `npm test` | Runs the Node.js unit test suite (`node --test scripts/*.test.mjs`). | Exits `0` with all tests passing. |
| `npm run build` | Builds the application and Cloudflare Worker bundles via `scripts/run-framework.mjs build`. | Exits `0` and produces `dist/`. |
| `node scripts/verify-release.mjs` | Audits `dist/` after `npm run build` to ensure no runtime secrets or local environment files (`.env`, `.dev.vars`) are packaged. | Exits `0` and prints `PASS release output contains no configured API keys or local environment files.` |

## Optional Runtime Integration Checks

When the local server is running (e.g., via `npm start` or `npm run dev`), you can also run:

- `npm run test:integration` — end-to-end HTTP integration checks against the running local server.
- `npm run test:mcp` — verifies stdio and Streamable HTTP MCP endpoints using the official MCP SDK.
- `npm run test:downloads` — verifies download/installer scripts.

## Pre-Commit Hook

This repository uses `husky` and `lint-staged` (configured in `package.json` and `.husky/pre-commit`) to automatically run `eslint --max-warnings=0` on staged `*.{js,mjs,cjs,ts,tsx}` files before every commit.

- The `prepare` script (`husky || true`) installs hooks automatically on `npm ci` / `npm install` while remaining safe in non-git or archive installs.
- Do not bypass pre-commit checks with `--no-verify` unless explicitly requested.
