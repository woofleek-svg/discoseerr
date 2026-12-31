import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

function databasePath() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl?.startsWith('file:')) {
    throw new Error('DATABASE_URL must be a SQLite file: URL');
  }
  const rawPath = databaseUrl.slice(5).split('?')[0].trim();
  if (!rawPath || rawPath === ':memory:') {
    throw new Error('DATABASE_URL must identify an on-disk SQLite database');
  }
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath);
}

function sqlLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function checkIntegrity(database) {
  const result = database.prepare('PRAGMA integrity_check;').get();
  if (result?.integrity_check !== 'ok') {
    throw new Error(`SQLite integrity check failed: ${String(result?.integrity_check)}`);
  }
}

async function backup(destination) {
  const source = databasePath();
  const target = path.resolve(destination);
  if (target === source) throw new Error('Backup destination must differ from the live database');
  if (await fileExists(target)) throw new Error(`Backup destination already exists: ${target}`);
  await mkdir(path.dirname(target), { recursive: true });

  const database = new DatabaseSync(source, { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout = 5000;');
    database.exec(`VACUUM INTO ${sqlLiteral(target)};`);
  } finally {
    database.close();
  }
  console.log(`SQLite backup written to ${target}`);
}

async function restore(sourceArgument) {
  const target = databasePath();
  const source = path.resolve(sourceArgument);
  if (source === target) throw new Error('Restore source must differ from the live database');
  if (!(await fileExists(source))) throw new Error(`Backup does not exist: ${source}`);

  const candidate = new DatabaseSync(source, { readOnly: true });
  try {
    checkIntegrity(candidate);
  } finally {
    candidate.close();
  }

  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.restore-${process.pid}.tmp`;
  await rm(temporary, { force: true });
  await copyFile(source, temporary);
  const restored = new DatabaseSync(temporary);
  try {
    checkIntegrity(restored);
  } finally {
    restored.close();
  }

  // The application is stopped by the host wrapper before restoration. Remove
  // stale sidecar files so SQLite cannot replay them over the restored database.
  await rm(`${target}-wal`, { force: true });
  await rm(`${target}-shm`, { force: true });
  await rename(temporary, target);
  console.log(`SQLite database restored from ${source}`);
}

const [command, argument, ...extra] = process.argv.slice(2);
try {
  if (extra.length > 0 || !argument) throw new Error('Usage: node sqlite-recovery.mjs <backup|restore> <file>');
  if (command === 'backup') {
    await backup(argument);
  } else if (command === 'restore') {
    await restore(argument);
  } else {
    throw new Error('Usage: node sqlite-recovery.mjs <backup|restore> <file>');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
