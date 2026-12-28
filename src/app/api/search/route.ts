import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { authErrorResponse, requireUser } from '@/lib/auth/session';
import { checkDiscoveryRateLimit } from '@/lib/inbound/rate-limit';
import {
  computeAlbumAvailability,
  computeArtistAvailability,
  pickLatestRequest,
} from '@/lib/lidarr/availability';
import {
  extractCoverUrl,
  LidarrApiError,
  LidarrNotConfiguredError,
  lidarrClient,
} from '@/lib/lidarr/client';
import { formatRequestErrorForRole, noStoreJson, safeErrorMessage } from '@/lib/security';

export async function GET(request: NextRequest) {
  const term = (
    request.nextUrl.searchParams.get('term') ??
    request.nextUrl.searchParams.get('q') ??
    ''
  ).trim();

  try {
    const user = await requireUser();
    const rateLimited = checkDiscoveryRateLimit(request, user.id);
    if (rateLimited) return rateLimited;

    if (!term) {
      return noStoreJson({
        term: '',
        mbidQuery: null,
        artists: [],
        albums: [],
        lidarrConfigured: true,
      });
    }

    const [{ artists, albums, mbidQuery }, libraryArtists, queue] = await Promise.all([
      lidarrClient.search(term),
      lidarrClient.getLibraryArtists().catch(() => []),
      lidarrClient.getQueue().catch(() => ({ records: [] })),
    ]);

    const libArtistMap = new Map(
      libraryArtists
        .filter((a) => Boolean(a.foreignArtistId))
        .map((a) => [a.foreignArtistId.toLowerCase(), a])
    );

    const artistIds = artists.map((a) => a.foreignArtistId).filter(Boolean);
    const albumIds = albums.map((a) => a.foreignAlbumId).filter(Boolean);

    const [artistRequests, albumRequests, dbAlbums] = await Promise.all([
      artistIds.length > 0
        ? prisma.request.findMany({
            where: {
              type: 'ARTIST',
              artist: { foreignArtistId: { in: artistIds } },
            },
            include: { artist: { select: { foreignArtistId: true } } },
            orderBy: { createdAt: 'desc' },
          })
        : [],
      albumIds.length > 0
        ? prisma.request.findMany({
            where: {
              type: 'ALBUM',
              album: { foreignAlbumId: { in: albumIds } },
            },
            include: { album: { select: { foreignAlbumId: true } } },
            orderBy: { createdAt: 'desc' },
          })
        : [],
      albumIds.length > 0
        ? prisma.album.findMany({
            where: { foreignAlbumId: { in: albumIds } },
          })
        : [],
    ]);

    const dbAlbumMap = new Map(
      dbAlbums.map((a) => [a.foreignAlbumId.toLowerCase(), a])
    );

    const enrichedArtists = artists.map((artist) => {
      const key = artist.foreignArtistId.toLowerCase();
      const merged = libArtistMap.get(key) ?? artist;
      const matchingReqs = artistRequests.filter(
        (r) => r.artist.foreignArtistId.toLowerCase() === key
      );
      const latestReq = pickLatestRequest(matchingReqs);
      const availability = computeArtistAvailability(merged, queue.records, latestReq);

      return {
        foreignArtistId: artist.foreignArtistId,
        lidarrArtistId: merged.id ?? null,
        title: artist.artistName,
        disambiguation: artist.disambiguation ?? null,
        overview: artist.overview ?? null,
        genres: artist.genres ?? [],
        coverUrl: extractCoverUrl(merged.images ?? artist.images, [
          'poster',
          'fanart',
          'cover',
        ]),
        monitored: Boolean(merged.monitored),
        statistics: merged.statistics ?? null,
        availability,
        request: latestReq
          ? {
              id: latestReq.id,
              status: latestReq.status,
              error: formatRequestErrorForRole(latestReq.error, user.role),
            }
          : null,
      };
    });

    const enrichedAlbums = albums.map((album) => {
      const key = album.foreignAlbumId.toLowerCase();
      const dbAlb = dbAlbumMap.get(key);
      const effectiveAlbum = {
        id: album.id ?? dbAlb?.lidarrAlbumId ?? undefined,
        monitored: album.monitored || Boolean(dbAlb?.monitored),
        statistics: album.statistics ?? (dbAlb && dbAlb.trackCount
          ? {
              trackCount: dbAlb.trackCount,
              trackFileCount: dbAlb.trackFileCount ?? 0,
            }
          : undefined),
      };
      const matchingReqs = albumRequests.filter(
        (r) => r.album?.foreignAlbumId.toLowerCase() === key
      );
      const latestReq = pickLatestRequest(matchingReqs);
      const availability = computeAlbumAvailability(
        effectiveAlbum,
        queue.records,
        latestReq
      );

      return {
        foreignAlbumId: album.foreignAlbumId,
        lidarrAlbumId: effectiveAlbum.id ?? null,
        title: album.title,
        artistName: album.artist?.artistName ?? 'Unknown Artist',
        foreignArtistId: album.artist?.foreignArtistId ?? null,
        releaseDate: album.releaseDate ?? null,
        albumType: album.albumType ?? 'Album',
        coverUrl: extractCoverUrl(album.images, ['cover', 'poster']),
        monitored: effectiveAlbum.monitored,
        statistics: effectiveAlbum.statistics ?? null,
        availability,
        request: latestReq
          ? {
              id: latestReq.id,
              status: latestReq.status,
              error: formatRequestErrorForRole(latestReq.error, user.role),
            }
          : null,
      };
    });

    return noStoreJson({
      term,
      mbidQuery: mbidQuery ?? null,
      artists: enrichedArtists,
      albums: enrichedAlbums,
      lidarrConfigured: true,
    });
  } catch (err) {
    const authRes = authErrorResponse(err);
    if (authRes) return authRes;
    if (err instanceof LidarrNotConfiguredError) {
      return noStoreJson(
        {
          term,
          mbidQuery: null,
          artists: [],
          albums: [],
          lidarrConfigured: false,
          error: err.message,
        },
        { status: 503 }
      );
    }
    if (err instanceof LidarrApiError) {
      return noStoreJson(
        { error: safeErrorMessage(err, 'Search failed') },
        { status: err.status }
      );
    }
    return noStoreJson(
      { error: safeErrorMessage(err, 'Search failed') },
      { status: 502 }
    );
  }
}
