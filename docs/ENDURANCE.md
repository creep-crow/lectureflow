# Endurance Suite & Pre-Release Browser Soak Runbook

LectureFlow includes two complementary long-session verification tools to catch multi-hour regressions across audio capture, translation, persistence, and UI rendering before release:

1. **Accelerated Node.js Endurance Suite (`scripts/endurance.test.mjs`)** — Runs deterministically in CI on pull requests and pushes to `main` in under 60 seconds with zero external API calls.
2. **Playwright Browser Soak Profile (`scripts/soak-browser.mjs`)** — Runs against a local production build in real Chromium before cutting a release tag to capture real `AudioContext` state, DOM node counts, and `performance.memory` JS heap trends.

---

## 1. CI Node.js Endurance Suite (`npm run test:endurance`)

### Run locally

```sh
npm run test:endurance
```

Optionally override the deterministic PRNG seed:

```sh
LECTUREFLOW_ENDURANCE_SEED=12345 npm run test:endurance
```

### What it tests

- **Compiled production modules**: Exercises compiled `lib/gemini-live.ts`, `lib/gemini-chunks.ts`, `lib/fast-translation.ts`, `lib/semantic-translation.ts`, `lib/save-queue.ts`, and `lib/classroom-store.ts`.
- **2.5 virtual hours (~2,000 segments)**: Uses an accelerated deterministic virtual clock so 2.5 virtual hours execute in ~10–15 seconds (under the 60-second CI ceiling on both `ubuntu-latest` and `windows-latest`).
- **Seeded multi-hour fault injection**:
  - Repeated `goAway` signals with 5-minute ephemeral token churn (~30 reconnect cycles).
  - 15s to 60s network outages validating fail-safe stop and clean session recovery.
  - Simulated OS sleep wall-clock jumps (10m–30m) validating active elapsed-time and `offset_ms` accuracy.
  - Sustained continuous speech bursts exceeding `maxWait` followed by natural lulls.
  - Transient save failures validating `drainSaves` draft retention and retry recovery.
- **SQLite persistence (`node:sqlite`)**: Persists all 2,000 segments and grouped translations through `saveSegments` (and `refineTranslations` when revising overlapping windows) backed by `DatabaseSync(":memory:")` with all `drizzle/*.sql` migrations applied.

### Enforced budgets

| Metric | Budget |
| --- | --- |
| Wall-clock runtime | `<= 60,000 ms` |
| Active elapsed time drift across OS sleep jumps | `<= ±5,000 ms` |
| JS heap delta (`heapUsed`) | `<= 128 MiB` |
| Save queue backlog | `<= 150 segments` |
| Draft translation backlog | `<= 80 segments` |
| Refinement backlog | `<= 120 segments` |
| `displaySegments` row identity / coverage violations | `0` |
| SQLite row integrity | Exact `2,000` rows, `0` missing, `0` duplicates, contiguous grouped translations |

CI runs this suite automatically in the `endurance-tests` job of `.github/workflows/ci.yml` on `ubuntu-latest` and `windows-latest`.

---

## 2. Pre-Release Playwright Browser Soak Profile (`scripts/soak-browser.mjs`)

Playwright is intentionally kept isolated from `package.json` and `npm test` so normal unit tests remain fast and dependency-light.

### Prerequisites

1. Build and start LectureFlow locally:

   ```sh
   npm run build
   node scripts/local.mjs --no-open --port 5173
   ```

   Wait until `http://127.0.0.1:5173/api/health` responds with HTTP 200.

2. Ensure Playwright is available (either globally, in a temporary directory, or via `--no-save`):

   ```sh
   # Option A: temporary directory (keeps repo node_modules clean)
   mkdir -p /tmp/lectureflow-soak-pw
   npm --prefix /tmp/lectureflow-soak-pw install playwright-core
   export PLAYWRIGHT_MODULE=/tmp/lectureflow-soak-pw/node_modules/playwright-core/index.mjs

   # Option B: install Chromium via Playwright if system Chrome is not installed
   npx --yes playwright install chromium
   ```

### Run the browser soak profile

Full 2,000-segment accelerated multi-hour soak:

```sh
node scripts/soak-browser.mjs \
  --url http://127.0.0.1:5173 \
  --segments 2000 \
  --goaway-every 67 \
  --sample-every 200 \
  --out soak-browser-report.json \
  --screenshot soak-browser-final.png
```

If using a system Chrome/Chromium binary (e.g. `/usr/bin/google-chrome`):

```sh
node scripts/soak-browser.mjs \
  --url http://127.0.0.1:5173 \
  --executable-path /usr/bin/google-chrome \
  --out soak-browser-report.json
```

### Interpreting the JSON metric report

`soak-browser-report.json` records:

- **`summary.pass` & `summary.budgetViolations`**: Overall pass/fail status against `--max-heap-delta-mb` (default `256 MiB`) and `--max-dom-nodes` (default `60,000`).
- **`summary.baselineHeapMiB` / `peakHeapMiB` / `heapDeltaMiB`**: Real Chromium `performance.memory.usedJSHeapSize` trend across the full stream.
- **`summary.peakDomNodes` & `finalTranscriptRows`**: Total DOM node growth and rendered `.transcript-row` count.
- **`summary.audioContext`**: Real Chromium `AudioContext` lifecycle (`state`, `sampleRate`, `currentTime`, `created`, `closed`, `resumeCalls`, `transitions`).
- **`summary.stream` & `summary.api`**: WebSocket reconnect count, `goAway` cycles injected, `autoReconnects`, `reconnectCapStops` / `reconnectCapRecoveries` (explicitly validating clean stop + `AudioContext` teardown + manual `继续听讲` recovery once `GeminiLive`'s 10/session or 4/min auto-reconnect cap is reached), audio frames transmitted, and mocked API save/translation totals.
- **`samples[]`**: Periodic checkpoint snapshots across `baseline`, `stream`, and `stopped` phases.
