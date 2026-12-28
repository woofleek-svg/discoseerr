import type { NextRequest } from 'next/server';
import { noStoreJson } from '@/lib/security';

const WINDOW_MS = 60_000;
const DEFAULT_USER_LIMIT = 120;
const DEFAULT_IP_LIMIT = 300;
const MAX_BUCKETS = 10_000;

export type InboundScope = 'user' | 'ip';

export interface InboundRateLimitOptions {
  userLimitPerMinute?: number;
  ipLimitPerMinute?: number;
  now?: () => number;
}

export interface InboundRateLimitDecision {
  allowed: boolean;
  retryAfterMs: number;
}

interface Bucket {
  windowStart: number;
  count: number;
}

/** Process-local fixed windows shared by all discovery routes. */
export class InboundRateLimiter {
  private readonly userLimit: number;
  private readonly ipLimit: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: InboundRateLimitOptions = {}) {
    this.userLimit = options.userLimitPerMinute ?? DEFAULT_USER_LIMIT;
    this.ipLimit = options.ipLimitPerMinute ?? DEFAULT_IP_LIMIT;
    this.now = options.now ?? Date.now;
  }

  check(scope: InboundScope, key: string): InboundRateLimitDecision {
    const limit = scope === 'user' ? this.userLimit : this.ipLimit;
    if (limit === 0) return { allowed: true, retryAfterMs: 0 };

    const now = this.now();
    const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
    const bucketKey = `${scope}:${key}`;
    let bucket = this.buckets.get(bucketKey);
    if (!bucket || bucket.windowStart !== windowStart) {
      bucket = { windowStart, count: 0 };
      this.buckets.set(bucketKey, bucket);
    }

    if (this.buckets.size >= MAX_BUCKETS) this.pruneExpired(now);
    bucket.count += 1;
    if (bucket.count <= limit) return { allowed: true, retryAfterMs: 0 };

    return {
      allowed: false,
      retryAfterMs: Math.max(1, bucket.windowStart + WINDOW_MS - now),
    };
  }

  private pruneExpired(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.windowStart + WINDOW_MS <= now) this.buckets.delete(key);
    }
  }
}

function readLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function trustedProxyConfigured(): boolean {
  return process.env.INBOUND_TRUST_PROXY?.trim().toLowerCase() === 'true';
}

/**
 * Next route handlers do not expose the socket address. Forwarding headers are
 * therefore ignored unless the deployment explicitly opts into a trusted proxy.
 */
export function requestIp(request?: NextRequest): string {
  if (!request || !trustedProxyConfigured()) return 'direct';
  const forwarded = request.headers.get('x-forwarded-for');
  const client = forwarded?.split(',')[0]?.trim();
  return client && client.length <= 200 && !/\s/.test(client) ? client : 'direct';
}

const globalForInbound = globalThis as unknown as {
  discoseerrInboundRateLimiter?: InboundRateLimiter;
};

export function getInboundRateLimiter(): InboundRateLimiter {
  if (!globalForInbound.discoseerrInboundRateLimiter) {
    globalForInbound.discoseerrInboundRateLimiter = new InboundRateLimiter({
      userLimitPerMinute: readLimit(
        'INBOUND_USER_LIMIT_PER_MINUTE',
        DEFAULT_USER_LIMIT
      ),
      ipLimitPerMinute: readLimit('INBOUND_IP_LIMIT_PER_MINUTE', DEFAULT_IP_LIMIT),
    });
  }
  return globalForInbound.discoseerrInboundRateLimiter;
}

/** Returns a shared 429 response, or null when both limits allow the request. */
export function checkDiscoveryRateLimit(
  request: NextRequest | undefined,
  userId: number
) {
  const limiter = getInboundRateLimiter();
  const user = limiter.check('user', String(userId));
  const ip = limiter.check('ip', requestIp(request));
  const limited = !user.allowed ? user : !ip.allowed ? ip : null;
  if (!limited) return null;

  const retryAfter = Math.max(1, Math.ceil(limited.retryAfterMs / 1000));
  return noStoreJson(
    {
      error: 'Too many discovery requests. Retry later.',
      retryAfter,
    },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } }
  );
}

/** Test-only reset; production configuration is process-static. */
export function resetInboundRateLimiterForTests(): void {
  globalForInbound.discoseerrInboundRateLimiter = undefined;
}
