import { NextRequest } from 'next/server';
import { authErrorResponse, requireUser } from '@/lib/auth/session';
import { checkDiscoveryRateLimit } from '@/lib/inbound/rate-limit';
import { fetchDeezerArtistPreview } from '@/lib/discovery/deezer';
import { noStoreJson, safeErrorMessage } from '@/lib/security';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: NextRequest) {
  try {
    const user = await requireUser();
    const rateLimited = checkDiscoveryRateLimit(request, user.id);
    if (rateLimited) return rateLimited;

    const sp = request.nextUrl.searchParams;
    const artist = sp.get('artist')?.trim() ?? '';
    if (!artist || artist.length > 200) {
      return noStoreJson(
        { error: 'artist query parameter is required (max 200 chars)' },
        { status: 400 }
      );
    }

    const rawMbid = sp.get('mbid')?.trim() ?? '';
    const foreignArtistId = rawMbid && UUID_RE.test(rawMbid) ? rawMbid.toLowerCase() : null;

    const rawDeezerId = sp.get('deezerId')?.trim() ?? '';
    const parsedDeezerId = rawDeezerId ? Number(rawDeezerId) : NaN;
    const deezerArtistId =
      Number.isInteger(parsedDeezerId) && parsedDeezerId > 0 ? parsedDeezerId : null;

    const preview = await fetchDeezerArtistPreview({
      artistName: artist,
      foreignArtistId,
      deezerArtistId,
    });

    return noStoreJson({ preview });
  } catch (err) {
    const authRes = authErrorResponse(err);
    if (authRes) return authRes;
    return noStoreJson(
      { error: safeErrorMessage(err, 'Failed to load artist preview') },
      { status: 502 }
    );
  }
}
