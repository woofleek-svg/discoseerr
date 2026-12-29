import type { ScheduledTask } from 'node-cron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  schedule: vi.fn(),
  poll: vi.fn(),
}));

vi.mock('node-cron', () => ({
  default: { schedule: mocks.schedule },
}));

vi.mock('@/lib/scheduler/poller', () => ({
  pollApprovedRequests: mocks.poll,
}));

type SchedulerModule = {
  startScheduler: () => void;
  stopScheduler?: () => void;
};

async function loadScheduler(): Promise<SchedulerModule> {
  return (await import('@/lib/scheduler')) as unknown as SchedulerModule;
}

function taskDouble(): ScheduledTask {
  return { destroy: vi.fn() } as unknown as ScheduledTask;
}

describe('Lidarr scheduler lifecycle', () => {
  beforeEach(() => {
    mocks.schedule.mockReset();
    mocks.poll.mockReset();
  });

  afterEach(async () => {
    const scheduler = await loadScheduler();
    scheduler.stopScheduler?.();
  });

  it('starts one distributed task and keeps its claim until polling finishes', async () => {
    const task = taskDouble();
    mocks.schedule.mockReturnValue(task);
    const scheduler = await loadScheduler();

    scheduler.startScheduler();
    scheduler.startScheduler();

    expect(mocks.schedule).toHaveBeenCalledTimes(1);
    const [expression, callback, options] = mocks.schedule.mock.calls[0] as [
      string,
      () => Promise<void>,
      Record<string, unknown>,
    ];
    expect(expression).toBe('*/5 * * * *');
    expect(options).toMatchObject({
      name: 'discoseerr-lidarr-poll',
      noOverlap: true,
      distributed: true,
      distributedLease: 600_000,
    });
    expect(options.runCoordinator).toBeDefined();

    let finishPoll!: () => void;
    mocks.poll.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishPoll = resolve;
        })
    );
    let settled = false;
    const running = callback().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finishPoll();
    await running;
    expect(mocks.poll).toHaveBeenCalledTimes(1);
  });

  it('destroys the task on shutdown and allows a clean restart', async () => {
    const firstTask = taskDouble();
    const secondTask = taskDouble();
    mocks.schedule.mockReturnValueOnce(firstTask).mockReturnValueOnce(secondTask);
    const scheduler = await loadScheduler();

    scheduler.startScheduler();
    scheduler.stopScheduler?.();

    expect(firstTask.destroy).toHaveBeenCalledTimes(1);
    scheduler.startScheduler();
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
  });
});
