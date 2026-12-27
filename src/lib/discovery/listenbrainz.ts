import { outboundRequest } from '@/lib/outbound/request';
import {
  findSimilarityCacheBatch,
  upsertSimilarityCacheRow,
} from '@/lib/discovery/store';

export interface NeighborEdge {
  mbid: string;
  name: string;
  comment: string | null;
  type: string | null;
  score: number;
}

const ALGORITHM =
  'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';
const NON_EMPTY_TTL_MS = 30 * 86_400_000;
const EMPTY_TTL_MS = 86_400_000;
const CHUNK_SIZE = 18;
const MAX_NEIGHBORS_PER_SEED = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const globalForLb = globalThis as unknown as {
  lastLbPostAt?: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postSimilarArtistsChunk(
  endpoint: string,
  chunk: string[]
): Promise<unknown> {
  const minGapMs = process.env.VITEST ? 0 : 350;
  if (minGapMs > 0 && globalForLb.lastLbPostAt) {
    const wait = minGapMs - (Date.now() - globalForLb.lastLbPostAt);
    if (wait > 0) await sleep(wait);
  }
  globalForLb.lastLbPostAt = Date.now();

  const res = await outboundRequest<unknown>(
    {
      method: 'POST',
      url: endpoint,
      data: [{ artist_mbids: chunk, algorithm: ALGORITHM }],
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 7000,
      validateStatus: () => true,
    },
    {
      coalesceKey: `listenbrainz:${endpoint}:${ALGORITHM}:${[...chunk].sort().join(',')}`,
    }
  );

  if (res.status >= 200 && res.status < 300) return res.data;
  throw new Error(`ListenBrainz returned HTTP ${res.status}`);
}

function listenBrainzBase(): string {
  return (process.env.LISTENBRAINZ_LABS_URL || 'https://labs.api.listenbrainz.org').replace(
    /\/$/,
    ''
  );
}

function parseNeighborsJson(raw: string): NeighborEdge[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (n): n is NeighborEdge =>
        typeof n === 'object' &&
        n !== null &&
        typeof n.mbid === 'string' &&
        typeof n.name === 'string' &&
        typeof n.score === 'number'
    );
  } catch {
    return [];
  }
}

/**
 * Resolves ListenBrainz community co-listening neighbors in batches, backed by
 * persistent SQLite `ArtistSimilarityCache` (30d TTL for hits, 24h for empty).
 * Degrades cleanly to stale cache or `[]` if ListenBrainz Labs is unreachable.
 */
export async function getArtistNeighborsBatch(
  seeds: Array<{ mbid: string; name: string }>
): Promise<Map<string, NeighborEdge[]>> {
  const result = new Map<string, NeighborEdge[]>();
  const seedNames = new Map<string, string>();

  for (const s of seeds) {
    const mbid = s.mbid?.trim().toLowerCase();
    if (!mbid || !UUID_RE.test(mbid)) continue;
    if (!seedNames.has(mbid)) {
      seedNames.set(mbid, s.name?.trim() || mbid);
    }
  }

  const uniqueMbids = Array.from(seedNames.keys());
  if (uniqueMbids.length === 0) return result;

  const cachedRows = await findSimilarityCacheBatch(uniqueMbids).catch(() => []);

  const staleFallback = new Map<string, NeighborEdge[]>();
  const now = Date.now();
  const missing: string[] = [];

  const cachedByMbid = new Map(cachedRows.map((r) => [r.sourceMbid.toLowerCase(), r]));
  for (const mbid of uniqueMbids) {
    const row = cachedByMbid.get(mbid);
    if (row) {
      const neighbors = parseNeighborsJson(row.neighborsJson);
      const ttl = neighbors.length > 0 ? NON_EMPTY_TTL_MS : EMPTY_TTL_MS;
      if (now - row.fetchedAt.getTime() <= ttl) {
        result.set(mbid, neighbors);
        continue;
      }
      staleFallback.set(mbid, neighbors);
    }
    missing.push(mbid);
  }

  if (missing.length === 0) return result;

  const endpoint = `${listenBrainzBase()}/similar-artists/json`;

  for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
    const chunk = missing.slice(i, i + CHUNK_SIZE);
    try {
      const payload = await postSimilarArtistsChunk(endpoint, chunk);
      const rawRows = Array.isArray(payload) ? payload : [];
      const grouped = new Map<string, Map<string, NeighborEdge>>();
      for (const seedMbid of chunk) {
        grouped.set(seedMbid, new Map());
      }

      for (const item of rawRows) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const refMbid = String(row.reference_mbid ?? '').trim().toLowerCase();
        const neighborMbid = String(row.artist_mbid ?? '').trim().toLowerCase();
        const score = Number(row.score ?? 0);

        if (
          !refMbid ||
          !neighborMbid ||
          !UUID_RE.test(neighborMbid) ||
          neighborMbid === refMbid ||
          !Number.isFinite(score) ||
          score <= 0
        ) {
          continue;
        }

        const bucket = grouped.get(refMbid);
        if (!bucket) continue;

        const name = String(row.name ?? '').trim();
        if (!name) continue;

        const comment = row.comment ? String(row.comment).trim() || null : null;
        const type = row.type ? String(row.type).trim() || null : null;

        const prev = bucket.get(neighborMbid);
        if (!prev || score > prev.score) {
          bucket.set(neighborMbid, {
            mbid: neighborMbid,
            name,
            comment,
            type,
            score,
          });
        }
      }

      const nowDate = new Date();
      for (const seedMbid of chunk) {
        const edges = Array.from(grouped.get(seedMbid)?.values() ?? [])
          .sort((a, b) => b.score - a.score)
          .slice(0, MAX_NEIGHBORS_PER_SEED);
        result.set(seedMbid, edges);

        const sourceName = seedNames.get(seedMbid) ?? seedMbid;
        const serialized = JSON.stringify(edges);
        await upsertSimilarityCacheRow({
          sourceMbid: seedMbid,
          sourceName,
          neighborsJson: serialized,
          fetchedAt: nowDate,
        }).catch(() => {});
      }
    } catch {
      for (const seedMbid of chunk) {
        result.set(seedMbid, staleFallback.get(seedMbid) ?? []);
      }
    }
  }

  return result;
}
