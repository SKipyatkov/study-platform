import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, chmod, rm, link, unlink, access } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';

const quote = value => `"${value.replaceAll('"', '""')}"`;
const checksum = data => createHash('sha256').update(data).digest('hex');

function inspectDatabase(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw new Error('Проверка целостности SQLite не пройдена');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Нарушены связи данных SQLite');
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const counts = Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT count(*) AS count FROM ${quote(name)}`).get().count]));
    return { schemaVersion: db.prepare('PRAGMA user_version').get().user_version, counts };
  } finally { db.close(); }
}

/** Consistent SQLite backup includes committed WAL data; does not copy a live database file. */
export async function createDatabaseBackup(sourcePath, backupRoot) {
  const source = resolve(sourcePath);
  await access(source);
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(resolve(backupRoot), 'snapshot-'));
  await chmod(directory, 0o700);
  const snapshot = join(directory, 'database.sqlite');
  try {
    const db = new DatabaseSync(source, { readOnly: true });
    try { await backup(db, snapshot); } finally { db.close(); }
    await chmod(snapshot, 0o600);
    const info = inspectDatabase(snapshot);
    const manifest = {
      format: 'master-koda-sqlite-backup', version: 1,
      createdAt: new Date().toISOString(),
      database: { file: 'database.sqlite', sha256: checksum(await readFile(snapshot)), ...info },
      scope: 'SQLite only; media and external files are not included',
    };
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    return { directory, manifest };
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}

/** Restores to a NEW path only. Never overwrite a running or existing database. */
export async function restoreDatabaseBackup(snapshotDirectory, destinationPath) {
  const manifest = JSON.parse(await readFile(join(snapshotDirectory, 'manifest.json'), 'utf8'));
  if (manifest.format !== 'master-koda-sqlite-backup' || manifest.version !== 1 || manifest.database?.file !== 'database.sqlite') {
    throw new Error('Неизвестный формат резервной копии');
  }
  const snapshotPath = join(snapshotDirectory, 'database.sqlite');
  const data = await readFile(snapshotPath);
  if (checksum(data) !== manifest.database.sha256) throw new Error('Контрольная сумма резервной копии не совпадает');
  const verified = inspectDatabase(snapshotPath);
  if (JSON.stringify(verified.counts) !== JSON.stringify(manifest.database.counts) || verified.schemaVersion !== manifest.database.schemaVersion) {
    throw new Error('Состав резервной копии не соответствует манифесту');
  }
  const destination = resolve(destinationPath);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  // Stage in the same filesystem; publish with link() for atomic no-overwrite semantics.
  const stagingDirectory = await mkdtemp(join(dirname(destination), '.restore-'));
  await chmod(stagingDirectory, 0o700);
  const stagingPath = join(stagingDirectory, 'database.sqlite');
  try {
    await writeFile(stagingPath, data, { flag: 'wx', mode: 0o600 });
    const db = new DatabaseSync(stagingPath);
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; DELETE FROM sessions; COMMIT; PRAGMA wal_checkpoint(TRUNCATE);');
    } finally { db.close(); }
    const result = inspectDatabase(stagingPath);
    for (const [table, count] of Object.entries(verified.counts)) {
      if (result.counts[table] !== (table === 'sessions' ? 0 : count)) throw new Error(`Восстановление изменило таблицу ${table}`);
    }
    // Orphan WAL/SHM also make a destination unsafe to reuse.
    for (const suffix of ['-wal', '-shm']) {
      try { await access(destination + suffix); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      throw new Error('Для пути восстановления уже существуют служебные файлы SQLite');
    }
    await link(stagingPath, destination);
    await unlink(stagingPath);
    return { path: destination, schemaVersion: result.schemaVersion, counts: result.counts, sessionsRevoked: true };
  } finally { await rm(stagingDirectory, { recursive: true, force: true }); }
}
