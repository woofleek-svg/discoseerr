import { normalizeArtistName } from '@/lib/discovery/plex-history';
import { outboundRequest } from '@/lib/outbound/request';
import {
  findArtistMediaCacheBatch,
  findArtistMediaCacheOne,
  upsertArtistMediaCacheRow,
} from '@/lib/discovery/store';

export interface ArtistMediaInfo {
  deezerArtistId: number | null;
  coverUrl: string | null;
}

export interface ArtistPreviewTrack {
  trackTitle: string;
  albumTitle: string | null;
  previewUrl: string;
  deezerArtistId: number;
}

const HIT_TTL_MS = 30 * 86_400_000;
const MISS_TTL_MS = 3 * 86_400_000;
const PREVIEW_TTL_MS = 5 * 60_000;
const MAX_FETCH_PER_BATCH = 24;
const CONCURRENCY = 6;

const globalForDeezer = globalThis as unknown as {
  deezerPreviewCache?: Map<string, { expiresAt: number; value: ArtistPreviewTrack }>;
};

export function clearDeezerPreviewCache(): void {
  globalForDeezer.deezerPreviewCache?.clear();
}

function deezerBase(): string {
  return (process.env.DEEZER_API_URL || 'https://api.deezer.com').replace(/\/$/, '');
}

function deezerGet<T>(
  path: string,
  params: Record<string, string | number>,
  timeout: number
) {
  return outboundRequest<T>({
    method: 'GET',
    url: `${deezerBase()}${path}`,
    params,
    timeout,
  });
}

function isValidHttpUrl(raw?: string | null): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Rejects Deezer placeholder silhouettes whose path contains `/images/artist//`. */
export function isValidDeezerCover(url?: string | null): boolean {
  if (!isValidHttpUrl(url)) return false;
  return !url!.includes('/images/artist//');
}

async function searchDeezerArtist(
  name: string
): Promise<{ deezerArtistId: number | null; coverUrl: string | null }> {
  try {
    const res = await deezerGet<unknown>('/search/artist', { q: name, limit: 5 }, 3500);
    const list = (res.data as { data?: Array<Record<string, unknown>> })?.data;
    if (!Array.isArray(list) || list.length === 0) {
      return { deezerArtistId: null, coverUrl: null };
    }

    const target = normalizeArtistName(name);
    const exact = list.find(
      (item) => normalizeArtistName(String(item?.name ?? '')) === target
    );
    const chosen = exact ?? list[0];

    const idNum = Number(chosen?.id);
    const deezerArtistId = Number.isInteger(idNum) && idNum > 0 ? idNum : null;

    const picBig = chosen?.picture_big ? String(chosen.picture_big) : null;
    const picMed = chosen?.picture_medium ? String(chosen.picture_medium) : null;
    const coverUrl = isValidDeezerCover(picBig)
      ? picBig
      : isValidDeezerCover(picMed)
        ? picMed
        : null;

    return { deezerArtistId, coverUrl };
  } catch {
    return { deezerArtistId: null, coverUrl: null };
  }
}

/**
 * Resolves Deezer artist IDs and non-silhouette cover images in bounded batches,
 * backed by SQLite `ArtistMediaCache`. Never persists signed preview URLs to disk.
 */
export async function resolveArtistMediaBatch(
  artists: Array<{ foreignArtistId: string; name: string }>
): Promise<Map<string, ArtistMediaInfo>> {
  const result = new Map<string, ArtistMediaInfo>();
  const unique = new Map<string, string>();

  for (const a of artists) {
    const mbid = a.foreignArtistId?.trim().toLowerCase();
    const name = a.name?.trim();
    if (!mbid || !name) continue;
    if (!unique.has(mbid)) unique.set(mbid, name);
  }

  const ids = Array.from(unique.keys());
  if (ids.length === 0) return result;

  const cachedRows = await findArtistMediaCacheBatch(ids).catch(() => []);

  const cachedById = new Map(cachedRows.map((r) => [r.foreignArtistId.toLowerCase(), r]));
  const now = Date.now();
  const misses: Array<{ mbid: string; name: string }> = [];

  for (const [mbid, name] of unique.entries()) {
    const row = cachedById.get(mbid);
    if (row) {
      const ttl = row.deezerArtistId != null ? HIT_TTL_MS : MISS_TTL_MS;
      if (now - row.fetchedAt.getTime() <= ttl) {
        result.set(mbid, {
          deezerArtistId: row.deezerArtistId,
          coverUrl: isValidDeezerCover(row.coverUrl) ? row.coverUrl : null,
        });
        continue;
      }
      result.set(mbid, {
        deezerArtistId: row.deezerArtistId,
        coverUrl: isValidDeezerCover(row.coverUrl) ? row.coverUrl : null,
      });
    }
    misses.push({ mbid, name });
  }

  const toFetch = misses.slice(0, MAX_FETCH_PER_BATCH);
  if (toFetch.length === 0) return result;

  let cursor = 0;
  const worker = async () => {
    while (cursor < toFetch.length) {
      const idx = cursor++;
      const item = toFetch[idx];
      if (!item) break;

      const found = await searchDeezerArtist(item.name);
      result.set(item.mbid, found);

      await upsertArtistMediaCacheRow({
        foreignArtistId: item.mbid,
        artistName: item.name,
        deezerArtistId: found.deezerArtistId,
        coverUrl: found.coverUrl,
        fetchedAt: new Date(),
      }).catch(() => {});
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, toFetch.length) }, () => worker())
  );

  return result;
}

/**
 * Fetches a fresh 30-second MP3 preview track for an artist from Deezer,
 * cached in memory for 5 minutes so signed `exp=` tokens stay valid.
 */
export async function fetchDeezerArtistPreview(opts: {
  artistName: string;
  foreignArtistId?: string | null;
  deezerArtistId?: number | null;
}): Promise<ArtistPreviewTrack | null> {
  const cleanName = opts.artistName.trim();
  if (!cleanName) return null;

  if (!globalForDeezer.deezerPreviewCache) {
    globalForDeezer.deezerPreviewCache = new Map();
  }

  const cacheKey = opts.foreignArtistId?.trim()
    ? `mbid:${opts.foreignArtistId.trim().toLowerCase()}`
    : opts.deezerArtistId && opts.deezerArtistId > 0
      ? `dz:${opts.deezerArtistId}`
      : `name:${normalizeArtistName(cleanName)}`;

  const hit = globalForDeezer.deezerPreviewCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.value;
  }

  let deezerId =
    opts.deezerArtistId && Number.isInteger(opts.deezerArtistId) && opts.deezerArtistId > 0
      ? opts.deezerArtistId
      : null;

  if (!deezerId && opts.foreignArtistId) {
    const row = await findArtistMediaCacheOne(
      opts.foreignArtistId.trim().toLowerCase()
    ).catch(() => null);
    if (row?.deezerArtistId && row.deezerArtistId > 0) {
      deezerId = row.deezerArtistId;
    }
  }

  if (!deezerId) {
    const found = await searchDeezerArtist(cleanName);
    deezerId = found.deezerArtistId;
    if (deezerId && opts.foreignArtistId) {
      const mbid = opts.foreignArtistId.trim().toLowerCase();
      await upsertArtistMediaCacheRow({
        foreignArtistId: mbid,
        artistName: cleanName,
        deezerArtistId: deezerId,
        coverUrl: found.coverUrl,
        fetchedAt: new Date(),
      }).catch(() => {});
    }
  }

  if (!deezerId) return null;

  try {
    const res = await deezerGet<unknown>(`/artist/${deezerId}/top`, { limit: 5 }, 4500);
    const tracks = (res.data as { data?: Array<Record<string, unknown>> })?.data;
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    const match = tracks.find((t) => isValidHttpUrl(t?.preview ? String(t.preview) : null));
    if (!match) return null;

    const preview: ArtistPreviewTrack = {
      trackTitle: String(match.title ?? 'Top Track').trim() || 'Top Track',
      albumTitle:
        match.album && typeof match.album === 'object' && 'title' in match.album
          ? String((match.album as { title?: unknown }).title ?? '').trim() || null
          : null,
      previewUrl: String(match.preview).trim(),
      deezerArtistId: deezerId,
    };

    globalForDeezer.deezerPreviewCache.set(cacheKey, {
      expiresAt: Date.now() + PREVIEW_TTL_MS,
      value: preview,
    });

    return preview;
  } catch {
    return null;
  }
}

/**
 * Queries Deezer's related-artists endpoint for fallback recommendations
 * when an artist has no ListenBrainz co-listening edges yet.
 */
export async function fetchDeezerRelatedArtistNames(
  artistName: string
): Promise<string[]> {
  const cleanName = artistName.trim();
  if (!cleanName) return [];

  try {
    const searchRes = await deezerGet<unknown>(
      '/search/artist',
      { q: cleanName, limit: 3 },
      3500
    );
    const list = (searchRes.data as { data?: Array<Record<string, unknown>> })?.data;
    if (!Array.isArray(list) || list.length === 0) return [];

    const target = normalizeArtistName(cleanName);
    const matched =
      list.find((item) => normalizeArtistName(String(item?.name ?? '')) === target) ??
      list[0];
    const deezerId = Number(matched?.id);
    if (!Number.isInteger(deezerId) || deezerId <= 0) return [];

    const relRes = await deezerGet<unknown>(
      `/artist/${deezerId}/related`,
      { limit: 10 },
      4000
    );
    const related = (relRes.data as { data?: Array<Record<string, unknown>> })?.data;
    if (!Array.isArray(related)) return [];

    const names: string[] = [];
    const seen = new Set<string>([target]);
    for (const item of related) {
      const name = String(item?.name ?? '').trim();
      const norm = normalizeArtistName(name);
      if (!name || seen.has(norm)) continue;
      seen.add(norm);
      names.push(name);
      if (names.length >= 8) break;
    }
    return names;
  } catch {
    return [];
  }
}
