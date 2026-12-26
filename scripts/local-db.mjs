import { createHash, createHmac } from 'node:crypto';
import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { root, runtime, runNode, log } from './local-core.mjs';

export function localD1SqlitePath(persistTo, databaseId) {
  if (!databaseId || typeof databaseId !== 'string') {
    throw new Error('本地数据库配置缺少 database_id，无法定位持久化 SQLite 文件。');
  }
  const key = createHash('sha256').update('miniflare-D1DatabaseObject').digest();
  const nameHmac = createHmac('sha256', key).update(databaseId).digest().subarray(0, 16);
  const hmac = createHmac('sha256', key).update(nameHmac).digest().subarray(0, 16);
  const objectId = Buffer.concat([nameHmac, hmac]).toString('hex');
  return path.join(persistTo, 'v3', 'd1', 'miniflare-D1DatabaseObject', `${objectId}.sqlite`);
}

export async function backupLocalD1Database(sourceSqlitePath, backupPath) {
  await access(sourceSqlitePath);
  await mkdir(path.dirname(backupPath), { recursive: true });
  const escapedBackup = backupPath.replaceAll("'", "''");
  const source = new DatabaseSync(sourceSqlitePath);
  try {
    source.exec(`VACUUM INTO '${escapedBackup}'`);
  } catch (error) {
    await rm(backupPath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    source.close();
  }
  let verify;
  try {
    const info = await stat(backupPath);
    if (info.size <= 0) {
      throw new Error('本地数据库备份文件为空，已停止迁移。');
    }
    verify = new DatabaseSync(backupPath, { readOnly: true });
    const check = verify.prepare('PRAGMA quick_check').all();
    if (check.length !== 1 || check[0]?.quick_check !== 'ok') {
      throw new Error('本地数据库备份完整性校验失败，已停止迁移。');
    }
  } catch (error) {
    await rm(backupPath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    verify?.close();
  }
  return backupPath;
}

export async function restoreLocalD1Backup(backupPath, targetSqlitePath) {
  await access(backupPath);
  await mkdir(path.dirname(targetSqlitePath), { recursive: true });
  await rm(`${targetSqlitePath}-wal`, { force: true });
  await rm(`${targetSqlitePath}-shm`, { force: true });
  await copyFile(backupPath, targetSqlitePath);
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
  rootDir = root,
  runtimeDir = runtime,
  persistTo = path.join(rootDir, '.wrangler/state'),
  migrationsDir = path.join(rootDir, 'drizzle'),
  wranglerConfigSource = path.join(rootDir, 'dist/server/wrangler.json'),
  envFile = path.join(rootDir, '.env'),
} = {}) {
  const backendDir = path.join(runtimeDir, 'backend');
  await mkdir(backendDir, { recursive: true });
  const config = JSON.parse(await readFile(wranglerConfigSource, 'utf8'));
  const generatedDir = path.dirname(wranglerConfigSource);
  config.main = path.resolve(generatedDir, config.main);
  if (config.assets?.directory) config.assets.directory = path.resolve(generatedDir, config.assets.directory);
  config.d1_databases = config.d1_databases.map(binding => ({ ...binding, migrations_dir: migrationsDir }));
  const dbBinding = config.d1_databases.find(binding => binding.binding === 'DB');
  if (!dbBinding) throw new Error('构建产物缺少本地数据库 DB。');
  const databaseId = dbBinding.preview_database_id ?? dbBinding.database_id;
  const configPath = path.join(backendDir, 'wrangler.json');
  await writeFile(configPath, JSON.stringify(config, null, 2));
  // Wrangler reads these as hidden local secrets. Keep the original .env intact.
  const env = await readFile(envFile, 'utf8').then(parseEnv).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const lines = ['GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'TRANSLATION_ALLOWED_HOSTS'].filter(name => env[name]?.trim()).map(name => `${name}=${JSON.stringify(env[name])}`);
  await writeFile(path.join(backendDir, '.dev.vars'), lines.join('\n') + '\n', { mode: 0o600 });
  const wranglerArgs = ['--import', pathToFileURL(path.join(root, 'scripts/sites-env.mjs')).href, path.join(root, 'node_modules/wrangler/bin/wrangler.js')];
  const common = ['DB', '--local', '--config', configPath, '--persist-to', persistTo];
  const execute = (sql) => JSON.parse(runNode([...wranglerArgs, 'd1', 'execute', ...common, '--command', sql, '--json'], { capture: true, env: { CI: '1' } }));
  const columns = {};
  for (const table of ['classrooms', 'segments', 'analyses']) columns[table] = execute(`PRAGMA table_info(${table})`)[0].results.map(row => row.name);
  const indexes = execute("SELECT name FROM sqlite_master WHERE type='index'")[0].results.map(row => row.name);
  const legacy = inferLegacyMigrations(columns, indexes);
  execute('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  const applied = execute('SELECT name FROM d1_migrations')[0].results.map(row => row.name);
  const journal = JSON.parse(await readFile(path.join(migrationsDir, 'meta/_journal.json'), 'utf8'));
  const pending = journal.entries.map(entry => entry.tag + '.sql').filter(name => !applied.includes(name));
  let backupPath = null;
  if (pending.length && legacy.length) {
    const backupDir = path.join(runtimeDir, 'backups');
    await mkdir(backupDir, { recursive: true });
    backupPath = path.join(backupDir, `classrooms-${Date.now()}.sqlite`);
    const sourceDbPath = localD1SqlitePath(persistTo, databaseId);
    await backupLocalD1Database(sourceDbPath, backupPath);
    log('升级前已备份本地数据库：' + path.relative(rootDir, backupPath));
  }
  for (const name of legacy.filter(name => !applied.includes(name))) execute(`INSERT OR IGNORE INTO d1_migrations(name) VALUES ('${name}')`);
  log('检查并应用尚未完成的本地数据库迁移。');
  runNode([...wranglerArgs, 'd1', 'migrations', 'apply', ...common], { capture: true, env: { CI: '1' } });
  log('本地数据库已就绪，已有课堂已保留。');
  return { configPath, wranglerArgs, backupPath };
}
