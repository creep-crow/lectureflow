import { createHash, createHmac, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { root, runtime, runNode, log } from './local-core.mjs';

const D1_OBJECT_UNIQUE_KEY = 'miniflare-D1DatabaseObject';
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

export function localD1SqlitePath(persistDir, databaseId) {
  if (!databaseId) throw new Error('本地数据库配置缺少 database_id。');
  const key = createHash('sha256').update(D1_OBJECT_UNIQUE_KEY).digest();
  const nameHmac = createHmac('sha256', key).update(databaseId).digest().subarray(0, 16);
  const hmac = createHmac('sha256', key).update(nameHmac).digest().subarray(0, 16);
  const objectId = Buffer.concat([nameHmac, hmac]).toString('hex');
  return path.join(persistDir, 'v3', 'd1', D1_OBJECT_UNIQUE_KEY, `${objectId}.sqlite`);
}

function verifySqliteDatabase(sqlitePath) {
  const verifyDb = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const rows = verifyDb.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
      throw new Error(`升级前备份校验失败：${JSON.stringify(rows)}`);
    }
  } finally {
    verifyDb.close();
  }
}

async function assertPathAbsent(filePath, message) {
  try {
    await lstat(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error(message);
}

async function publishNoClobber(tempPath, destPath) {
  try {
    await link(tempPath, destPath);
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EXDEV' || error.code === 'ENOTSUP') {
      await copyFile(tempPath, destPath, fsConstants.COPYFILE_EXCL);
    } else {
      throw error;
    }
  }
}

export async function backupLocalD1Database(sourcePath, backupPath) {
  let sourceStat;
  try {
    sourceStat = await stat(sourcePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`升级前备份失败：本地数据库文件不存在或为空（${sourcePath}）。`);
    }
    throw error;
  }
  if (!sourceStat.isFile() || sourceStat.size === 0) {
    throw new Error(`升级前备份失败：本地数据库文件不存在或为空（${sourcePath}）。`);
  }
  await assertPathAbsent(backupPath, `升级前备份失败：目标备份文件已存在，已保留现有备份（${backupPath}）。`);
  await mkdir(path.dirname(backupPath), { recursive: true });
  const tempPath = `${backupPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const sourceDb = new DatabaseSync(sourcePath);
    try {
      sourceDb.exec('PRAGMA busy_timeout = 5000;');
      sourceDb.prepare('VACUUM INTO ?').run(tempPath);
    } finally {
      sourceDb.close();
    }
    const tempStat = await stat(tempPath);
    if (!tempStat.isFile() || tempStat.size === 0) {
      throw new Error(`升级前备份失败：生成的备份文件为空（${backupPath}）。`);
    }
    verifySqliteDatabase(tempPath);
    await assertPathAbsent(backupPath, `升级前备份失败：目标备份文件已存在，已保留现有备份（${backupPath}）。`);
    await publishNoClobber(tempPath, backupPath);
    return backupPath;
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

async function assertRestoreTargetClear(targetPath) {
  await assertPathAbsent(targetPath, `目标路径已存在数据库文件，请恢复到新的空白路径，已停止恢复：${targetPath}`);
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    await assertPathAbsent(`${targetPath}${suffix}`, `目标路径已存在 SQLite 辅助文件（${suffix}），请恢复到新的空白路径，已停止恢复：${targetPath}${suffix}`);
  }
}

export async function restoreLocalDatabase(backupPath, targetPath) {
  let backupInfo;
  try {
    backupInfo = await stat(backupPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`未找到本地数据库备份文件：${backupPath}`);
    }
    throw error;
  }
  if (!backupInfo.isFile() || backupInfo.size === 0) {
    throw new Error(`本地数据库备份文件无效：${backupPath}`);
  }
  verifySqliteDatabase(backupPath);
  await assertRestoreTargetClear(targetPath);
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await copyFile(backupPath, tempPath);
    verifySqliteDatabase(tempPath);
    await assertRestoreTargetClear(targetPath);
    await publishNoClobber(tempPath, targetPath);
    return targetPath;
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

export function inferLegacyMigrations(columns, indexes) {
  const required = {
    classrooms: ['id', 'owner', 'title', 'created_at', 'notes', 'revision'],
    segments: ['seq', 'id', 'classroom_id', 'owner', 'offset_ms', 'english', 'chinese'],
    analyses: ['id', 'classroom_id', 'owner', 'title', 'content', 'created_at'],
  };
  if (Object.values(columns).every(values => !values.length)) return [];
  const requiredIndexes = ['idx_analyses_classroom_created', 'idx_classrooms_owner_created', 'segments_id_unique', 'idx_segments_classroom_seq'];
  if (Object.entries(required).some(([table, values]) => values.some(value => !columns[table]?.includes(value))) || requiredIndexes.some(value => !indexes.includes(value))) {
    throw new Error('现有数据库结构不完整，已停止更新。请备份 .wrangler/state，勿删除课堂数据。');
  }
  return ['0000_rapid_vulture.sql',
    ...(columns.segments.includes('translation_group') ? ['0001_colorful_changeling.sql'] : []),
    ...(columns.classrooms.includes('deleted_at') ? ['0002_confused_shadowcat.sql'] : []),
    ...(columns.segments.includes('translation_anchor_id') && indexes.includes('idx_segments_classroom_anchor') ? ['0003_warm_toad.sql'] : []),
    ...(indexes.includes('idx_analyses_owner_classroom_created') && indexes.includes('idx_classrooms_owner_active_created') && indexes.includes('idx_classrooms_owner_trash_deleted') && indexes.includes('idx_segments_owner_classroom_seq') ? ['0004_perfect_obadiah_stane.sql'] : []),
    ...(columns.classrooms.includes('segments_revision') ? ['0005_easy_cobalt_man.sql'] : []),
  ];
}

export async function prepareDatabase({
  runtimeDir = runtime,
  persistDir = path.join(root, '.wrangler/state'),
  sourceConfigPath = path.join(root, 'dist/server/wrangler.json'),
  backupDb = backupLocalD1Database,
} = {}) {
  const backendDir = path.join(runtimeDir, 'backend');
  await mkdir(backendDir, { recursive: true });
  const config = JSON.parse(await readFile(sourceConfigPath, 'utf8'));
  const generatedDir = path.dirname(sourceConfigPath);
  if (config.main) config.main = path.resolve(generatedDir, config.main);
  if (config.assets?.directory) config.assets.directory = path.resolve(generatedDir, config.assets.directory);
  config.d1_databases = config.d1_databases.map(binding => ({ ...binding, migrations_dir: path.join(root, 'drizzle') }));
  const dbBinding = config.d1_databases.find(binding => binding.binding === 'DB');
  if (!dbBinding) throw new Error('构建产物缺少本地数据库 DB。');
  const configPath = path.join(backendDir, 'wrangler.json');
  await writeFile(configPath, JSON.stringify(config, null, 2));
  // Wrangler reads these as hidden local secrets. Keep the original .env intact.
  const env = await readFile(path.join(root, '.env'), 'utf8').then(parseEnv).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const lines = ['GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'TRANSLATION_ALLOWED_HOSTS'].filter(name => env[name]?.trim()).map(name => `${name}=${JSON.stringify(env[name])}`);
  await writeFile(path.join(backendDir, '.dev.vars'), lines.join('\n') + '\n', { mode: 0o600 });
  const wranglerArgs = ['--import', pathToFileURL(path.join(root, 'scripts/sites-env.mjs')).href, path.join(root, 'node_modules/wrangler/bin/wrangler.js')];
  const wranglerEnv = { CI: '1', SITES_RUNTIME_ROOT: runtimeDir };
  const common = ['DB', '--local', '--config', configPath, '--persist-to', persistDir];
  const execute = (sql) => JSON.parse(runNode([...wranglerArgs, 'd1', 'execute', ...common, '--command', sql, '--json'], { capture: true, env: wranglerEnv }));
  const columns = {};
  for (const table of ['classrooms', 'segments', 'analyses']) columns[table] = execute(`PRAGMA table_info(${table})`)[0].results.map(row => row.name);
  const indexes = execute("SELECT name FROM sqlite_master WHERE type='index'")[0].results.map(row => row.name);
  const legacy = inferLegacyMigrations(columns, indexes);
  execute('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  const applied = execute('SELECT name FROM d1_migrations')[0].results.map(row => row.name);
  const journal = JSON.parse(await readFile(path.join(root, 'drizzle/meta/_journal.json'), 'utf8'));
  const pending = journal.entries.map(entry => entry.tag + '.sql').filter(name => !applied.includes(name));
  let backupPath = null;
  if (pending.length && legacy.length) {
    const backupDir = path.join(runtimeDir, 'backups');
    await mkdir(backupDir, { recursive: true });
    backupPath = path.join(backupDir, `classrooms-${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}.sqlite`);
    const sourceSqlitePath = localD1SqlitePath(persistDir, dbBinding.preview_database_id || dbBinding.database_id);
    await backupDb(sourceSqlitePath, backupPath);
    log('升级前已备份本地数据库：' + (path.relative(root, backupPath) || backupPath));
  }
  for (const name of legacy.filter(name => !applied.includes(name))) execute(`INSERT OR IGNORE INTO d1_migrations(name) VALUES ('${name}')`);
  log('检查并应用尚未完成的本地数据库迁移。');
  runNode([...wranglerArgs, 'd1', 'migrations', 'apply', ...common], { capture: true, env: wranglerEnv });
  log('本地数据库已就绪，已有课堂已保留。');
  return { configPath, wranglerArgs, backupPath };
}
