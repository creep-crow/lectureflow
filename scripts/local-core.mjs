import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { link, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const runtime = path.join(root, '.sites-runtime');
export const instance = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 24);
export const log = (message) => process.stderr.write(`[LectureFlow] ${message}\n`);
export function validatePort(value) {
  if (!/^\d+$/.test(String(value)) || Number(value) < 1024 || Number(value) > 65535) throw new Error('端口必须是 1024–65535 之间的整数。');
  return Number(value);
}
export function runNode(args, { capture = false, env = {} } = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: root, env: { ...process.env, ...env }, windowsHide: true,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', process.stderr, process.stderr],
    encoding: 'utf8', maxBuffer: 20_000_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(capture ? `本地命令失败：${result.stderr || result.stdout}` : '操作失败，请查看上方错误信息。');
  return result.stdout;
}
export function startNode(args) {
  return spawn(process.execPath, args, {
    cwd: root,
    env: process.env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
function isChildExited(child) {
  return !child || !child.pid || child.exitCode !== null || child.signalCode !== null;
}
function killProcessGroupOrPid(pid, signal) {
  try {
    process.kill(-pid, signal);
    return;
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
export function stopChild(child, { graceMs = 5000, killMs = 2000 } = {}) {
  if (isChildExited(child)) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    let graceTimer;
    let killTimer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(killTimer);
      child.off('exit', finish);
      child.off('error', finish);
      resolve();
    };
    child.once('exit', finish);
    child.once('error', finish);
    if (isChildExited(child)) { finish(); return; }
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      if (isChildExited(child)) { finish(); return; }
      killTimer = setTimeout(finish, killMs);
      return;
    }
    try {
      child.kill('SIGTERM');
    } catch (error) {
      if (error.code === 'ESRCH') { finish(); return; }
    }
    if (isChildExited(child)) { finish(); return; }
    graceTimer = setTimeout(() => {
      if (settled || isChildExited(child)) { finish(); return; }
      try { killProcessGroupOrPid(child.pid, 'SIGKILL'); } catch {}
      if (isChildExited(child)) { finish(); return; }
      killTimer = setTimeout(finish, killMs);
    }, graceMs);
  });
}
export function waitForBackendExit(backend, { isShuttingDown = () => false, onUnexpectedExit } = {}) {
  return new Promise((resolve, reject) => {
    const onExit = (code, signal) => {
      if (!isShuttingDown() && (code !== 0 || signal !== null)) {
        reject(new Error('本地后台已停止，请重新启动。'));
        onUnexpectedExit?.(code, signal);
        return;
      }
      resolve();
    };
    if (backend.exitCode !== null || backend.signalCode !== null) {
      onExit(backend.exitCode, backend.signalCode);
      return;
    }
    backend.once('exit', onExit);
  });
}
export async function acquireSetupLock(lockPath, {
  maxAttempts = 600,
  pollMs = 1000,
  staleCorruptGraceMs = 2000,
  shouldStop,
  onWait,
  signal,
} = {}) {
  if (signal?.aborted) return null;
  await mkdir(path.dirname(lockPath), { recursive: true });
  for (let i = 0; i < maxAttempts; i++) {
    if (signal?.aborted) return null;
    const tempPath = `${lockPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    let acquired = false;
    try {
      await writeFile(tempPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { flag: 'wx' });
      await link(tempPath, lockPath);
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await rm(tempPath, { force: true });
    }
    if (acquired) {
      if (signal?.aborted) {
        await rm(lockPath, { force: true });
        return null;
      }
      let released = false;
      return {
        path: lockPath,
        async release() {
          if (released) return;
          released = true;
          await rm(lockPath, { force: true });
        },
      };
    }
    let active = true;
    let corrupt = false;
    try {
      const content = await readFile(lockPath, 'utf8');
      const owner = JSON.parse(content);
      if (Number.isInteger(owner?.pid) && owner.pid > 0) {
        try {
          process.kill(owner.pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH') active = false;
        }
      } else {
        corrupt = true;
      }
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (error instanceof SyntaxError) corrupt = true;
      else throw error;
    }
    if (corrupt) {
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs >= staleCorruptGraceMs) active = false;
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
    }
    if (!active) {
      await rm(lockPath, { force: true });
      continue;
    }
    if (signal?.aborted) return null;
    if (shouldStop && await shouldStop()) return null;
    if (signal?.aborted) return null;
    if (i === 0) onWait?.();
    await wait(pollMs, signal);
  }
  return null;
}
export async function buildFingerprint() {
  const hash = createHash('sha256').update(process.versions.node + process.platform + process.arch);
  async function add(relative) {
    const full = path.join(root, relative);
    let entries;
    try { entries = await readdir(full, { withFileTypes: true }); } catch (error) {
      if (error.code !== 'ENOTDIR') throw error;
      hash.update(relative).update(await readFile(full));
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) throw new Error('构建目录不能包含符号链接：' + relative);
      await add(path.join(relative, entry.name));
    }
  }
  for (const name of ['app', 'components', 'hooks', 'lib', 'build', 'public', 'vendor', 'vite.config.ts', 'next.config.ts', 'postcss.config.mjs', 'tsconfig.json', 'package.json', 'package-lock.json', '.openai/hosting.json']) await add(name);
  return hash.digest('hex');
}
export async function probeLocal(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    const data = await response.json();
    return response.ok && data.application === 'lectureflow' && data.mode === 'local' && data.instance === instance;
  } catch { return false; }
}
export function wait(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
