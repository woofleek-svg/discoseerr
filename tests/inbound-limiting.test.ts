import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InboundRateLimiter,
  checkDiscoveryRateLimit,
  getInboundRateLimiter,
  resetInboundRateLimiterForTests,
} from '@/lib/inbound/rate-limit';
import { GET as getSearch } from '@/app/api/search/route';
import { GET as getDiscover } from '@/app/api/discover/route';
import { GET as getDiscoverPreview } from '@/app/api/discover/preview/route';
import { GET as getSimilarArtists } from '@/app/api/artist/[mbzId]/similar/route';

const routeState = vi.hoisted(() => ({
  userId: 1,
  searchCalls: 0,
}));

vi.mock('@/lib/auth/session', () => ({
  requireUser: async () => ({ id: routeState.userId, role: 'USER' }),
  authErrorResponse: () => null,
}));

vi.mock('@/lib/db', () => ({
  prisma: {
    request: { findMany: async () => [] },
    album: { findMany: async () => [] },
  },
}));

vi.mock('@/lib/lidarr/client', () => ({
  LidarrApiError: class LidarrApiError extends Error {
    status = 502;
  },
  LidarrNotConfiguredError: class LidarrNotConfiguredError extends Error {},
  extractCoverUrl: () => null,
  lidarrClient: {
    search: async () => {
      routeState.searchCalls += 1;
      return { artists: [], albums: [], mbidQuery: null };
    },
    getLibraryArtists: async () => [],
    getQueue: async () => ({ records: [] }),
  },
}));

vi.mock('@/lib/discovery/engine', () => ({
  buildUserDiscovery: async () => ({ artists: [] }),
  emptyDiscoveryPayload: () => ({ artists: [] }),
}));

vi.mock('@/lib/discovery/deezer', () => ({
  fetchDeezerArtistPreview: async () => ({ artistName: 'Daft Punk' }),
}));

vi.mock('@/lib/discovery/similar', () => ({
  getSimilarArtistsForMbz: async () => ({ artists: [] }),
}));

vi.mock('@/lib/settings', () => ({
  getSettings: async () => ({ lidarrApiKey: null }),
}));

const UUID = '056e4f3e-d505-4dad-8ec1-d04f521cbb56';

function request(path: string, forwardedFor?: string): NextRequest {
  return new NextRequest(`http://localhost:3600${path}`, {
    headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : undefined,
  });
}

const limitedRoutes = [
  {
    name: '/api/search',
    run: (req: NextRequest) => getSearch(req),
    path: '/api/search?term=daft',
  },
  {
    name: '/api/discover',
    run: (req: NextRequest) => getDiscover(req),
    path: '/api/discover',
  },
  {
    name: '/api/discover/preview',
    run: (req: NextRequest) => getDiscoverPreview(req),
    path: '/api/discover/preview?artist=Daft%20Punk',
  },
  {
    name: '/api/artist/[mbzId]/similar',
    run: (req: NextRequest) =>
      getSimilarArtists(req, { params: Promise.resolve({ mbzId: UUID }) }),
    path: `/api/artist/${UUID}/similar`,
  },
];

describe('InboundRateLimiter', () => {
  it('limits each user independently and resets after the window', () => {
    let now = 0;
    const limiter = new InboundRateLimiter({
      userLimitPerMinute: 2,
      ipLimitPerMinute: 0,
      now: () => now,
    });

    expect(limiter.check('user', 'alice').allowed).toBe(true);
    expect(limiter.check('user', 'alice').allowed).toBe(true);
    const limited = limiter.check('user', 'alice');
    expect(limited.allowed).toBe(false);
    expect(limited.retryAfterMs).toBe(60_000);
    expect(limiter.check('user', 'bob').allowed).toBe(true);

    now = 60_000;
    expect(limiter.check('user', 'alice').allowed).toBe(true);
  });

  it('limits each IP independently and can disable a scope', () => {
    const limiter = new InboundRateLimiter({
      userLimitPerMinute: 0,
      ipLimitPerMinute: 1,
      now: () => 0,
    });

    expect(limiter.check('ip', '192.0.2.1').allowed).toBe(true);
    expect(limiter.check('ip', '192.0.2.1').allowed).toBe(false);
    expect(limiter.check('ip', '192.0.2.2').allowed).toBe(true);
    expect(limiter.check('user', 'alice').allowed).toBe(true);
    expect(limiter.check('user', 'alice').allowed).toBe(true);
  });

  it('reads positive limits, treats zero as disabled, and ignores invalid values', () => {
    process.env.INBOUND_USER_LIMIT_PER_MINUTE = '2';
    process.env.INBOUND_IP_LIMIT_PER_MINUTE = '0';
    resetInboundRateLimiterForTests();
    const limiter = getInboundRateLimiter();

    expect(limiter.check('user', 'alice').allowed).toBe(true);
    expect(limiter.check('user', 'alice').allowed).toBe(true);
    expect(limiter.check('user', 'alice').allowed).toBe(false);
    expect(limiter.check('ip', '192.0.2.1').allowed).toBe(true);
    expect(limiter.check('ip', '192.0.2.1').allowed).toBe(true);

    process.env.INBOUND_USER_LIMIT_PER_MINUTE = 'invalid';
    resetInboundRateLimiterForTests();
    const fallback = getInboundRateLimiter();
    for (let index = 0; index < 120; index += 1) {
      expect(fallback.check('user', 'alice').allowed).toBe(true);
    }
    expect(fallback.check('user', 'alice').allowed).toBe(false);
  });
});

describe('discovery route rate limits', () => {
  beforeEach(() => {
    routeState.userId = 1;
    routeState.searchCalls = 0;
    process.env.INBOUND_USER_LIMIT_PER_MINUTE = '1';
    process.env.INBOUND_IP_LIMIT_PER_MINUTE = '100';
    process.env.INBOUND_TRUST_PROXY = 'false';
    resetInboundRateLimiterForTests();
  });

  it.each(limitedRoutes)('returns a consistent 429 from $name', async ({ run, path }) => {
    const first = await run(request(path));
    expect(first.status).toBe(200);

    const second = await run(request(path));
    expect(second.status).toBe(429);
    expect(second.headers.get('cache-control')).toBe('no-store, max-age=0');
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
    const body = (await second.json()) as { error: string; retryAfter: number };
    expect(body.error).toContain('Retry later');
    expect(body.retryAfter).toBe(Number(second.headers.get('retry-after')));
    expect(routeState.searchCalls).toBeLessThanOrEqual(1);
  });

  it('applies the per-IP limit across different authenticated users', async () => {
    process.env.INBOUND_USER_LIMIT_PER_MINUTE = '100';
    process.env.INBOUND_IP_LIMIT_PER_MINUTE = '1';
    resetInboundRateLimiterForTests();

    expect((await getSearch(request('/api/search?term=daft'))).status).toBe(200);
    routeState.userId = 2;
    const limited = await getSearch(request('/api/search?term=daft'));
    expect(limited.status).toBe(429);
    expect(routeState.searchCalls).toBe(1);
  });

  it('ignores forwarding headers unless a trusted proxy is configured', async () => {
    process.env.INBOUND_USER_LIMIT_PER_MINUTE = '100';
    process.env.INBOUND_IP_LIMIT_PER_MINUTE = '1';
    resetInboundRateLimiterForTests();

    expect(
      (await getSearch(request('/api/search?term=daft', '192.0.2.1'))).status
    ).toBe(200);
    routeState.userId = 2;
    expect(
      (await getSearch(request('/api/search?term=daft', '192.0.2.2'))).status
    ).toBe(429);
  });

  it('uses the first forwarding address only behind a trusted proxy', async () => {
    process.env.INBOUND_USER_LIMIT_PER_MINUTE = '100';
    process.env.INBOUND_IP_LIMIT_PER_MINUTE = '1';
    process.env.INBOUND_TRUST_PROXY = 'true';
    resetInboundRateLimiterForTests();

    expect(
      (await getSearch(request('/api/search?term=daft', '192.0.2.1, 10.0.0.1'))).status
    ).toBe(200);
    routeState.userId = 2;
    expect(
      (await getSearch(request('/api/search?term=daft', '192.0.2.2'))).status
    ).toBe(200);
    routeState.userId = 3;
    expect(
      (await getSearch(request('/api/search?term=daft', '192.0.2.1'))).status
    ).toBe(429);
  });

  it('exposes the same retry guidance to direct helper callers', async () => {
    const req = request('/api/search');
    expect(checkDiscoveryRateLimit(req, 1)).toBeNull();
    const response = checkDiscoveryRateLimit(req, 1);
    expect(response?.status).toBe(429);
    expect(Number(response?.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
