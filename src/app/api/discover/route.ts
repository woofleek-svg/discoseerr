import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { authErrorResponse, requireUser } from '@/lib/auth/session';
import { checkDiscoveryRateLimit } from '@/lib/inbound/rate-limit';
import {
  buildUserDiscovery,
  emptyDiscoveryPayload,
} from '@/lib/discovery/engine';
import { computeArtistAvailability } from '@/lib/lidarr/availability';
import { extractCoverUrl, lidarrClient } from '@/lib/lidarr/client';
import { extractCoverFromImagesJson } from '@/lib/lidarr/cover';
import type { LidarrArtistResource, LidarrQueueRecord } from '@/lib/lidarr/types';
import { formatRequestErrorForRole, noStoreJson, safeErrorMessage } from '@/lib/security';
import { getSettings } from '@/lib/settings';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request?: NextRequest) {
  try {
    const user = await requireUser();
    const rateLimited = checkDiscoveryRateLimit(request, user.id);
    if (rateLimited) return rateLimited;
    const sp = request?.nextUrl.searchParams;
    const forceRefresh = sp?.get('refresh') === '1';
    const shuffle = sp?.get('shuffle') === '1';

    const excludeMbids = new Set<string>();
    const rawExclude = sp?.get('exclude') || '';
    if (rawExclude) {
      for (const part of rawExclude.split(',')) {
        const clean = part.trim().toLowerCase();
        if (UUID_RE.test(clean) && excludeMbids.size < 80) {
          excludeMbids.add(clean);
        }
      }
    }

    const settings = await getSettings();
    const lidarrConfigured = Boolean(settings.lidarrApiKey);

    let libraryArtists: LidarrArtistResource[] = [];
    let queueRecords: LidarrQueueRecord[] = [];

    const [recentRows, lidarrState, discovery] = await Promise.all([
      prisma.request.findMany({
        take: 12,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { id: true, plexUsername: true, avatar: true } },
          artist: true,
          album: true,
        },
      }),
      lidarrConfigured
        ? Promise.all([
            lidarrClient.getLibraryArtists().catch(() => [] as LidarrArtistResource[]),
            lidarrClient.getQueue().catch(() => ({ records: [] as LidarrQueueRecord[] })),
          ])
        : Promise.resolve([[] as LidarrArtistResource[], { records: [] as LidarrQueueRecord[] }] as const),
      lidarrConfigured
        ? buildUserDiscovery(user, {
            forceRefresh: forceRefresh || shuffle,
            shuffle,
            excludeMbids: excludeMbids.size > 0 ? excludeMbids : undefined,
          }).catch(() => emptyDiscoveryPayload())
        : Promise.resolve(emptyDiscoveryPayload()),
    ]);

    libraryArtists = lidarrState[0];
    queueRecords = lidarrState[1].records;

    const libArtistByForeignId = new Map(
      libraryArtists.map((a) => [a.foreignArtistId, a])
    );

    const recentRequests = recentRows.map((r) => {
      const libArtist = libArtistByForeignId.get(r.artist.foreignArtistId);
      const liveArtistCover =
        r.type === 'ARTIST' && libArtist?.images?.length
          ? extractCoverUrl(libArtist.images, ['poster', 'fanart', 'cover'])
          : null;

      const coverUrl =
        liveArtistCover ??
        extractCoverFromImagesJson(r.album?.images, ['cover', 'poster', 'fanart']) ??
        extractCoverFromImagesJson(r.artist.images, ['poster', 'fanart', 'cover']);

      return {
        id: r.id,
        type: r.type,
        status: r.status,
        error: formatRequestErrorForRole(r.error, user.role),
        createdAt: r.createdAt,
        foreignArtistId: r.artist.foreignArtistId,
        foreignAlbumId: r.album?.foreignAlbumId ?? null,
        title: r.type === 'ALBUM' && r.album ? r.album.title : r.artist.title,
        subtitle: r.type === 'ALBUM' ? r.artist.title : 'Full Discography',
        coverUrl,
        requestedBy: r.user.plexUsername ?? 'Plex User',
      };
    });

    const recentlyAdded = lidarrConfigured
      ? libraryArtists
          .filter((a) => (a.statistics?.trackFileCount ?? 0) > 0)
          .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
          .slice(0, 12)
          .map((a) => ({
            foreignArtistId: a.foreignArtistId,
            lidarrArtistId: a.id ?? null,
            title: a.artistName,
            coverUrl: extractCoverUrl(a.images, ['poster', 'fanart', 'cover']),
            genres: a.genres ?? [],
            trackFileCount: a.statistics?.trackFileCount ?? 0,
            trackCount: a.statistics?.trackCount ?? 0,
            availability: computeArtistAvailability(a, queueRecords, null),
          }))
      : [];

    return noStoreJson({
      lidarrConfigured,
      recentRequests,
      recentlyAdded,
      discovery,
    });
  } catch (err) {
    const authRes = authErrorResponse(err);
    if (authRes) return authRes;
    return noStoreJson(
      { error: safeErrorMessage(err, 'Failed to load discover feed') },
      { status: 500 }
    );
  }
}
