export interface OutboundLimiterOptions {
  /** Maximum requests executing at once across all limited outbound paths. */
  maxConcurrency?: number;
  /** Maximum request starts per second. Set to 0 to disable rate spacing. */
  maxRatePerSecond?: number;
  /** Maximum requests waiting for a concurrency slot. */
  maxQueue?: number;
  /** Maximum retries after the initial attempt for retryable HTTP responses. */
  maxRetries?: number;
  /** Base delay for exponential backoff. */
  backoffBaseMs?: number;
  /** Maximum exponential backoff component; Retry-After is always honored. */
  backoffMaxMs?: number;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryControl<T> {
  shouldRetry: (value: T) => boolean;
  retryAfterMs?: (value: T) => number | undefined;
}

export class OutboundQueueFullError extends Error {
  constructor() {
    super('Outbound request queue is full; applying backpressure.');
    this.name = 'OutboundQueueFullError';
  }
}

const DEFAULTS = {
  maxConcurrency: 4,
  maxRatePerSecond: 8,
  maxQueue: 32,
  maxRetries: 2,
  backoffBaseMs: 250,
  backoffMaxMs: 5000,
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Process-wide outbound scheduler. A full queue rejects new work instead of
 * allowing Promise.all fan-out to grow without bound.
 */
export class OutboundLimiter {
  private readonly maxConcurrency: number;
  private readonly maxRatePerSecond: number;
  private readonly maxQueue: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private active = 0;
  private nextRateAt = 0;
  private readonly queue: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(options: OutboundLimiterOptions = {}) {
    this.maxConcurrency = options.maxConcurrency ?? DEFAULTS.maxConcurrency;
    this.maxRatePerSecond = options.maxRatePerSecond ?? DEFAULTS.maxRatePerSecond;
    this.maxQueue = options.maxQueue ?? DEFAULTS.maxQueue;
    this.maxRetries = options.maxRetries ?? DEFAULTS.maxRetries;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULTS.backoffBaseMs;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULTS.backoffMaxMs;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? sleep;
  }

  schedule<T>(
    key: string | undefined,
    operation: () => Promise<T>,
    retry?: RetryControl<T>
  ): Promise<T> {
    if (key) {
      const existing = this.inFlight.get(key);
      if (existing) return existing as Promise<T>;
    }

    const promise = this.enqueue(() => this.execute(operation, retry));
    if (key) {
      this.inFlight.set(key, promise);
      const clear = () => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      };
      void promise.then(clear, clear);
    }
    return promise;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        void task()
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1;
            this.pump();
          });
      };

      if (this.active < this.maxConcurrency && this.queue.length === 0) {
        this.active += 1;
        run();
      } else if (this.queue.length >= this.maxQueue) {
        reject(new OutboundQueueFullError());
      } else {
        this.queue.push(run);
      }
    });
  }

  private pump(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const run = this.queue.shift();
      if (!run) break;
      this.active += 1;
      run();
    }
  }

  private async execute<T>(
    operation: () => Promise<T>,
    retry?: RetryControl<T>
  ): Promise<T> {
    let retries = 0;
    for (;;) {
      const rateDelay = this.reserveRateSlot();
      if (rateDelay > 0) await this.sleep(rateDelay);
      const value = await operation();
      if (!retry?.shouldRetry(value) || retries >= this.maxRetries) return value;

      const exponential = Math.min(
        this.backoffMaxMs,
        this.backoffBaseMs * 2 ** retries
      );
      const retryAfter = retry.retryAfterMs?.(value) ?? 0;
      const delay = Math.max(retryAfter, exponential) + this.random() * this.backoffBaseMs;
      retries += 1;
      await this.sleep(delay);
    }
  }

  private reserveRateSlot(): number {
    if (this.maxRatePerSecond <= 0) return 0;
    const interval = 1000 / this.maxRatePerSecond;
    const now = this.now();
    const startAt = Math.max(now, this.nextRateAt);
    this.nextRateAt = startAt + interval;
    return startAt - now;
  }
}

function readNumber(
  name: string,
  fallback: number,
  options: { integer?: boolean; allowZero?: boolean } = {}
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  const valid =
    Number.isFinite(value) &&
    (options.integer ? Number.isInteger(value) : true) &&
    (options.allowZero ? value >= 0 : value > 0);
  return valid ? value : fallback;
}

function productionDefaults(): Record<keyof typeof DEFAULTS, number> {
  const testing = process.env.VITEST === '1';
  return {
    ...DEFAULTS,
    maxRatePerSecond: testing ? 0 : DEFAULTS.maxRatePerSecond,
    backoffBaseMs: testing ? 1 : DEFAULTS.backoffBaseMs,
    backoffMaxMs: testing ? 5 : DEFAULTS.backoffMaxMs,
  };
}

const globalForOutbound = globalThis as unknown as {
  discoseerrOutboundLimiter?: OutboundLimiter;
};

export function getOutboundLimiter(): OutboundLimiter {
  if (!globalForOutbound.discoseerrOutboundLimiter) {
    const defaults = productionDefaults();
    globalForOutbound.discoseerrOutboundLimiter = new OutboundLimiter({
      maxConcurrency: readNumber('OUTBOUND_MAX_CONCURRENCY', defaults.maxConcurrency, {
        integer: true,
      }),
      maxRatePerSecond: readNumber(
        'OUTBOUND_MAX_RATE_PER_SECOND',
        defaults.maxRatePerSecond,
        { allowZero: true }
      ),
      maxQueue: readNumber('OUTBOUND_MAX_QUEUE', defaults.maxQueue, {
        integer: true,
        allowZero: true,
      }),
      maxRetries: readNumber('OUTBOUND_MAX_RETRIES', defaults.maxRetries, {
        integer: true,
        allowZero: true,
      }),
      backoffBaseMs: readNumber('OUTBOUND_BACKOFF_BASE_MS', defaults.backoffBaseMs, {
        allowZero: true,
      }),
      backoffMaxMs: readNumber('OUTBOUND_BACKOFF_MAX_MS', defaults.backoffMaxMs),
    });
  }
  return globalForOutbound.discoseerrOutboundLimiter;
}

/** Test-only reset; production configuration is process-static. */
export function resetOutboundLimiterForTests(): void {
  globalForOutbound.discoseerrOutboundLimiter = undefined;
}
