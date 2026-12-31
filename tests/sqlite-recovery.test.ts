import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const scratch = path.join(
  process.env.TMPDIR ?? '/tmp',
  `discoseerr-sqlite-recovery-${process.pid}`
);

const globalForPrisma = globalThis as unknown as {
  prisma?: { $disconnect: () => Promise<void> };
  prismaInitPromises?: Map<string, Promise<void>>;
};

async function resetDatabase(): Promise<void> {
  await globalForPrisma.prisma?.$disconnect();
  delete globalForPrisma.prisma;
  delete globalForPrisma.prismaInitPromises;
  vi.resetModules();
}

async function initializeDatabase(databasePath: string) {
  await resetDatabase();
  await mkdir(scratch, { recursive: true });
  process.env.DATABASE_URL = `file:${databasePath}`;
  const database = await import('../src/lib/db');
  await database.ensureDbInitialized();
  return database.prisma;
}

async function seedRequest(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'INSERT INTO "User" ("id", "plexUsername", "role", "createdAt", "updatedAt") VALUES (1, \'recovery-user\', \'USER\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);'
  );
  await prisma.$executeRawUnsafe(
    'INSERT INTO "Artist" ("id", "foreignArtistId", "title", "createdAt", "updatedAt") VALUES (1, \'recovery-artist\', \'Recovery Artist\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);'
  );
  await prisma.$executeRawUnsafe(
    'INSERT INTO "Request" ("id", "type", "status", "userId", "artistId", "createdAt", "updatedAt") VALUES (1, \'ARTIST\', \'PENDING\', 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);'
  );
}

afterEach(async () => {
  await resetDatabase();
  await rm(scratch, { recursive: true, force: true });
});

describe('SQLite recovery migrations', () => {
  it('initializes a fresh database and preserves a new request', async () => {
    const prisma = await initializeDatabase(path.join(scratch, 'fresh.db'));
    await seedRequest(prisma);

    const columns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      'PRAGMA table_info("Request");'
    );
    const rows = await prisma.$queryRawUnsafe<
      Array<{ type: string; status: string; qualityProfileId: number | null }>
    >('SELECT type, status, qualityProfileId FROM "Request";');

    expect(columns.some((column) => column.name === 'qualityProfileId')).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'ARTIST', status: 'PENDING', qualityProfileId: null });
  });

  it('baselines a legacy schema without qualityProfileId and retains its rows', async () => {
    await rm(scratch, { recursive: true, force: true });
    await mkdir(scratch, { recursive: true });
    const databasePath = path.join(scratch, 'legacy.db');
    const migration = await readFile(
      path.join(process.cwd(), 'prisma/migrations/20261227000000_init/migration.sql'),
      'utf8'
    );
    const legacySql = migration
      .split('\n')
      .filter((line) => !line.includes('"qualityProfileId"'))
      .join('\n');
    const legacy = new PrismaClient({
      datasources: { db: { url: `file:${databasePath}` } },
    });
    for (const statement of legacySql.split(';')) {
      if (statement.trim()) await legacy.$executeRawUnsafe(statement);
    }
    await legacy.$executeRawUnsafe(
      'INSERT INTO "User" ("id", "plexUsername", "role", "createdAt", "updatedAt") VALUES (1, \'legacy-user\', \'USER\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);'
    );
    await legacy.$executeRawUnsafe(
      'INSERT INTO "Artist" ("id", "foreignArtistId", "title", "createdAt", "updatedAt") VALUES (1, \'legacy-artist\', \'Legacy Artist\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);'
    );
    await legacy.$executeRawUnsafe(
      'INSERT INTO "Request" ("id", "type", "status", "userId", "artistId", "createdAt", "updatedAt") VALUES (1, \'ARTIST\', \'PENDING\', 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);'
    );
    await legacy.$disconnect();

    const prisma = await initializeDatabase(databasePath);
    const columns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      'PRAGMA table_info("Request");'
    );
    const rows = await prisma.$queryRawUnsafe<
      Array<{ plexUsername: string; qualityProfileId: number | null }>
    >(
      'SELECT u.plexUsername, r.qualityProfileId FROM "Request" r JOIN "User" u ON u.id = r.userId;'
    );
    const migrations = await prisma.$queryRawUnsafe<Array<{ migration_name: string }>>(
      'SELECT migration_name FROM _prisma_migrations;'
    );

    expect(columns.some((column) => column.name === 'qualityProfileId')).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ plexUsername: 'legacy-user', qualityProfileId: null });
    expect(migrations.map((migration) => migration.migration_name)).toContain(
      '20261227000000_init'
    );
  });
});
