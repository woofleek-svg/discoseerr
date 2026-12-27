import axios, { AxiosError, type AxiosRequestConfig } from 'axios';
import { outboundRequest } from '@/lib/outbound/request';
import { getSettings } from '@/lib/settings';
import { redactSecrets } from '@/lib/security';
import {
  extractCoverUrl,
  toLidarrApiMediaCoverPath,
} from '@/lib/lidarr/cover';
import {
  getLibraryArtistSnapshot,
  invalidateLibraryArtistSnapshot,
  refreshLibraryArtistSnapshot,
} from '@/lib/lidarr/library-snapshot';
import {
  parseMbidSearchQuery,
  type ParsedMbidQuery,
} from '@/lib/lidarr/mbid';
import type {
  LidarrAlbumResource,
  LidarrArtistResource,
  LidarrMetadataProfile,
  LidarrQualityProfile,
  LidarrQueueResponse,
  LidarrRootFolder,
  LidarrSystemStatus,
  LidarrTrackResource,
  LidarrUnifiedSearchItem,
} from '@/lib/lidarr/types';

export { extractCoverUrl, toLidarrApiMediaCoverPath };

export interface LidarrOverrideConfig {
  url: string;
  apiKey: string;
}

export interface AddArtistInput {
  artistName: string;
  foreignArtistId: string;
  qualityProfileId: number;
  metadataProfileId: number;
  rootFolderPath: string;
  monitored: boolean;
  monitorMode: 'all' | 'future' | 'missing' | 'existing' | 'first' | 'latest' | 'none';
  albumsToMonitor?: string[];
  searchForMissingAlbums: boolean;
}

export interface AddAlbumInput {
  foreignAlbumId: string;
  title: string;
  artistForeignId: string;
  artistName: string;
  qualityProfileId: number;
  metadataProfileId: number;
  rootFolderPath: string;
  monitored?: boolean;
  searchForNewAlbum?: boolean;
}

export class LidarrNotConfiguredError extends Error {
  constructor(message = 'Lidarr API key is not configured yet.') {
    super(message);
    this.name = 'LidarrNotConfiguredError';
  }
}

export class LidarrApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'LidarrApiError';
    this.status = status;
  }
}

const TTL_1H = 3_600_000;
const TTL_10M = 600_000;
const TTL_15S = 15_000;

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

const globalForLidarr = globalThis as unknown as {
  lidarrCache?: Map<string, CacheEntry>;
  lidarrInflight?: Map<string, Promise<unknown>>;
};

function getCache(): Map<string, CacheEntry> {
  if (!globalForLidarr.lidarrCache) {
    globalForLidarr.lidarrCache = new Map();
  }
  return globalForLidarr.lidarrCache;
}

function getInflight(): Map<string, Promise<unknown>> {
  if (!globalForLidarr.lidarrInflight) {
    globalForLidarr.lidarrInflight = new Map();
  }
  return globalForLidarr.lidarrInflight;
}

export function clearLidarrCache(): void {
  getCache().clear();
  getInflight().clear();
}

export function invalidateLidarrLibraryCache(): void {
  const cache = getCache();
  for (const key of cache.keys()) {
    const idx = key.indexOf('::');
    const subKey = idx === -1 ? key : key.slice(idx + 2);
    if (
      subKey === 'library-artists' ||
      subKey.startsWith('artist-albums:') ||
      subKey.startsWith('album-tracks:') ||
      subKey.startsWith('queue:')
    ) {
      cache.delete(key);
    }
  }
  // Mutations must not be masked by an older library snapshot.
  void invalidateLibraryArtistSnapshot().catch(() => {});
}

function formatAxiosError(
  err: unknown,
  extraSecrets: Array<string | null | undefined> = []
): LidarrApiError {
  if (err instanceof LidarrApiError || err instanceof LidarrNotConfiguredError) {
    throw err;
  }
  if (err instanceof AxiosError) {
    const status = err.response?.status ?? 502;
    const data = err.response?.data as
      | { message?: string; error?: string }
      | Array<{ errorMessage?: string }>
      | string
      | undefined;

    let msg = err.message;
    if (Array.isArray(data) && data[0]?.errorMessage) {
      msg = data.map((d) => d.errorMessage).filter(Boolean).join('; ');
    } else if (data && typeof data === 'object' && !Array.isArray(data)) {
      msg = data.message || data.error || err.message;
    } else if (typeof data === 'string' && data.trim()) {
      msg = data.slice(0, 300);
    }

    const scrubbed = redactSecrets(`Lidarr request failed (${status}): ${msg}`, extraSecrets);
    return new LidarrApiError(status, scrubbed);
  }

  const rawMessage = err instanceof Error ? err.message : 'Unknown Lidarr error';
  return new LidarrApiError(502, redactSecrets(rawMessage, extraSecrets));
}

export class LidarrClient {
  private readonly override?: LidarrOverrideConfig;

  constructor(override?: LidarrOverrideConfig) {
    this.override = override;
  }

  private async resolveConfig(): Promise<{ url: string; apiKey: string }> {
    const settings = await getSettings();
    const url = (this.override?.url ?? settings.lidarrUrl).replace(/\/$/, '');
    const apiKey = (this.override?.apiKey ?? settings.lidarrApiKey).trim();
    if (!url || !apiKey) {
      throw new LidarrNotConfiguredError();
    }
    return { url, apiKey };
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options?: {
      params?: Record<string, string | number | boolean | undefined>;
      data?: unknown;
      responseType?: AxiosRequestConfig['responseType'];
    }
  ): Promise<T> {
    const { url, apiKey } = await this.resolveConfig();
    try {
      const res = await outboundRequest<T>({
        method,
        url: `${url}${path}`,
        params: options?.params,
        data: options?.data,
        headers: {
          'X-Api-Key': apiKey,
          Accept: 'application/json',
        },
        responseType: options?.responseType,
        timeout: 30000,
      });
      return res.data;
    } catch (err) {
      throw formatAxiosError(err, [apiKey]);
    }
  }

  private async cached<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    if (this.override) {
      return loader();
    }
    const { url } = await this.resolveConfig();
    const fullKey = `${url}::${key}`;
    const cache = getCache();
    const hit = cache.get(fullKey);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.value as T;
    }

    const inflight = getInflight();
    const existing = inflight.get(fullKey);
    if (existing) {
      return existing as Promise<T>;
    }

    const promise = loader()
      .then((value) => {
        cache.set(fullKey, {
          expiresAt: Date.now() + ttlMs,
          value,
        });
        return value;
      })
      .finally(() => {
        inflight.delete(fullKey);
      });

    inflight.set(fullKey, promise);
    return promise;
  }

  async getSystemStatus(): Promise<LidarrSystemStatus> {
    return this.request<LidarrSystemStatus>('GET', '/api/v1/system/status');
  }

  async getQualityProfiles(): Promise<LidarrQualityProfile[]> {
    return this.cached('qualityprofile', TTL_1H, () =>
      this.request<LidarrQualityProfile[]>('GET', '/api/v1/qualityprofile')
    );
  }

  async getMetadataProfiles(): Promise<LidarrMetadataProfile[]> {
    return this.cached('metadataprofile', TTL_1H, () =>
      this.request<LidarrMetadataProfile[]>('GET', '/api/v1/metadataprofile')
    );
  }

  async getRootFolders(): Promise<LidarrRootFolder[]> {
    return this.cached('rootfolder', TTL_1H, () =>
      this.request<LidarrRootFolder[]>('GET', '/api/v1/rootfolder')
    );
  }

  async resolveDefaults(): Promise<{
    qualityProfileId: number;
    metadataProfileId: number;
    rootFolderPath: string;
  }> {
    const [settings, qualityProfiles, metadataProfiles, rootFolders] = await Promise.all([
      getSettings(),
      this.getQualityProfiles(),
      this.getMetadataProfiles(),
      this.getRootFolders(),
    ]);

    const qualityProfileId =
      settings.lidarrQualityProfileId &&
      qualityProfiles.some((q) => q.id === settings.lidarrQualityProfileId)
        ? settings.lidarrQualityProfileId
        : qualityProfiles[0]?.id;

    const metadataProfileId =
      settings.lidarrMetadataProfileId &&
      metadataProfiles.some((m) => m.id === settings.lidarrMetadataProfileId)
        ? settings.lidarrMetadataProfileId
        : metadataProfiles[0]?.id;

    const rootFolderPath =
      settings.lidarrRootFolderPath &&
      rootFolders.some((f) => f.path === settings.lidarrRootFolderPath)
        ? settings.lidarrRootFolderPath
        : rootFolders[0]?.path;

    if (!qualityProfileId || !metadataProfileId || !rootFolderPath) {
      throw new LidarrApiError(
        400,
        'Lidarr is missing a quality profile, metadata profile, or root folder.'
      );
    }

    return { qualityProfileId, metadataProfileId, rootFolderPath };
  }

  async getLibraryArtists(): Promise<LidarrArtistResource[]> {
    if (this.override) {
      return this.request<LidarrArtistResource[]>('GET', '/api/v1/artist');
    }
    const { url } = await this.resolveConfig();
    return getLibraryArtistSnapshot({
      source: url,
      loader: () => this.request<LidarrArtistResource[]>('GET', '/api/v1/artist'),
    });
  }

  /** Force a network refetch of the persisted library snapshot. */
  async refreshLibrarySnapshot(): Promise<void> {
    const { url } = await this.resolveConfig();
    await refreshLibraryArtistSnapshot({
      source: url,
      loader: () => this.request<LidarrArtistResource[]>('GET', '/api/v1/artist'),
    });
  }

  async getArtistById(id: number): Promise<LidarrArtistResource> {
    return this.request<LidarrArtistResource>('GET', `/api/v1/artist/${id}`);
  }

  async lookupArtists(term: string): Promise<LidarrArtistResource[]> {
    const clean = term.trim();
    if (!clean) return [];
    return this.request<LidarrArtistResource[]>('GET', '/api/v1/artist/lookup', {
      params: { term: clean },
    });
  }

  async lookupAlbums(term: string): Promise<LidarrAlbumResource[]> {
    const clean = term.trim();
    if (!clean) return [];
    return this.request<LidarrAlbumResource[]>('GET', '/api/v1/album/lookup', {
      params: { term: clean },
    });
  }

  private dedupeArtists(list: LidarrArtistResource[]): LidarrArtistResource[] {
    const seen = new Set<string>();
    const out: LidarrArtistResource[] = [];
    for (const artist of list) {
      const key = artist.foreignArtistId?.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(artist);
    }
    return out;
  }

  private dedupeAlbums(list: LidarrAlbumResource[]): LidarrAlbumResource[] {
    const seen = new Set<string>();
    const out: LidarrAlbumResource[] = [];
    for (const album of list) {
      const key = album.foreignAlbumId?.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(album);
    }
    return out;
  }

  async search(term: string): Promise<{
    artists: LidarrArtistResource[];
    albums: LidarrAlbumResource[];
    mbidQuery?: ParsedMbidQuery | null;
  }> {
    const clean = term.trim();
    if (!clean) return { artists: [], albums: [], mbidQuery: null };

    const parsed = parseMbidSearchQuery(clean);
    if (!parsed) {
      return this.cached(`search:${clean.toLowerCase()}`, TTL_10M, async () => {
        const [artists, albums] = await Promise.all([
          this.lookupArtists(clean),
          this.lookupAlbums(clean),
        ]);
        return { artists, albums, mbidQuery: null };
      });
    }

    const lidarrTerm = `lidarr:${parsed.mbid}`;
    return this.cached(
      `search:mbid:${parsed.entityHint ?? 'any'}:${parsed.mbid}`,
      TTL_10M,
      async () => {
        let artists: LidarrArtistResource[] = [];
        let albums: LidarrAlbumResource[] = [];
        let unifiedSucceeded = false;

        try {
          const unified = await this.request<LidarrUnifiedSearchItem[]>(
            'GET',
            '/api/v1/search',
            { params: { term: lidarrTerm } }
          );
          if (Array.isArray(unified)) {
            unifiedSucceeded = true;
            artists = this.dedupeArtists(
              unified.map((u) => u.artist).filter((a): a is LidarrArtistResource => Boolean(a))
            );
            albums = this.dedupeAlbums(
              unified.map((u) => u.album).filter((a): a is LidarrAlbumResource => Boolean(a))
            );
          }
        } catch {
          unifiedSucceeded = false;
        }

        if (!unifiedSucceeded || (artists.length === 0 && albums.length === 0)) {
          if (parsed.entityHint === 'artist') {
            artists = this.dedupeArtists(
              await this.lookupArtists(lidarrTerm).catch(() => [])
            );
            if (artists.length === 0) {
              albums = this.dedupeAlbums(
                await this.lookupAlbums(lidarrTerm).catch(() => [])
              );
            }
          } else if (parsed.entityHint === 'album') {
            albums = this.dedupeAlbums(
              await this.lookupAlbums(lidarrTerm).catch(() => [])
            );
            if (albums.length === 0) {
              artists = this.dedupeArtists(
                await this.lookupArtists(lidarrTerm).catch(() => [])
              );
            }
          } else {
            const [fallbackArtists, fallbackAlbums] = await Promise.all([
              this.lookupArtists(lidarrTerm).catch(() => []),
              this.lookupAlbums(lidarrTerm).catch(() => []),
            ]);
            artists = this.dedupeArtists(fallbackArtists);
            albums = this.dedupeAlbums(fallbackAlbums);
          }
        }

        if (parsed.entityHint === 'artist' && artists.length > 0) {
          albums = [];
        } else if (parsed.entityHint === 'album' && albums.length > 0) {
          artists = [];
        }

        if (artists.length === 0 && albums.length === 0) {
          const libraryArtists = await this.getLibraryArtists().catch(() => []);
          const libMatch = libraryArtists.find(
            (a) => a.foreignArtistId?.trim().toLowerCase() === parsed.mbid
          );
          if (libMatch) {
            artists = [libMatch];
          }
        }

        return { artists, albums, mbidQuery: parsed };
      }
    );
  }

  async getArtistAlbums(lidarrArtistId: number): Promise<LidarrAlbumResource[]> {
    return this.cached(`artist-albums:${lidarrArtistId}`, TTL_15S, () =>
      this.request<LidarrAlbumResource[]>('GET', '/api/v1/album', {
        params: { artistId: lidarrArtistId },
      })
    );
  }

  async getAlbumTracks(lidarrAlbumId: number): Promise<LidarrTrackResource[]> {
    if (!Number.isInteger(lidarrAlbumId) || lidarrAlbumId <= 0) return [];
    return this.cached(`album-tracks:${lidarrAlbumId}`, TTL_15S, () =>
      this.request<LidarrTrackResource[]>('GET', '/api/v1/track', {
        params: { albumId: lidarrAlbumId },
      })
    );
  }

  async getArtistDetailByMbzId(mbzId: string): Promise<{
    artist: LidarrArtistResource;
    albums: LidarrAlbumResource[];
    inLibrary: boolean;
  } | null> {
    const libraryArtists = await this.getLibraryArtists();
    const existing = libraryArtists.find(
      (a) => a.foreignArtistId === mbzId && typeof a.id === 'number' && a.id > 0
    );

    if (existing && existing.id) {
      const [artist, albums] = await Promise.all([
        this.getArtistById(existing.id),
        this.getArtistAlbums(existing.id),
      ]);
      return {
        artist,
        albums,
        inLibrary: true,
      };
    }

    const lookupResults = await this.lookupArtists(`lidarr:${mbzId}`);
    const matched =
      lookupResults.find((a) => a.foreignArtistId === mbzId) ?? lookupResults[0];
    if (!matched) return null;

    let albums = Array.isArray(matched.albums) ? matched.albums : [];
    if (albums.length === 0 && matched.artistName) {
      const byName = await this.lookupAlbums(matched.artistName).catch(() => []);
      albums = byName.filter((alb) => alb.artist?.foreignArtistId === mbzId);
    }

    return {
      artist: matched,
      albums,
      inLibrary: Boolean(matched.id && matched.id > 0),
    };
  }

  async getAlbumDetailByMbzId(mbzId: string): Promise<{
    album: LidarrAlbumResource;
    artist: LidarrArtistResource | null;
    inLibrary: boolean;
  } | null> {
    const libraryMatches = await this.request<LidarrAlbumResource[]>('GET', '/api/v1/album', {
      params: { foreignAlbumId: mbzId },
    }).catch(() => []);

    const inLibraryAlbum = libraryMatches.find(
      (a) => a.foreignAlbumId === mbzId && typeof a.id === 'number' && a.id > 0
    );

    if (inLibraryAlbum) {
      let artist = inLibraryAlbum.artist ?? null;
      if (!artist && inLibraryAlbum.artistId && inLibraryAlbum.artistId > 0) {
        artist = await this.getArtistById(inLibraryAlbum.artistId).catch(() => null);
      }
      return {
        album: inLibraryAlbum,
        artist,
        inLibrary: true,
      };
    }

    const lookupResults = await this.lookupAlbums(`lidarr:${mbzId}`);
    const matched =
      lookupResults.find((a) => a.foreignAlbumId === mbzId) ?? lookupResults[0];
    if (!matched) return null;

    let artist = matched.artist ?? null;
    if (artist?.foreignArtistId) {
      const libraryArtists = await this.getLibraryArtists().catch(() => []);
      const libArtist = libraryArtists.find(
        (la) => la.foreignArtistId === artist?.foreignArtistId
      );
      if (libArtist) {
        artist = libArtist;
      }
    }

    return {
      album: matched,
      artist,
      inLibrary: Boolean(matched.id && matched.id > 0),
    };
  }

  async addArtist(input: AddArtistInput): Promise<LidarrArtistResource> {
    const payload = {
      artistName: input.artistName,
      foreignArtistId: input.foreignArtistId,
      qualityProfileId: input.qualityProfileId,
      metadataProfileId: input.metadataProfileId,
      rootFolderPath: input.rootFolderPath,
      monitored: input.monitored,
      albumFolder: true,
      addOptions: {
        monitor: input.monitorMode,
        albumsToMonitor: input.albumsToMonitor ?? [],
        searchForMissingAlbums: input.searchForMissingAlbums,
      },
    };

    const created = await this.request<LidarrArtistResource>('POST', '/api/v1/artist', {
      data: payload,
    });
    invalidateLidarrLibraryCache();
    return created;
  }

  /**
   * Add a single album to an artist that is already tracked by Lidarr
   * (or will be, via the nested artist payload). Mirrors Lidarr's own
   * POST /api/v1/album (AddAlbum): Lidarr re-fetches album metadata from
   * its metadata service by foreignAlbumId, so only the MBz release-group
   * id, the title and a minimally valid nested artist resource are needed.
   * The nested artist must carry foreignArtistId, qualityProfileId,
   * metadataProfileId and rootFolderPath (Lidarr's PostValidators enforce
   * all four). addOptions.searchForNewAlbum queues the album search.
   */
  async addAlbum(input: AddAlbumInput): Promise<LidarrAlbumResource> {
    const payload = {
      foreignAlbumId: input.foreignAlbumId,
      title: input.title,
      monitored: input.monitored ?? true,
      artist: {
        foreignArtistId: input.artistForeignId,
        artistName: input.artistName,
        qualityProfileId: input.qualityProfileId,
        metadataProfileId: input.metadataProfileId,
        rootFolderPath: input.rootFolderPath,
        monitored: true,
      },
      addOptions: {
        searchForNewAlbum: input.searchForNewAlbum ?? true,
      },
    };

    const created = await this.request<LidarrAlbumResource>('POST', '/api/v1/album', {
      data: payload,
    });
    invalidateLidarrLibraryCache();
    return created;
  }

  /**
   * PATCH an existing Lidarr artist resource (monitored, quality profile).
   * Reads the live resource first and PUTs the full merged payload — Lidarr
   * has no partial artist update. Invalidates the library snapshot cache.
   */
  async updateArtist(
    lidarrArtistId: number,
    patch: { monitored?: boolean; qualityProfileId?: number }
  ): Promise<LidarrArtistResource> {
    const existing = await this.getArtistById(lidarrArtistId);
    const updated = await this.request<LidarrArtistResource>(
      'PUT',
      `/api/v1/artist/${lidarrArtistId}`,
      {
        data: {
          ...existing,
          ...patch,
        },
      }
    );
    invalidateLidarrLibraryCache();
    return updated;
  }

  async updateArtistMonitored(
    lidarrArtistId: number,
    monitored: boolean
  ): Promise<LidarrArtistResource> {
    return this.updateArtist(lidarrArtistId, { monitored });
  }

  async setAlbumsMonitored(albumIds: number[], monitored: boolean): Promise<void> {
    if (albumIds.length === 0) return;
    await this.request('PUT', '/api/v1/album/monitor', {
      data: { albumIds, monitored },
    });
    invalidateLidarrLibraryCache();
  }

  async triggerAlbumsSearch(albumIds: number[]): Promise<unknown> {
    if (albumIds.length === 0) return null;
    return this.request('POST', '/api/v1/command', {
      data: {
        // Lidarr's command is AlbumSearchCommand => name 'AlbumSearch' with
        // albumIds[]. 'AlbumsSearch' (plural) is NOT a Lidarr command — the
        // POST 500s with "Sequence contains no matching element" from
        // CommandController.StartCommand's type lookup.
        name: 'AlbumSearch',
        albumIds,
      },
    });
  }

  async triggerArtistSearch(artistId: number): Promise<unknown> {
    return this.request('POST', '/api/v1/command', {
      data: {
        name: 'ArtistSearch',
        artistId,
      },
    });
  }

  async triggerRefreshArtist(artistId: number): Promise<unknown> {
    const command = this.request('POST', '/api/v1/command', {
      data: {
        name: 'RefreshArtist',
        artistId,
      },
    });
    // Refresh mutates the artist's album list in Lidarr; drop the cached
    // list so the next getArtistAlbums() is a real network read instead of
    // serving the pre-refresh response for another 15s.
    invalidateLidarrLibraryCache();
    return command;
  }

  async getQueue(page = 1, pageSize = 100): Promise<LidarrQueueResponse> {
    return this.cached(`queue:${page}:${pageSize}`, TTL_15S, () =>
      this.request<LidarrQueueResponse>('GET', '/api/v1/queue', {
        params: {
          page,
          pageSize,
          includeAlbum: true,
          includeArtist: true,
        },
      })
    );
  }

  async fetchBinaryMedia(mediaPath: string): Promise<{
    data: ArrayBuffer;
    contentType: string;
  }> {
    const apiPath = toLidarrApiMediaCoverPath(mediaPath);
    if (!apiPath) {
      throw new LidarrApiError(400, 'Invalid media cover path');
    }
    const { url, apiKey } = await this.resolveConfig();
    const targetUrl = new URL(`${url}${apiPath}`);

    try {
      const res = await axios.get<ArrayBuffer>(targetUrl.toString(), {
        headers: { 'X-Api-Key': apiKey },
        responseType: 'arraybuffer',
        timeout: 15000,
      });
      const contentType = String(res.headers['content-type'] || 'application/octet-stream');
      if (!contentType.toLowerCase().startsWith('image/')) {
        throw new LidarrApiError(404, 'Media cover not available as image');
      }
      return {
        data: res.data,
        contentType,
      };
    } catch (err) {
      throw formatAxiosError(err, [apiKey]);
    }
  }
}

export const lidarrClient = new LidarrClient();
