import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const scratch = '/root/.hermes/profiles/github-maint-bot/cache/scratch';
const dbPath = path.join(
  scratch,
  `discoseerr-scheduler-${process.pid}-${randomUUID()}.db`
);
process.env.DATABASE_URL = `file:${dbPath}`;
process.env.SESSION_SECRET = 'scheduler-test-session-secret-0123456789abcdef';
process.env.VITEST = '1';

async function initializeDb() {
  const { ensureDbInitialized, prisma } = await import('@/lib/db');
  await ensureDbInitialized();
  return prisma;
}

afterAll(async () => {
  const { prisma } = await import('@/lib/db');
  await prisma.$disconnect();
  await Promise.all(
    [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map((file) =>
      fs.rm(file, { force: true })
    )
  );
});

describe('SQLite distributed run coordinator', () => {
  it('elects exactly one replica for a scheduled fire', async () => {
    await initializeDb();
    const { SqliteRunCoordinator } = await import(
      '@/lib/scheduler/coordinator'
    );
    const first = new SqliteRunCoordinator();
    const second = new SqliteRunCoordinator();
    const key = `test:${randomUUID()}`;

    const claims = await Promise.all([
      first.shouldRun(key, 60_000),
      second.shouldRun(key, 60_000),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
    const winner = claims[0] ? first : second;
    const loser = claims[0] ? second : first;
    expect(await loser.shouldRun(key, 60_000)).toBe(false);

    await winner.onComplete(key);
    expect(await loser.shouldRun(key, 60_000)).toBe(true);
    await loser.onComplete(key);
  });

  it('does not release a replacement lease when an expired owner completes', async () => {
    await initializeDb();
    const { SqliteRunCoordinator } = await import(
      '@/lib/scheduler/coordinator'
    );
    const expiredOwner = new SqliteRunCoordinator();
    const replacement = new SqliteRunCoordinator();
    const observer = new SqliteRunCoordinator();
    const key = `test:${randomUUID()}`;

    expect(await expiredOwner.shouldRun(key, 0)).toBe(true);
    expect(await replacement.shouldRun(key, 60_000)).toBe(true);
    await expiredOwner.onComplete(key);
    expect(await observer.shouldRun(key, 60_000)).toBe(false);

    await replacement.onComplete(key);
    expect(await observer.shouldRun(key, 60_000)).toBe(true);
    await observer.onComplete(key);
  });

  it('runs one real node-cron callback across two replicas', async () => {
    await initializeDb();
    const cron = (await import('node-cron')).default;
    const { SqliteRunCoordinator } = await import(
      '@/lib/scheduler/coordinator'
    );
    const name = `test-${randomUUID()}`;
    let calls = 0;
    const makeTask = () =>
      cron.schedule(
        '* * * * * *',
        async () => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
        },
        {
          name,
          noOverlap: true,
          distributed: true,
          runCoordinator: new SqliteRunCoordinator(),
          distributedLease: 60_000,
        }
      );

    // Start just after a one-second boundary so both tasks share the next fire.
    await new Promise((resolve) =>
      setTimeout(resolve, 1000 - (Date.now() % 1000) + 10)
    );
    const first = makeTask();
    const second = makeTask();
    try {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(calls).toBe(1);
    } finally {
      first.destroy();
      second.destroy();
    }
  });
});
