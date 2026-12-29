import cron, { type ScheduledTask } from 'node-cron';
import { pollApprovedRequests } from '@/lib/scheduler/poller';
import { SqliteRunCoordinator } from '@/lib/scheduler/coordinator';
import { safeErrorMessage } from '@/lib/security';

const globalForScheduler = globalThis as unknown as {
  __discoseerrCronTask?: ScheduledTask;
};

const POLL_DISTRIBUTED_LEASE_MS = 10 * 60 * 1000;

export function startScheduler(): void {
  if (globalForScheduler.__discoseerrCronTask) {
    return;
  }

  const task = cron.schedule(
    '*/5 * * * *',
    async () => {
      try {
        await pollApprovedRequests();
      } catch (err) {
        console.error(
          '[discoseerr] scheduled Lidarr poll error:',
          safeErrorMessage(err, 'Scheduled poll error')
        );
      }
    },
    {
      name: 'discoseerr-lidarr-poll',
      noOverlap: true,
      distributed: true,
      runCoordinator: new SqliteRunCoordinator(),
      distributedLease: POLL_DISTRIBUTED_LEASE_MS,
    }
  );

  globalForScheduler.__discoseerrCronTask = task;
}

export function stopScheduler(): void {
  const task = globalForScheduler.__discoseerrCronTask;
  if (!task) return;

  globalForScheduler.__discoseerrCronTask = undefined;
  task.destroy();
}
