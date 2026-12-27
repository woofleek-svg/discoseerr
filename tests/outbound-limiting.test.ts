import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  OutboundLimiter,
  OutboundQueueFullError,
} from '@/lib/outbound/limiter';
import {
  outboundRequest,
  parseRetryAfterMs,
  resetOutboundLimiterForTests,
} from '@/lib/outbound/request';

process.env.DATABASE_URL = `file:/root/.hermes/profiles/github-maint-bot/cache/scratch/discoseerr-outbound-${process.pid}.db`;
process.env.SESSION_SECRET = 'outbound-test-session-secret-0123456789abcdef';
process.env.VITEST = '1';

interface RetryResult {
  status: number;
  retryAfterMs?: number;
}

function manualLimiter(options: {
  maxConcurrency?: number;
  maxQueue?: number;
  maxRatePerSecond?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}) {
  let now = 0;
  const delays: number[] = [];
  const limiter = new OutboundLimiter({
    maxRatePerSecond: 0,
    ...options,
    now: () => now,
    random: () => 0.5,
    sleep: async (ms) => {
      delays.push(ms);
      now += ms;
    },
  });
  return { limiter, delays };
}

describe('OutboundLimiter', () => {
  it('bounds concurrency and rejects work beyond the queued-work limit', async () => {
    const { limiter } = manualLimiter({ maxConcurrency: 1, maxQueue: 1 });
    let releaseFirst!: (value: string) => void;
    const first = limiter.schedule(undefined, () =>
      new Promise<string>((resolve) => {
        releaseFirst = resolve;
      })
    );
    const second = limiter.schedule(undefined, async () => 'second');
    const overflow = limiter.schedule(undefined, async () => 'overflow');

    await expect(overflow).rejects.toBeInstanceOf(OutboundQueueFullError);
    releaseFirst('first');

    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
  });

  it('coalesces duplicate in-flight work with the same key', async () => {
    const { limiter } = manualLimiter({ maxConcurrency: 2 });
    let calls = 0;
    let release!: (value: string) => void;
    const operation = () => {
      calls += 1;
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    };

    const first = limiter.schedule('artist:one', operation);
    const duplicate = limiter.schedule('artist:one', operation);
    release('shared');

    await expect(first).resolves.toBe('shared');
    await expect(duplicate).resolves.toBe('shared');
    expect(calls).toBe(1);
  });

  it('honors Retry-After and applies exponential backoff with jitter to 429/503 results', async () => {
    const { limiter, delays } = manualLimiter({
      maxConcurrency: 1,
      maxQueue: 4,
      maxRetries: 2,
      backoffBaseMs: 10,
      backoffMaxMs: 100,
    });
    const responses: RetryResult[] = [
      { status: 429, retryAfterMs: 1000 },
      { status: 503 },
      { status: 200 },
    ];

    const result = await limiter.schedule(
      'retryable',
      async () => responses.shift()!,
      {
        shouldRetry: (value) => value.status === 429 || value.status === 503,
        retryAfterMs: (value) => value.retryAfterMs,
      }
    );

    expect(result.status).toBe(200);
    expect(responses).toHaveLength(0);
    expect(delays).toEqual([1005, 25]);
  });

  it('spaces request starts according to the configured rate', async () => {
    const { limiter, delays } = manualLimiter({
      maxConcurrency: 2,
      maxQueue: 4,
      maxRatePerSecond: 2,
    });

    await Promise.all([
      limiter.schedule(undefined, async () => 'one'),
      limiter.schedule(undefined, async () => 'two'),
    ]);

    expect(delays).toEqual([500]);
  });
});

describe('outbound HTTP integration', () => {
  let server: http.Server;
  let baseUrl: string;
  let retryCalls = 0;
  let previewCalls = 0;
  let mutationCalls = 0;
  let clearDeezerPreviewCache: () => void;
  let fetchDeezerArtistPreview: typeof import('@/lib/discovery/deezer')['fetchDeezerArtistPreview'];

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/mutation') {
        mutationCalls += 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      if (url.pathname === '/retry') {
        retryCalls += 1;
        if (retryCalls === 1) {
          res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'slow down' }));
        } else if (retryCalls === 2) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unavailable' }));
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
        return;
      }
      if (url.pathname === '/artist/201/top') {
        previewCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                title: 'Munich',
                album: { title: 'The Back Room' },
                preview: 'https://cdnt-preview.dzcdn.net/editors-munich.mp3',
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    process.env.DEEZER_API_URL = baseUrl;

    ({ clearDeezerPreviewCache, fetchDeezerArtistPreview } = await import(
      '@/lib/discovery/deezer'
    ));
    const { prisma } = await import('@/lib/db');
    await prisma.$disconnect();
  });

  beforeEach(() => {
    retryCalls = 0;
    previewCalls = 0;
    mutationCalls = 0;
    clearDeezerPreviewCache();
    process.env.OUTBOUND_MAX_CONCURRENCY = '2';
    process.env.OUTBOUND_MAX_RATE_PER_SECOND = '0';
    process.env.OUTBOUND_MAX_QUEUE = '8';
    process.env.OUTBOUND_MAX_RETRIES = '2';
    process.env.OUTBOUND_BACKOFF_BASE_MS = '5';
    process.env.OUTBOUND_BACKOFF_MAX_MS = '20';
    resetOutboundLimiterForTests();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it('retries real 429/503 HTTP responses and returns the successful response', async () => {
    const response = await outboundRequest<{ ok: boolean }>({
      method: 'GET',
      url: `${baseUrl}/retry`,
      timeout: 1000,
    });

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ ok: true });
    expect(retryCalls).toBe(3);
  });

  it('does not retry non-idempotent mutations after a 503', async () => {
    const response = await outboundRequest<{ error: string }>({
      method: 'POST',
      url: `${baseUrl}/mutation`,
      data: { name: 'once' },
      timeout: 1000,
      validateStatus: () => true,
    });

    expect(response.status).toBe(503);
    expect(mutationCalls).toBe(1);
  });

  it('coalesces concurrent preview lookups and preserves the preview cache', async () => {
    const opts = { artistName: 'Editors', deezerArtistId: 201 };
    const [first, duplicate] = await Promise.all([
      fetchDeezerArtistPreview(opts),
      fetchDeezerArtistPreview(opts),
    ]);

    expect(first).toMatchObject({ trackTitle: 'Munich', deezerArtistId: 201 });
    expect(duplicate).toEqual(first);
    expect(previewCalls).toBe(1);

    const cached = await fetchDeezerArtistPreview(opts);
    expect(cached).toEqual(first);
    expect(previewCalls).toBe(1);
  });

  it('parses delta-second and HTTP-date Retry-After values', () => {
    const now = Date.parse('2026-12-27T12:00:00Z');
    expect(parseRetryAfterMs('2', now)).toBe(2000);
    expect(parseRetryAfterMs('2026-12-27T12:00:03Z', now)).toBe(3000);
    expect(parseRetryAfterMs('not-a-date', now)).toBeUndefined();
  });
});
