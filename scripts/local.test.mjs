import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable, PassThrough } from 'node:stream';
import { Miniflare, Log, LogLevel } from 'miniflare';
import ts from 'typescript';
import { spawn } from 'node:child_process';
import { backupLocalD1Database, inferLegacyMigrations, localD1SqlitePath, prepareDatabase, restoreLocalDatabase } from './local-db.mjs';
import { allowedLocalRequest, loadOrCreateLocalSecret, safeReturn, startLocalServer } from './local-server.mjs';
import { acquireSetupLock, root, runNode, runtime, startNode, stopChild, validatePort, waitForBackendExit } from './local-core.mjs';
import { trackLocalProcess } from './local-process.mjs';
import { loadLocalWorkerBindings } from './local-worker.mjs';
import { runStdioBridge } from './mcp-stdio.mjs';

const columns = {
  classrooms: ['id', 'owner', 'title', 'created_at', 'notes', 'revision'],
  segments: ['seq', 'id', 'classroom_id', 'owner', 'offset_ms', 'english', 'chinese'],
  analyses: ['id', 'classroom_id', 'owner', 'title', 'content', 'created_at'],
};
const indexes = ['idx_analyses_classroom_created', 'idx_classrooms_owner_created', 'segments_id_unique', 'idx_segments_classroom_seq'];
test('empty database has no legacy migrations to baseline', () => {
  assert.deepEqual(inferLegacyMigrations({ classrooms: [], segments: [], analyses: [] }, []), []);
});
test('old manual schema is recognized without replaying destructive CREATE statements', () => {
  assert.deepEqual(inferLegacyMigrations(columns, indexes), ['0000_rapid_vulture.sql']);
  assert.deepEqual(inferLegacyMigrations({ ...columns, segments: [...columns.segments, 'translation_group'], classrooms: [...columns.classrooms, 'deleted_at'] }, indexes), ['0000_rapid_vulture.sql', '0001_colorful_changeling.sql', '0002_confused_shadowcat.sql']);
  assert.deepEqual(
    inferLegacyMigrations(
      {
        ...columns,
        segments: [...columns.segments, 'translation_group', 'translation_anchor_id'],
        classrooms: [...columns.classrooms, 'deleted_at', 'segments_revision'],
      },
      [
        ...indexes,
        'idx_segments_classroom_anchor',
        'idx_analyses_owner_classroom_created',
        'idx_classrooms_owner_active_created',
        'idx_classrooms_owner_trash_deleted',
        'idx_segments_owner_classroom_seq',
      ],
    ),
    [
      '0000_rapid_vulture.sql',
      '0001_colorful_changeling.sql',
      '0002_confused_shadowcat.sql',
      '0003_warm_toad.sql',
      '0004_perfect_obadiah_stane.sql',
      '0005_easy_cobalt_man.sql',
    ],
  );
});
test('partial schema or missing unique index stops migration without deleting data', () => {
  assert.throws(() => inferLegacyMigrations({ ...columns, analyses: [] }, indexes), /结构不完整/);
  assert.throws(() => inferLegacyMigrations(columns, indexes.filter(value => value !== 'segments_id_unique')), /结构不完整/);
});
test('local boundary rejects DNS rebinding, remote sockets and cross-site writes', () => {
  const request = { headers: { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(allowedLocalRequest(request, 5173), true);
  for (const headers of [{ ...request.headers, host: 'evil.example:5173' }, { ...request.headers, origin: 'https://evil.example' }, { ...request.headers, 'sec-fetch-site': 'cross-site' }]) assert.equal(allowedLocalRequest({ ...request, headers }, 5173), false);
  assert.equal(allowedLocalRequest({ ...request, socket: { remoteAddress: '10.0.0.1' } }, 5173), false);
});
test('local login return path cannot redirect to an external site or auth loop', () => {
  for (const value of ['https://evil.example', '//evil.example', '/\\evil.example', '/signin-with-chatgpt', '/signout-with-chatgpt', '/callback']) assert.equal(safeReturn(value), '/');
  assert.equal(safeReturn('/records?search=math'), '/records?search=math');
});
test('port validation preserves explicit ports and rejects privileged or invalid values', () => {
  assert.equal(validatePort('5180'), 5180);
  for (const value of ['0', '80', '65536', '5173garbage', 'http://localhost']) assert.throws(() => validatePort(value));
});
test('loadOrCreateLocalSecret persists across restarts with 0600 POSIX permissions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-secret-'));
  try {
    const secretFile = path.join(dir, '.sites-runtime', 'local-session-secret');
    const first = await loadOrCreateLocalSecret(secretFile);
    assert.match(first, /^[0-9a-f]{64}$/);
    const second = await loadOrCreateLocalSecret(secretFile);
    assert.equal(second, first);
    if (process.platform !== 'win32') {
      const info = await stat(secretFile);
      assert.equal(info.mode & 0o777, 0o600);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function bridge(messages, fetchImpl) {
  let output = '';
  await runStdioBridge('http://127.0.0.1:5173', {
    input: Readable.from(messages.map(message => typeof message === 'string' ? message + '\n' : JSON.stringify(message) + '\n')),
    output: new Writable({ write(chunk, encoding, done) { output += chunk; done(); } }), fetchImpl,
  });
  return output.trim().split('\n').filter(Boolean).map(value => JSON.parse(value));
}
const signResponse = () => new Response(null, { status: 302, headers: { 'set-cookie': '__lectureflow_local=test; HttpOnly' } });
test('stdio stays JSON-only, forwards session cookie, preserves IDs and omits notification responses', async () => {
  const requests = [];
  const replies = await bridge([
    { jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 0, method: 'tools/list' },
  ], async (url, options) => {
    if (url.includes('signin')) return signResponse();
    requests.push(options);
    const message = JSON.parse(options.body);
    if (!('id' in message)) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id: message.id, result: message.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: [] } });
  });
  assert.deepEqual(replies.map(value => value.id), ['init', 0]);
  assert.equal(requests[2].headers['MCP-Protocol-Version'], '2025-03-26');
  assert.equal(requests[2].headers.Cookie, '__lectureflow_local=test');
  assert.equal(requests[2].headers.Origin, 'http://127.0.0.1:5173');
});
test('stdio parse errors, invalid batches and backend failures remain structured MCP errors', async () => {
  const replies = await bridge(['{invalid', [], { jsonrpc: '2.0', id: 3, method: 'tools/list' }], async url => {
    if (url.includes('signin')) return signResponse();
    throw new Error('offline');
  });
  assert.deepEqual(replies.map(value => value.error.code), [-32700, -32600, -32000]);
  assert.equal(replies[2].id, 3);
});
test('stdio refuses remote endpoints and unauthenticated local servers', async () => {
  await assert.rejects(() => runStdioBridge('https://evil.example'), /127.0.0.1/);
  await assert.rejects(() => bridge([], async () => new Response(null, { status: 401 })), /无法连接本地课堂/);
});

test('stdio receives cancellation during an in-flight call without blocking another read', async () => {
  const input = new PassThrough();
  let entered, released, aborted = false;
  const started = new Promise(resolve => { entered = resolve; });
  const completed = new Promise(resolve => { released = resolve; });
  const replies = [];
  const running = runStdioBridge('http://127.0.0.1:5173', {
    input,
    output: new Writable({ write(chunk, encoding, done) { replies.push(JSON.parse(chunk)); released(); done(); } }),
    fetchImpl: async (url, options) => {
      if (url.includes('signin')) return signResponse();
      const message = JSON.parse(options.body);
      if (message.id === 'slow') {
        entered();
        return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')); }, { once: true }));
      }
      return Response.json({ jsonrpc: '2.0', id: message.id, result: {} });
    },
  });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 'slow', method: 'tools/call' }) + '\n');
  await started;
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 'fast', method: 'ping' }) + '\n');
  await completed;
  input.end(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'slow' } }) + '\n');
  await running;
  assert.equal(aborted, true);
  assert.deepEqual(replies.map(reply => reply.id), ['fast']);
});

test('stdio orders summary writes and forwards large Chinese payloads with read-only scope', async () => {
  const input = Readable.from([0, 1].map(id => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'save_classroom_analysis', arguments: { content: '中'.repeat(100000) } } }) + '\n'));
  let active = 0, peak = 0, replies = 0;
  await runStdioBridge('http://127.0.0.1:5173', {
    input, readOnly: true,
    output: new Writable({ write(chunk, encoding, done) { assert.ok(JSON.parse(chunk).result); replies++; done(); } }),
    fetchImpl: async (url, options) => {
      if (url.includes('signin')) return signResponse();
      assert.equal(options.headers['x-lectureflow-mcp-read-only'], '1');
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return Response.json({ jsonrpc: '2.0', id: JSON.parse(options.body).id, result: {} });
    },
  });
  assert.equal(replies, 2);
  assert.equal(peak, 1);
});

function transpileForWorker(source, relativeModulePath) {
  const depth = relativeModulePath.split('/').length - 1;
  const prefix = depth ? '../'.repeat(depth) : './';
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  return js.replace(/from\s+(["'])([^"']+)\1/g, (match, quote, specifier) => {
    if (specifier === 'zod') return `from ${quote}${prefix}zod/index.js${quote}`;
    if (specifier.startsWith('@/')) {
      const target = specifier.slice(2);
      return `from ${quote}${prefix}${target}.js${quote}`;
    }
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      if (!/\.(m?js|json)$/.test(specifier)) return `from ${quote}${specifier}.js${quote}`;
    }
    return match;
  });
}

async function buildTranslationWorkerModules() {
  const tsFiles = [
    ['lib/server.ts', 'lib/server.js'],
    ['lib/execution-context.ts', 'lib/execution-context.js'],
    ['lib/classroom-types.ts', 'lib/classroom-types.js'],
    ['lib/translation-config.ts', 'lib/translation-config.js'],
    ['lib/translation-stream.ts', 'lib/translation-stream.js'],
    ['lib/translation-stream-response.ts', 'lib/translation-stream-response.js'],
    ['lib/translation-provider.ts', 'lib/translation-provider.js'],
    ['lib/semantic-translation.ts', 'lib/semantic-translation.js'],
    ['lib/provider-usage.ts', 'lib/provider-usage.js'],
    ['lib/usage-store.ts', 'lib/usage-store.js'],
    ['app/api/translate/models/route.ts', 'app/api/translate/models/route.js'],
    ['app/api/translate/route.ts', 'app/api/translate/route.js'],
  ];
  const modules = [
    {
      type: 'ESModule',
      path: 'worker.js',
      contents: [
        'import { envVar } from "./lib/server.js";',
        'import { POST as modelsPost } from "./app/api/translate/models/route.js";',
        'import { POST as translatePost } from "./app/api/translate/route.js";',
        'export default {',
        '  async fetch(request) {',
        '    const url = new URL(request.url);',
        '    if (url.pathname === "/__runtime") {',
        '      return Response.json({',
        '        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,',
        '        allowedHosts: envVar("TRANSLATION_ALLOWED_HOSTS") ?? null,',
        '      });',
        '    }',
        '    if (url.pathname === "/api/translate/models") return modelsPost(request);',
        '    if (url.pathname === "/api/translate") return translatePost(request);',
        '    return new Response("not found", { status: 404 });',
        '  },',
        '};',
      ].join('\n'),
    },
  ];
  for (const [srcRelative, outRelative] of tsFiles) {
    const source = await readFile(path.join(root, srcRelative), 'utf8');
    modules.push({
      type: 'ESModule',
      path: outRelative,
      contents: transpileForWorker(source, outRelative),
    });
  }
  const zodRoot = path.join(root, 'node_modules/zod');
  modules.push({
    type: 'ESModule',
    path: 'zod/index.js',
    contents: await readFile(path.join(zodRoot, 'index.js'), 'utf8'),
  });
  async function collectZod(relativeDir) {
    const dir = path.join(zodRoot, relativeDir);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const childRel = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) await collectZod(childRel);
      else if (entry.name.endsWith('.js')) {
        modules.push({
          type: 'ESModule',
          path: `zod/${childRel}`,
          contents: await readFile(path.join(zodRoot, childRel), 'utf8'),
        });
      }
    }
  }
  await collectZod('v3');
  return modules;
}

async function withOfflineLocalWorker(envText, fn) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-worker-env-'));
  const envPath = path.join(tempDir, '.env');
  await writeFile(envPath, envText, 'utf8');
  const bindings = await loadLocalWorkerBindings({}, envPath);
  const modules = await buildTranslationWorkerModules();
  const outboundCalls = [];
  const worker = new Miniflare({
    modules,
    compatibilityDate: '2026-05-15',
    compatibilityFlags: ['nodejs_compat'],
    bindings,
    cf: false,
    log: new Log(LogLevel.ERROR),
    logRequests: false,
    telemetry: { enabled: false },
    async outboundService(request) {
      outboundCalls.push({ method: request.method, url: request.url });
      if (request.url.endsWith('/models')) {
        return Response.json({ data: [{ id: 'custom-translate-model' }] });
      }
      if (request.url.endsWith('/chat/completions')) {
        return Response.json({
          choices: [{ message: { content: '你好，世界。' }, finish_reason: 'stop' }],
        });
      }
      return new Response('unexpected outbound route', { status: 404 });
    },
  });
  try {
    await worker.ready;
    await fn({ worker, bindings, outboundCalls });
  } finally {
    await worker.dispose();
    await rm(tempDir, { recursive: true, force: true });
  }
}

function localWorkerTranslationRequest(pathname, payload) {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://127.0.0.1',
      'oai-authenticated-user-id': 'local_seedy',
      'x-translation-key': 'sk-test-custom-key',
    },
    body: JSON.stringify(payload),
  };
}

test('local worker forwards TRANSLATION_ALLOWED_HOSTS from .env for models and translation while rejecting unlisted hosts', async () => {
  await withOfflineLocalWorker(
    'GEMINI_API_KEY=gemini-local-test\nDEEPSEEK_API_KEY=deepseek-local-test\nTRANSLATION_ALLOWED_HOSTS=gateway.example.com\n',
    async ({ worker, bindings, outboundCalls }) => {
      assert.equal(bindings.TRANSLATION_ALLOWED_HOSTS, 'gateway.example.com');
      const runtimeRes = await worker.dispatchFetch('http://127.0.0.1/__runtime');
      const runtimeInfo = await runtimeRes.json();
      assert.equal(runtimeInfo.userAgent, 'Cloudflare-Workers');
      assert.equal(runtimeInfo.allowedHosts, 'gateway.example.com');

      const modelsRes = await worker.dispatchFetch(
        'http://127.0.0.1/api/translate/models',
        localWorkerTranslationRequest('/api/translate/models', {
          protocol: 'openai',
          baseUrl: 'https://gateway.example.com/v1',
        }),
      );
      assert.equal(modelsRes.status, 200);
      assert.deepEqual(await modelsRes.json(), { models: ['custom-translate-model'] });

      const translateRes = await worker.dispatchFetch(
        'http://127.0.0.1/api/translate',
        localWorkerTranslationRequest('/api/translate', {
          protocol: 'openai',
          baseUrl: 'https://gateway.example.com/v1',
          model: 'custom-translate-model',
          text: 'Hello world.',
          stream: false,
        }),
      );
      assert.equal(translateRes.status, 200);
      assert.deepEqual(await translateRes.json(), { translation: '你好，世界。' });
      assert.deepEqual(outboundCalls, [
        { method: 'GET', url: 'https://gateway.example.com/v1/models' },
        { method: 'POST', url: 'https://gateway.example.com/v1/chat/completions' },
      ]);

      outboundCalls.length = 0;
      const blockedModelsRes = await worker.dispatchFetch(
        'http://127.0.0.1/api/translate/models',
        localWorkerTranslationRequest('/api/translate/models', {
          protocol: 'openai',
          baseUrl: 'https://unlisted.example.com/v1',
        }),
      );
      assert.equal(blockedModelsRes.status, 400);
      assert.match((await blockedModelsRes.json()).error, /TRANSLATION_ALLOWED_HOSTS/);

      const blockedTranslateRes = await worker.dispatchFetch(
        'http://127.0.0.1/api/translate',
        localWorkerTranslationRequest('/api/translate', {
          protocol: 'openai',
          baseUrl: 'https://unlisted.example.com/v1',
          model: 'custom-translate-model',
          text: 'Hello world.',
          stream: false,
        }),
      );
      assert.equal(blockedTranslateRes.status, 400);
      assert.match((await blockedTranslateRes.json()).error, /TRANSLATION_ALLOWED_HOSTS/);
      assert.equal(outboundCalls.length, 0);
    },
  );
});

test('local worker keeps default official-host restriction when TRANSLATION_ALLOWED_HOSTS is empty or unset in .env', async () => {
  await withOfflineLocalWorker(
    'DEEPSEEK_API_KEY=deepseek-local-test\nTRANSLATION_ALLOWED_HOSTS=\n',
    async ({ worker, bindings, outboundCalls }) => {
      assert.equal(bindings.TRANSLATION_ALLOWED_HOSTS, undefined);
      const runtimeInfo = await (await worker.dispatchFetch('http://127.0.0.1/__runtime')).json();
      assert.equal(runtimeInfo.userAgent, 'Cloudflare-Workers');
      assert.equal(runtimeInfo.allowedHosts, null);

      const blockedModelsRes = await worker.dispatchFetch(
        'http://127.0.0.1/api/translate/models',
        localWorkerTranslationRequest('/api/translate/models', {
          protocol: 'openai',
          baseUrl: 'https://gateway.example.com/v1',
        }),
      );
      assert.equal(blockedModelsRes.status, 400);
      assert.match((await blockedModelsRes.json()).error, /仅允许访问官方翻译接口/);

      const blockedTranslateRes = await worker.dispatchFetch(
        'http://127.0.0.1/api/translate',
        localWorkerTranslationRequest('/api/translate', {
          protocol: 'openai',
          baseUrl: 'https://gateway.example.com/v1',
          model: 'custom-translate-model',
          text: 'Hello world.',
          stream: false,
        }),
      );
      assert.equal(blockedTranslateRes.status, 400);
      assert.match((await blockedTranslateRes.json()).error, /仅允许访问官方翻译接口/);
      assert.equal(outboundCalls.length, 0);

      const officialModelsRes = await worker.dispatchFetch(
        'http://127.0.0.1/api/translate/models',
        localWorkerTranslationRequest('/api/translate/models', {
          protocol: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
        }),
      );
      assert.equal(officialModelsRes.status, 200);
      assert.deepEqual(outboundCalls, [
        { method: 'GET', url: 'https://api.deepseek.com/v1/models' },
      ]);
    },
  );
});

async function allocateTestPort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('startLocalServer supervises worker exits with automatic restart, returns 503 while restarting, recovers stale 401 cookie, and stops on close()', async () => {
  const port = await allocateTestPort();
  const stubScript = [
    'const http = require("node:http");',
    'const workerPort = Number(process.argv[1]);',
    'const generation = Number(process.argv[2]);',
    'const srv = http.createServer((req, res) => {',
    '  res.writeHead(200, { "Content-Type": "application/json" });',
    '  if (req.url === "/api/health") { res.end(JSON.stringify({ application: "lectureflow", generation })); return; }',
    '  res.end(JSON.stringify({ ok: true, generation, user: req.headers["oai-authenticated-user-id"] || "" }));',
    '});',
    'srv.listen(workerPort, "127.0.0.1");',
  ].join(' ');

  let spawns = 0;
  const started = await startLocalServer(port, {
    configPath: 'unused',
    baseBackoffMs: 60,
    maxBackoffMs: 200,
    healthPollMs: 25,
    healthAttempts: 80,
    spawnWorker: (workerPort) => {
      spawns++;
      return spawn(process.execPath, ['-e', stubScript, String(workerPort), String(spawns)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  });

  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(spawns, 1);

    // Stale cookie returns 401 -> fetching /signin-with-chatgpt?return_to=%2F recovers session cookie
    const staleRes = await fetch(`${base}/api/ping`, {
      headers: { cookie: '__lectureflow_local=stale-secret' },
    });
    assert.equal(staleRes.status, 401);

    const signinRes = await fetch(`${base}/signin-with-chatgpt?return_to=%2F`, {
      redirect: 'manual',
    });
    assert.equal(signinRes.status, 302);
    const setCookie = signinRes.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('__lectureflow_local='));
    const cookie = setCookie.split(';')[0];

    const authedRes = await fetch(`${base}/api/ping`, { headers: { cookie } });
    assert.equal(authedRes.status, 200);
    assert.deepEqual(await authedRes.json(), { ok: true, generation: 1, user: 'local_seedy' });

    // Kill worker process abruptly and confirm HTTP listener stays open, returns 503, then restarts automatically
    const firstWorker = started.backend;
    const exited = once(firstWorker, 'exit');
    firstWorker.kill('SIGKILL');
    await exited;

    const restartingHealth = await fetch(`${base}/api/health`);
    assert.equal(restartingHealth.status, 503);
    assert.equal((await restartingHealth.json()).ready, false);

    // Wait for supervised restart to become ready
    let recovered = false;
    for (let i = 0; i < 60; i++) {
      const h = await fetch(`${base}/api/health`);
      if (h.status === 200) {
        const body = await h.json();
        if (body.ready === true) {
          recovered = true;
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.equal(recovered, true, 'Expected supervised worker to recover and restore ready=true');
    assert.equal(spawns, 2);
    assert.notEqual(started.backend, firstWorker);

    const afterRestartRes = await fetch(`${base}/api/ping`, { headers: { cookie } });
    assert.equal(afterRestartRes.status, 200);
    assert.deepEqual(await afterRestartRes.json(), { ok: true, generation: 2, user: 'local_seedy' });
  } finally {
    await started.close();
  }

  // Confirm close() prevents any further restarts
  const spawnsAtClose = spawns;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(spawns, spawnsAtClose);
});

function waitForLine(stream, expected, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      stream.off('data', onData);
      reject(new Error(`Timed out waiting for "${expected}" (got: ${buffer})`));
    }, timeoutMs);
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      for (const line of lines) {
        if (line.trim().startsWith(expected)) {
          clearTimeout(timer);
          stream.off('data', onData);
          resolve(line.trim());
          return;
        }
      }
    };
    stream.on('data', onData);
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function writeMockWorkerScript(dir) {
  const workerPath = path.join(dir, 'mock-worker.mjs');
  await writeFile(workerPath, `
import http from 'node:http';
const port = Number(process.argv[3]);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ application: 'lectureflow' }));
    return;
  }
  if (req.url === '/api/hold') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('open\\n');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});
server.listen(port, '127.0.0.1');
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    setTimeout(() => {
      server.closeAllConnections();
      server.close(() => process.exit(0));
    }, 80);
  });
}
`, 'utf8');
  return workerPath;
}

test('acquireSetupLock recovers truncated, corrupt, and invalid-PID locks after grace window without leftover temp files', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-lock-test-'));
  const lockPath = path.join(tempDir, 'local-setup.lock');
  try {
    // 1. Fresh zero-byte lock waits for grace window, then reclaims atomically.
    await writeFile(lockPath, '');
    let waited = false;
    const start = Date.now();
    const lock1 = await acquireSetupLock(lockPath, {
      maxAttempts: 20,
      pollMs: 40,
      staleCorruptGraceMs: 120,
      onWait: () => { waited = true; },
    });
    const elapsed = Date.now() - start;
    assert.ok(lock1, 'expected zero-byte lock to be reclaimed');
    assert.equal(waited, true, 'expected fresh truncated lock to wait for grace window');
    assert.ok(elapsed >= 80, `expected grace wait before reclaim, got ${elapsed}ms`);
    const lockData = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.equal(lockData.pid, process.pid);
    const entries = await readdir(tempDir);
    assert.deepEqual(entries, ['local-setup.lock']);
    await lock1.release();
    await assert.rejects(() => access(lockPath));

    // 2. Aged corrupt JSON and invalid PID locks reclaim immediately.
    for (const payload of ['{truncated', JSON.stringify({ pid: 'invalid' }), JSON.stringify({ pid: 0 })]) {
      await writeFile(lockPath, payload);
      const past = new Date(Date.now() - 10_000);
      await utimes(lockPath, past, past);
      const reclaimed = await acquireSetupLock(lockPath, {
        maxAttempts: 5,
        pollMs: 50,
        staleCorruptGraceMs: 2000,
      });
      assert.ok(reclaimed, `expected corrupt lock (${payload}) to be reclaimed`);
      assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).pid, process.pid);
      await reclaimed.release();
    }

    // 3. Dead PID lock reclaims immediately without waiting for corrupt grace window.
    const shortChild = startNode(['-e', 'process.exit(0)']);
    await once(shortChild, 'exit');
    await writeFile(lockPath, JSON.stringify({ pid: shortChild.pid }));
    const deadReclaimed = await acquireSetupLock(lockPath, {
      maxAttempts: 5,
      pollMs: 50,
      staleCorruptGraceMs: 60_000,
    });
    assert.ok(deadReclaimed, 'expected dead PID lock to be reclaimed immediately');
    await deadReclaimed.release();

    // 4. Live PID lock is respected and short-circuits when shouldStop() returns true.
    await writeFile(lockPath, JSON.stringify({ pid: process.pid }));
    const skipped = await acquireSetupLock(lockPath, {
      maxAttempts: 5,
      pollMs: 20,
      shouldStop: async () => true,
    });
    assert.equal(skipped, null);
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).pid, process.pid);

    // 5. Waiting on a live PID lock stops promptly when aborted via signal.
    const lockAbort = new AbortController();
    const waitStart = Date.now();
    const waitTimer = setTimeout(() => lockAbort.abort(), 50);
    const aborted = await acquireSetupLock(lockPath, {
      maxAttempts: 5,
      pollMs: 5000,
      signal: lockAbort.signal,
    });
    clearTimeout(waitTimer);
    assert.equal(aborted, null);
    assert.ok(Date.now() - waitStart < 1500, 'expected acquireSetupLock to stop promptly on abort');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('stopChild awaits graceful SIGTERM exit and escalates trapped SIGTERM to process-group SIGKILL', async () => {
  if (process.platform === 'win32') {
    const child = startNode(['-e', 'console.log("ready"); setInterval(() => {}, 1000);']);
    await waitForLine(child.stdout, 'ready');
    await stopChild(child, { graceMs: 150, killMs: 2000 });
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    return;
  }

  // 1. Graceful SIGTERM handler is given time to finish cleanly without SIGKILL.
  const graceful = startNode(['-e', 'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 80)); console.log("ready"); setInterval(() => {}, 1000);']);
  await waitForLine(graceful.stdout, 'ready');
  await stopChild(graceful, { graceMs: 2000 });
  assert.equal(graceful.exitCode, 0);
  assert.equal(graceful.signalCode, null);
  assert.equal(isPidAlive(graceful.pid), false);

  // 2. Child that traps SIGTERM and spawns a grandchild is escalated to SIGKILL on its process group.
  const stubborn = startNode([
    '-e',
    'const { spawn } = require("node:child_process"); process.on("SIGTERM", () => {}); const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); console.log("ready:" + gc.pid); setInterval(() => {}, 1000);',
  ]);
  const readyLine = await waitForLine(stubborn.stdout, 'ready:');
  const grandchildPid = Number(readyLine.split(':')[1]);
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  const startedAt = Date.now();
  await stopChild(stubborn, { graceMs: 150, killMs: 2000 });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 100, `expected grace period before SIGKILL escalation, got ${elapsed}ms`);
  assert.equal(stubborn.signalCode, 'SIGKILL');
  assert.equal(isPidAlive(stubborn.pid), false);
  // Allow a brief kernel reap window for the grandchild in the same process group.
  for (let i = 0; i < 20 && isPidAlive(grandchildPid); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(isPidAlive(grandchildPid), false, 'expected grandchild in worker process group to be terminated');
});

test('startLocalServer awaits backend exit in close() and tears down active proxy connections on SIGKILL', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-server-test-'));
  try {
    const workerScript = await writeMockWorkerScript(tempDir);

    // 1. close() awaits graceful backend exit before resolving.
    const port1 = await allocateTestPort();
    const owned1 = await startLocalServer(port1, { configPath: 'unused', workerScript });
    await owned1.close();
    assert.ok(owned1.backend.exitCode !== null || owned1.backend.signalCode !== null, 'backend must have exited before close() resolves');

    // 2. SIGKILL on backend immediately closes active HTTP proxy connections and closes server when restarts are exhausted.
    const port2 = await allocateTestPort();
    const owned2 = await startLocalServer(port2, { configPath: 'unused', workerScript, maxRestarts: 0 });
    const sign = await fetch(`http://127.0.0.1:${port2}/signin-with-chatgpt?return_to=/`, { redirect: 'manual' });
    const cookie = sign.headers.get('set-cookie').split(';')[0];

    const holdConnected = new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port2}/api/hold`, { headers: { Cookie: cookie } }, res => {
        res.once('data', () => resolve({ req, res }));
      });
      req.once('error', reject);
    });
    const { req: holdReq, res: holdRes } = await holdConnected;
    const clientClosed = new Promise(resolve => {
      holdRes.once('close', resolve);
      holdRes.once('end', resolve);
      holdReq.once('error', resolve);
    });
    const serverClosed = once(owned2.server, 'close');

    owned2.backend.kill('SIGKILL');
    await Promise.race([
      Promise.all([serverClosed, clientClosed]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Proxy server hung with active connection after backend SIGKILL')), 3000)),
    ]);
    await owned2.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('SIGKILL backend exit triggers cleanup, aborts stdio MCP bridge, and removes process lease', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-sigkill-test-'));
  const leasePath = path.join(runtime, 'processes', `${process.pid}.json`);
  let releaseProcess;
  try {
    const workerScript = await writeMockWorkerScript(tempDir);
    const port = await allocateTestPort();
    const origin = `http://127.0.0.1:${port}`;
    releaseProcess = await trackLocalProcess();
    await access(leasePath);

    const owned = await startLocalServer(port, { configPath: 'unused', workerScript });
    const input = new PassThrough();
    const bridgeAbort = new AbortController();
    let shuttingDown = false;
    let cleanupRuns = 0;
    let cleanupPromise;
    const cleanup = () => {
      cleanupPromise ??= (async () => {
        cleanupRuns++;
        shuttingDown = true;
        bridgeAbort.abort();
        await owned.close();
        await releaseProcess();
      })();
      return cleanupPromise;
    };

    const backendExit = waitForBackendExit(owned.backend, {
      isShuttingDown: () => shuttingDown,
      onUnexpectedExit: () => bridgeAbort.abort(),
    });
    let markSignedIn;
    const signedIn = new Promise(resolve => { markSignedIn = resolve; });
    const bridgeRun = runStdioBridge(origin, {
      input,
      output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
      fetchImpl: async (...args) => {
        const response = await fetch(...args);
        markSignedIn();
        return response;
      },
      signal: bridgeAbort.signal,
    });
    await Promise.race([signedIn, bridgeRun]);
    await new Promise(resolve => setImmediate(resolve));

    // Kill backend with SIGKILL while stdin is still open (no EOF).
    owned.backend.kill('SIGKILL');

    await assert.rejects(() => Promise.race([bridgeRun, backendExit]), /本地后台已停止/);
    await Promise.all([cleanup(), cleanup()]);
    assert.equal(cleanupRuns, 1, 'concurrent cleanup calls must be single-flight');
    await assert.rejects(() => access(leasePath), 'process lease must be removed after SIGKILL cleanup');
    await bridgeRun;
  } finally {
    if (releaseProcess) await releaseProcess();
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function writeDelayedHealthWorkerScript(dir) {
  const workerPath = path.join(dir, 'delayed-health-worker.mjs');
  await writeFile(workerPath, `
import http from 'node:http';
const port = Number(process.argv[3]);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ application: 'lectureflow' }));
    }, 10000);
    return;
  }
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ready: false }));
});
server.listen(port, '127.0.0.1');
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
`, 'utf8');
  return workerPath;
}

test('startup cancellation between proxy listening and backend readiness releases backend process, port, and setup lock', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-startup-cancel-'));
  const lockPath = path.join(tempDir, 'local-setup.lock');
  let lockHandle;
  let ownedServer;
  try {
    const workerScript = await writeDelayedHealthWorkerScript(tempDir);
    const port = await allocateTestPort();
    lockHandle = await acquireSetupLock(lockPath);
    assert.ok(lockHandle, 'expected setup lock to be acquired');

    const startupAbort = new AbortController();
    let createdResolve;
    const created = new Promise(resolve => { createdResolve = resolve; });
    let cleanupPromise;
    const cleanup = () => {
      cleanupPromise ??= (async () => {
        startupAbort.abort();
        const serverToClose = ownedServer;
        ownedServer = undefined;
        const lockToRelease = lockHandle;
        lockHandle = undefined;
        await Promise.allSettled([
          serverToClose?.close(),
          lockToRelease?.release(),
        ]);
      })();
      return cleanupPromise;
    };

    const startPromise = startLocalServer(port, {
      configPath: 'unused',
      workerScript,
      signal: startupAbort.signal,
      onCreated: handle => {
        ownedServer = handle;
        createdResolve(handle);
      },
    });

    // Wait until backend process is spawned and proxy is listening (503 ready: false).
    const handle = await created;
    const backendPid = handle.backend.pid;
    assert.ok(Number.isInteger(backendPid) && backendPid > 0, 'expected backend process PID');
    assert.equal(isPidAlive(backendPid), true, 'expected backend process to be alive before cancellation');

    const healthResponse = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthResponse.status, 503);
    assert.equal((await healthResponse.json()).ready, false);

    // Cancel startup before backend becomes ready, mirroring Ctrl+C in local.mjs.
    const startRejection = assert.rejects(() => startPromise, error => error.name === 'AbortError');
    startupAbort.abort();
    await Promise.all([cleanup(), startRejection]);

    // 1. Backend child process has exited and is no longer alive.
    assert.ok(handle.backend.exitCode !== null || handle.backend.signalCode !== null, 'expected backend process to exit');
    assert.equal(isPidAlive(backendPid), false, 'expected backend PID to be gone');
    if (process.platform !== 'win32') {
      assert.equal(isPidAlive(-backendPid), false, 'expected backend process group to be gone');
    }

    // 2. Proxy port is released and can be rebound immediately.
    const probeServer = createNetServer();
    probeServer.listen(port, '127.0.0.1');
    await once(probeServer, 'listening');
    await new Promise(resolve => probeServer.close(resolve));

    // 3. Setup lock file is removed.
    await assert.rejects(() => access(lockPath), 'expected setup lock to be released');
  } finally {
    await ownedServer?.close();
    await lockHandle?.release();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('startLocalServer preserves session cookies across restarts when using secretPath alongside workerScript and onCreated', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-secret-restart-'));
  let owned;
  try {
    const workerScript = await writeMockWorkerScript(tempDir);
    const secretPath = path.join(tempDir, '.sites-runtime', 'local-session-secret');
    const port1 = await allocateTestPort();
    let createdHandle;
    owned = await startLocalServer(port1, {
      configPath: 'unused',
      workerScript,
      secretPath,
      onCreated: handle => { createdHandle = handle; },
    });
    assert.equal(createdHandle, owned);

    const sign = await fetch(`http://127.0.0.1:${port1}/signin-with-chatgpt?return_to=/`, { redirect: 'manual' });
    assert.equal(sign.status, 302);
    const cookie = sign.headers.get('set-cookie').split(';')[0];
    await owned.close();
    owned = undefined;

    const port2 = await allocateTestPort();
    owned = await startLocalServer(port2, {
      configPath: 'unused',
      workerScript,
      secretPath,
    });
    const res = await fetch(`http://127.0.0.1:${port2}/api/classrooms`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    await owned?.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function seedPopulated0009LocalDb(persistDir, databaseId) {
  const { DatabaseSync } = await import('node:sqlite');
  const sqlitePath = localD1SqlitePath(persistDir, databaseId);
  await mkdir(path.dirname(sqlitePath), { recursive: true });
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);');
    const journal = JSON.parse(await readFile(path.join(root, 'drizzle/meta/_journal.json'), 'utf8'));
    const upto0007 = journal.entries.filter(entry => entry.idx <= 7);
    for (const entry of upto0007) {
      const sql = await readFile(path.join(root, 'drizzle', entry.tag + '.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)) {
        db.exec(stmt);
      }
      db.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').run(entry.tag + '.sql');
    }
    db.prepare(
      "INSERT INTO classrooms (id, owner, title, created_at, notes, revision, segments_revision) VALUES ('cls-0009', 'local', 'Linear Algebra 0009', 1700000000000, 'Eigenvalues notes', 2, 1)",
    ).run();
    db.prepare(
      "INSERT INTO segments (id, classroom_id, owner, offset_ms, english, chinese, translation_group) VALUES ('seg-0009-1', 'cls-0009', 'local', 1000, 'Determinant preserves orientation.', '行列式保持定向。', '[]')",
    ).run();
    const ftsMigrations = journal.entries.filter(entry => entry.idx === 8 || entry.idx === 9);
    for (const entry of ftsMigrations) {
      const sql = await readFile(path.join(root, 'drizzle', entry.tag + '.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)) {
        db.exec(stmt);
      }
      db.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').run(entry.tag + '.sql');
    }
  } finally {
    db.close();
  }
  return sqlitePath;
}

test('prepareDatabase backs up a populated 0009 local DB before applying pending migrations and produces a restorable snapshot', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-db-upgrade-'));
  const databaseId = '00000000-0000-4000-8000-000000000000';
  try {
    const runtimeDir = path.join(tempDir, 'runtime');
    const persistDir = path.join(tempDir, 'wrangler-state');
    const sourceConfigPath = path.join(tempDir, 'wrangler.json');
    await writeFile(
      sourceConfigPath,
      JSON.stringify({
        name: 'lectureflow',
        compatibility_date: '2026-05-15',
        d1_databases: [{ binding: 'DB', database_name: 'site-creator-d1', database_id: databaseId }],
      }),
    );

    const liveSqlitePath = await seedPopulated0009LocalDb(persistDir, databaseId);
    const result = await prepareDatabase({ runtimeDir, persistDir, sourceConfigPath });

    assert.ok(result.backupPath, 'expected prepareDatabase to create a pre-migration backup');
    assert.ok(result.backupPath.startsWith(path.join(runtimeDir, 'backups')));
    const backupInfo = await stat(result.backupPath);
    assert.ok(backupInfo.size > 0);

    // 1. Live DB was upgraded through 0010, 0011, and 0012 while preserving existing data and FTS5.
    const { DatabaseSync } = await import('node:sqlite');
    const liveDb = new DatabaseSync(liveSqlitePath, { readOnly: true });
    try {
      const migrations = liveDb.prepare('SELECT name FROM d1_migrations ORDER BY name').all().map(r => r.name);
      assert.ok(migrations.includes('0010_segments_manually_edited.sql'));
      assert.ok(migrations.includes('0011_speaker_diarization.sql'));
      assert.ok(migrations.includes('0012_retired_segments.sql'));
      const segCols = liveDb.prepare('PRAGMA table_info(segments)').all().map(r => r.name);
      assert.ok(segCols.includes('manually_edited'));
      assert.ok(segCols.includes('speaker'));
      const clsCols = liveDb.prepare('PRAGMA table_info(classrooms)').all().map(r => r.name);
      assert.ok(clsCols.includes('speaker_labels'));
      const retiredTable = liveDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='retired_segments'").get();
      assert.equal(retiredTable?.name, 'retired_segments');
      const classroom = liveDb.prepare("SELECT title, notes, speaker_labels FROM classrooms WHERE id = 'cls-0009'").get();
      assert.deepEqual({ ...classroom }, { title: 'Linear Algebra 0009', notes: 'Eigenvalues notes', speaker_labels: '{}' });
      const ftsHits = liveDb.prepare("SELECT content FROM classroom_search_fts WHERE classroom_search_fts MATCH 'Determinant'").all();
      assert.equal(ftsHits.length, 1);
    } finally {
      liveDb.close();
    }

    // 2. Restoring the backup snapshot into a fresh state directory recovers the exact pre-upgrade 0009 DB.
    const restoredPersistDir = path.join(tempDir, 'restored-state');
    const restoredSqlitePath = localD1SqlitePath(restoredPersistDir, databaseId);
    await mkdir(path.dirname(restoredSqlitePath), { recursive: true });
    await copyFile(result.backupPath, restoredSqlitePath);

    const mf = new Miniflare({
      modules: true,
      script: `
        export default {
          async fetch(req, env) {
            const url = new URL(req.url);
            if (url.pathname === '/check') {
              const classrooms = (await env.DB.prepare('SELECT id, title, notes FROM classrooms').all()).results;
              const segments = (await env.DB.prepare('SELECT id, english, chinese FROM segments').all()).results;
              const fts = (await env.DB.prepare("SELECT content FROM classroom_search_fts WHERE classroom_search_fts MATCH 'Determinant'").all()).results;
              const migrations = (await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY name').all()).results.map(r => r.name);
              return Response.json({ classrooms, segments, fts, migrations });
            }
            return new Response('not found', { status: 404 });
          }
        };
      `,
      cf: false,
      d1Persist: path.join(restoredPersistDir, 'v3', 'd1'),
      d1Databases: { DB: databaseId },
      log: new Log(LogLevel.ERROR),
      telemetry: { enabled: false },
    });
    try {
      await mf.ready;
      const restored = await (await mf.dispatchFetch('http://127.0.0.1/check')).json();
      assert.deepEqual(restored.classrooms, [{ id: 'cls-0009', title: 'Linear Algebra 0009', notes: 'Eigenvalues notes' }]);
      assert.deepEqual(restored.segments, [{ id: 'seg-0009-1', english: 'Determinant preserves orientation.', chinese: '行列式保持定向。' }]);
      assert.equal(restored.fts.length, 1);
      assert.ok(restored.migrations.includes('0009_fts5_grouped_backfill.sql'));
      assert.ok(!restored.migrations.includes('0010_segments_manually_edited.sql'));
      assert.ok(!restored.migrations.includes('0011_speaker_diarization.sql'));
      assert.ok(!restored.migrations.includes('0012_retired_segments.sql'));
    } finally {
      await mf.dispose();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('prepareDatabase aborts without applying migrations when pre-migration backup fails', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-db-backup-fail-'));
  const databaseId = '00000000-0000-4000-8000-000000000000';
  try {
    const runtimeDir = path.join(tempDir, 'runtime');
    const persistDir = path.join(tempDir, 'wrangler-state');
    const sourceConfigPath = path.join(tempDir, 'wrangler.json');
    await writeFile(
      sourceConfigPath,
      JSON.stringify({
        name: 'lectureflow',
        compatibility_date: '2026-05-15',
        d1_databases: [{ binding: 'DB', database_name: 'site-creator-d1', database_id: databaseId }],
      }),
    );

    const liveSqlitePath = await seedPopulated0009LocalDb(persistDir, databaseId);
    await assert.rejects(
      () => prepareDatabase({
        runtimeDir,
        persistDir,
        sourceConfigPath,
        backupDb: async () => {
          throw new Error('simulated backup failure: disk full');
        },
      }),
      /simulated backup failure: disk full/,
    );

    // Pending migrations must NOT have been applied.
    const { DatabaseSync } = await import('node:sqlite');
    const liveDb = new DatabaseSync(liveSqlitePath, { readOnly: true });
    try {
      const migrations = liveDb.prepare('SELECT name FROM d1_migrations ORDER BY name').all().map(r => r.name);
      assert.ok(!migrations.includes('0010_segments_manually_edited.sql'));
      assert.ok(!migrations.includes('0011_speaker_diarization.sql'));
      assert.ok(!migrations.includes('0012_retired_segments.sql'));
      const segCols = liveDb.prepare('PRAGMA table_info(segments)').all().map(r => r.name);
      assert.ok(!segCols.includes('manually_edited'));
      assert.ok(!segCols.includes('speaker'));
      const retiredTable = liveDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='retired_segments'").get();
      assert.equal(retiredTable, undefined);
      const classroom = liveDb.prepare("SELECT title FROM classrooms WHERE id = 'cls-0009'").get();
      assert.equal(classroom?.title, 'Linear Algebra 0009');
    } finally {
      liveDb.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('backupLocalD1Database preserves a pre-existing verified backup without clobbering or deleting it', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-backup-noclobber-'));
  try {
    const sourceA = path.join(tempDir, 'source-a.sqlite');
    const sourceB = path.join(tempDir, 'source-b.sqlite');
    const backupDir = path.join(tempDir, 'backups');
    const backupPath = path.join(backupDir, 'classrooms-existing.sqlite');

    const dbA = new DatabaseSync(sourceA);
    try {
      dbA.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL);');
      dbA.prepare('INSERT INTO items (id, value) VALUES (?, ?)').run('a', 'first-verified-backup');
    } finally {
      dbA.close();
    }

    const dbB = new DatabaseSync(sourceB);
    try {
      dbB.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL);');
      dbB.prepare('INSERT INTO items (id, value) VALUES (?, ?)').run('b', 'second-db-attempt');
    } finally {
      dbB.close();
    }

    // First backup creates and verifies backupPath.
    await backupLocalD1Database(sourceA, backupPath);

    // Second backup targeting the same path must fail without deleting or replacing the prior backup.
    await assert.rejects(() => backupLocalD1Database(sourceB, backupPath), /目标备份文件已存在/);

    const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
    try {
      assert.deepEqual(
        verifyDb.prepare('PRAGMA integrity_check').all().map(row => ({ ...row })),
        [{ integrity_check: 'ok' }],
      );
      assert.deepEqual(
        verifyDb.prepare('SELECT id, value FROM items ORDER BY id').all().map(row => ({ ...row })),
        [{ id: 'a', value: 'first-verified-backup' }],
      );
    } finally {
      verifyDb.close();
    }

    // No stray temporary staging files should remain from the failed attempt.
    assert.deepEqual(await readdir(backupDir), [path.basename(backupPath)]);

    // Missing source DBs fail cleanly without creating empty source or backup files.
    const missingSource = path.join(tempDir, 'nonexistent.sqlite');
    const missingBackup = path.join(backupDir, 'missing-backup.sqlite');
    await assert.rejects(() => backupLocalD1Database(missingSource, missingBackup), /本地数据库文件不存在或为空/);
    await assert.rejects(() => access(missingSource));
    await assert.rejects(() => access(missingBackup));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('prepareDatabase uses unique backup destinations when multiple upgrades occur within the same millisecond', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-backup-unique-'));
  const databaseId = '00000000-0000-4000-8000-000000000000';
  const originalNow = Date.now;
  try {
    const runtimeDir = path.join(tempDir, 'runtime');
    const persistDirA = path.join(tempDir, 'wrangler-state-a');
    const persistDirB = path.join(tempDir, 'wrangler-state-b');
    const sourceConfigPath = path.join(tempDir, 'wrangler.json');
    await writeFile(
      sourceConfigPath,
      JSON.stringify({
        name: 'lectureflow',
        compatibility_date: '2026-05-15',
        d1_databases: [{ binding: 'DB', database_name: 'site-creator-d1', database_id: databaseId }],
      }),
    );

    await seedPopulated0009LocalDb(persistDirA, databaseId);
    await seedPopulated0009LocalDb(persistDirB, databaseId);

    Date.now = () => 1700000000000;
    const first = await prepareDatabase({ runtimeDir, persistDir: persistDirA, sourceConfigPath });
    const second = await prepareDatabase({ runtimeDir, persistDir: persistDirB, sourceConfigPath });

    assert.ok(first.backupPath && second.backupPath);
    assert.notEqual(first.backupPath, second.backupPath);
    assert.equal(path.dirname(first.backupPath), path.join(runtimeDir, 'backups'));
    assert.equal(path.dirname(second.backupPath), path.join(runtimeDir, 'backups'));

    const backupFiles = (await readdir(path.join(runtimeDir, 'backups'))).sort();
    assert.deepEqual(
      backupFiles,
      [path.basename(first.backupPath), path.basename(second.backupPath)].sort(),
    );
  } finally {
    Date.now = originalNow;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('restoreLocalDatabase restores to a fresh path and refuses existing targets or sidecars without destroying uncheckpointed WAL rows', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-restore-guard-'));
  const targetPath = path.join(tempDir, 'target.sqlite');
  const backupSourcePath = path.join(tempDir, 'backup-source.sqlite');
  const backupPath = path.join(tempDir, 'backup.sqlite');
  const freshTargetPath = path.join(tempDir, 'restored', 'fresh.sqlite');
  const straySidecarTarget = path.join(tempDir, 'stray.sqlite');
  const strayWalPath = `${straySidecarTarget}-wal`;
  try {
    // 1. Create a WAL-mode target DB with a checkpointed base row.
    const targetDb = new DatabaseSync(targetPath);
    try {
      targetDb.exec('PRAGMA journal_mode = WAL;');
      targetDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL);');
      targetDb.prepare('INSERT INTO items (id, value) VALUES (?, ?)').run('base-1', 'checkpointed base row');
      targetDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      targetDb.close();
    }

    // 2. Write a second committed row in a child process and exit before checkpointing.
    runNode([
      '-e',
      [
        'const { DatabaseSync } = require("node:sqlite");',
        'const db = new DatabaseSync(process.argv[1]);',
        'db.exec("PRAGMA wal_autocheckpoint = 0;");',
        'db.prepare("INSERT INTO items (id, value) VALUES (?, ?)").run("wal-2", "uncheckpointed wal row");',
        'process.exit(0);',
      ].join(' '),
      targetPath,
    ], { capture: true });

    const walBefore = await stat(`${targetPath}-wal`);
    assert.ok(walBefore.isFile() && walBefore.size > 0, 'expected non-empty -wal sidecar before restore attempt');

    const verifyBefore = new DatabaseSync(targetPath, { readOnly: true });
    try {
      const rowsBefore = verifyBefore.prepare('SELECT id, value FROM items ORDER BY id').all().map(row => ({ ...row }));
      assert.deepEqual(rowsBefore, [
        { id: 'base-1', value: 'checkpointed base row' },
        { id: 'wal-2', value: 'uncheckpointed wal row' },
      ]);
    } finally {
      verifyBefore.close();
    }

    // 3. Create a valid, different backup database.
    const backupSourceDb = new DatabaseSync(backupSourcePath);
    try {
      backupSourceDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL);');
      backupSourceDb.prepare('INSERT INTO items (id, value) VALUES (?, ?)').run('backup-1', 'valid backup row');
    } finally {
      backupSourceDb.close();
    }
    await backupLocalD1Database(backupSourcePath, backupPath);

    // 4. Mark target read-only and attempt restore onto the existing target.
    await chmod(targetPath, 0o444);
    await assert.rejects(() => restoreLocalDatabase(backupPath, targetPath), /目标路径已存在/);

    // 5. Verify WAL sidecar, both committed target rows, and the backup are all preserved.
    const walAfter = await stat(`${targetPath}-wal`);
    assert.ok(walAfter.isFile() && walAfter.size > 0, 'expected -wal sidecar to remain intact after failed restore');

    await chmod(targetPath, 0o644);
    const verifyAfter = new DatabaseSync(targetPath, { readOnly: true });
    try {
      const rowsAfter = verifyAfter.prepare('SELECT id, value FROM items ORDER BY id').all().map(row => ({ ...row }));
      assert.deepEqual(rowsAfter, [
        { id: 'base-1', value: 'checkpointed base row' },
        { id: 'wal-2', value: 'uncheckpointed wal row' },
      ]);
    } finally {
      verifyAfter.close();
    }

    const verifyBackup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      assert.deepEqual(
        verifyBackup.prepare('PRAGMA integrity_check').all().map(row => ({ ...row })),
        [{ integrity_check: 'ok' }],
      );
      assert.deepEqual(
        verifyBackup.prepare('SELECT id, value FROM items ORDER BY id').all().map(row => ({ ...row })),
        [{ id: 'backup-1', value: 'valid backup row' }],
      );
    } finally {
      verifyBackup.close();
    }

    // 6. Refuse restoring to a path that has an orphaned sidecar without deleting the sidecar.
    await writeFile(strayWalPath, 'live-wal-marker', 'utf8');
    await assert.rejects(() => restoreLocalDatabase(backupPath, straySidecarTarget), /目标路径已存在 SQLite 辅助文件/);
    assert.equal(await readFile(strayWalPath, 'utf8'), 'live-wal-marker');
    await assert.rejects(() => access(straySidecarTarget));

    // 7. Restoring into a fresh path succeeds and preserves backup contents.
    await restoreLocalDatabase(backupPath, freshTargetPath);
    const restoredDb = new DatabaseSync(freshTargetPath, { readOnly: true });
    try {
      assert.deepEqual(
        restoredDb.prepare('SELECT id, value FROM items ORDER BY id').all().map(row => ({ ...row })),
        [{ id: 'backup-1', value: 'valid backup row' }],
      );
    } finally {
      restoredDb.close();
    }
  } finally {
    await chmod(targetPath, 0o644).catch(() => {});
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('prepareDatabase upgrades a populated local DB that already applied 0012_retired_segments by applying 0011_speaker_diarization cleanly', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lectureflow-db-upgrade-0012-'));
  const databaseId = '00000000-0000-4000-8000-000000000000';
  try {
    const runtimeDir = path.join(tempDir, 'runtime');
    const persistDir = path.join(tempDir, 'wrangler-state');
    const sourceConfigPath = path.join(tempDir, 'wrangler.json');
    await writeFile(
      sourceConfigPath,
      JSON.stringify({
        name: 'lectureflow',
        compatibility_date: '2026-05-15',
        d1_databases: [{ binding: 'DB', database_name: 'site-creator-d1', database_id: databaseId }],
      }),
    );

    const liveSqlitePath = localD1SqlitePath(persistDir, databaseId);
    await mkdir(path.dirname(liveSqlitePath), { recursive: true });
    const journal = JSON.parse(await readFile(path.join(root, 'drizzle/meta/_journal.json'), 'utf8'));
    const tags = journal.entries.map(entry => entry.tag);
    assert.ok(tags.includes('0010_segments_manually_edited'));
    assert.ok(tags.includes('0011_speaker_diarization'));
    assert.ok(tags.includes('0012_retired_segments'));
    assert.ok(
      tags.indexOf('0010_segments_manually_edited') < tags.indexOf('0011_speaker_diarization') &&
      tags.indexOf('0011_speaker_diarization') < tags.indexOf('0012_retired_segments'),
      `expected 0010 < 0011 < 0012 in journal, got ${JSON.stringify(tags)}`,
    );

    // Seed a local DB that upgraded on main through 0010 and 0012 (without 0011 yet).
    const seedDb = new DatabaseSync(liveSqlitePath);
    try {
      seedDb.exec('PRAGMA journal_mode = WAL;');
      seedDb.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);');
      const runEntries = async (entries) => {
        for (const entry of entries) {
          const sql = await readFile(path.join(root, 'drizzle', `${entry.tag}.sql`), 'utf8');
          for (const stmt of sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)) {
            seedDb.exec(stmt);
          }
          seedDb.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').run(`${entry.tag}.sql`);
        }
      };
      await runEntries(journal.entries.filter(entry => entry.idx <= 7));
      seedDb.prepare(
        "INSERT INTO classrooms (id, owner, title, created_at, notes, revision, segments_revision) VALUES ('cls-0012', 'local', 'Main 0012 Class', 1700000000000, 'keep notes', 4, 5)",
      ).run();
      seedDb.prepare(
        "INSERT INTO segments (id, classroom_id, owner, offset_ms, english, chinese, translation_group) VALUES ('seg-0012-1', 'cls-0012', 'local', 1000, 'Edited anchor line.', '', '[]')",
      ).run();
      await runEntries(
        journal.entries.filter(
          entry => entry.idx >= 8 && entry.tag !== '0011_speaker_diarization',
        ),
      );
      seedDb.prepare(
        "UPDATE segments SET manually_edited = 1 WHERE id = 'seg-0012-1'",
      ).run();
      seedDb.prepare(
        "INSERT INTO retired_segments (id, classroom_id, owner, anchor_id) VALUES ('seg-0012-retired', 'cls-0012', 'local', 'seg-0012-1')",
      ).run();
    } finally {
      seedDb.close();
    }

    const result = await prepareDatabase({ runtimeDir, persistDir, sourceConfigPath });
    assert.ok(result.backupPath, 'expected prepareDatabase to back up the 0012 DB before applying 0011');
    const backupInfo = await stat(result.backupPath);
    assert.ok(backupInfo.size > 0);

    // Live DB now has 0010, 0011, and 0012 applied while preserving manual edits, retired_segments, and FTS5.
    const liveDb = new DatabaseSync(liveSqlitePath, { readOnly: true });
    try {
      const migrations = liveDb.prepare('SELECT name FROM d1_migrations ORDER BY name').all().map(r => r.name);
      assert.ok(migrations.includes('0010_segments_manually_edited.sql'));
      assert.ok(migrations.includes('0011_speaker_diarization.sql'));
      assert.ok(migrations.includes('0012_retired_segments.sql'));

      const classroom = liveDb.prepare("SELECT title, notes, speaker_labels FROM classrooms WHERE id = 'cls-0012'").get();
      assert.deepEqual({ ...classroom }, { title: 'Main 0012 Class', notes: 'keep notes', speaker_labels: '{}' });

      const segment = liveDb.prepare("SELECT english, chinese, manually_edited, speaker FROM segments WHERE id = 'seg-0012-1'").get();
      assert.deepEqual({ ...segment }, { english: 'Edited anchor line.', chinese: '', manually_edited: 1, speaker: null });

      const retired = liveDb.prepare("SELECT id, anchor_id FROM retired_segments WHERE id = 'seg-0012-retired'").get();
      assert.deepEqual({ ...retired }, { id: 'seg-0012-retired', anchor_id: 'seg-0012-1' });

      const ftsHits = liveDb.prepare("SELECT content FROM classroom_search_fts WHERE classroom_search_fts MATCH 'anchor'").all();
      assert.equal(ftsHits.length, 1);
    } finally {
      liveDb.close();
    }

    // Restoring the pre-0011 backup recovers the pre-upgrade 0012 state cleanly.
    const restoredPath = path.join(tempDir, 'restored-0012.sqlite');
    await restoreLocalDatabase(result.backupPath, restoredPath);
    const restoredDb = new DatabaseSync(restoredPath, { readOnly: true });
    try {
      const migrations = restoredDb.prepare('SELECT name FROM d1_migrations ORDER BY name').all().map(r => r.name);
      assert.ok(migrations.includes('0010_segments_manually_edited.sql'));
      assert.ok(!migrations.includes('0011_speaker_diarization.sql'));
      assert.ok(migrations.includes('0012_retired_segments.sql'));
      const retired = restoredDb.prepare("SELECT id, anchor_id FROM retired_segments WHERE id = 'seg-0012-retired'").get();
      assert.deepEqual({ ...retired }, { id: 'seg-0012-retired', anchor_id: 'seg-0012-1' });
    } finally {
      restoredDb.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
