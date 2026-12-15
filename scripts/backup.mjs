import { createDatabaseBackup, restoreDatabaseBackup } from './database-backup.mjs';

const [operation, source, destination] = process.argv.slice(2);
try {
  if (operation === 'create' && !source && !destination) {
    const result = await createDatabaseBackup(process.env.DB_PATH || 'data/platform.sqlite', process.env.BACKUP_DIR || 'backups');
    console.log(`Резервная копия создана и проверена: ${result.directory}`);
  } else if (operation === 'restore' && source && destination) {
    const result = await restoreDatabaseBackup(source, destination);
    console.log(`База восстановлена в новый файл: ${result.path}. Все прежние сессии отозваны.`);
  } else {
    throw new Error('Использование: npm run backup | npm run restore -- <каталог копии> <новый путь SQLite>');
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
