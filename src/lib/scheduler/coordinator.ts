import { randomUUID } from 'node:crypto';
import type { RunCoordinator } from 'node-cron';
import { ensureDbInitialized, prisma } from '@/lib/db';

const LOCK_PREFIX = 'node-cron:lock:';

/**
 * Coordinates node-cron fires through the shared SQLite settings store.
 * The conditional upsert is atomic across application replicas.
 */
export class SqliteRunCoordinator implements RunCoordinator {
  private readonly tokens = new Map<string, string>();

  async shouldRun(key: string, leaseMs: number): Promise<boolean> {
    await ensureDbInitialized();

    const storageKey = `${LOCK_PREFIX}${key}`;
    const token = randomUUID();
    const now = Date.now();
    const value = `${token}:${now + leaseMs}`;
    const claimed = await prisma.$executeRaw`
      INSERT INTO "Setting" ("key", "value")
      VALUES (${storageKey}, ${value})
      ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"
      WHERE CAST(
        substr("Setting"."value", instr("Setting"."value", ':') + 1)
        AS INTEGER
      ) <= ${now}
    `;

    if (claimed === 0) return false;
    this.tokens.set(key, value);
    return true;
  }

  async onComplete(key: string): Promise<void> {
    const value = this.tokens.get(key);
    if (value === undefined) return;
    this.tokens.delete(key);

    // A replacement owner may have acquired the lease after this one expired.
    await prisma.$executeRaw`
      DELETE FROM "Setting"
      WHERE "key" = ${`${LOCK_PREFIX}${key}`} AND "value" = ${value}
    `;
  }
}
