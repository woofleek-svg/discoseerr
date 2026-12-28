import { NextRequest } from 'next/server';
import { authErrorResponse, requireUser } from '@/lib/auth/session';
import { checkDiscoveryRateLimit } from '@/lib/inbound/rate-limit';
import { getSimilarArtistsForMbz } from '@/lib/discovery/similar';
import { noStoreJson, safeErrorMessage } from '@/lib/security';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  request: NextRequest,
  context: RouteContext<'/api/artist/[mbzId]/similar'>
) {
  try {
    const user = await requireUser();
    const rateLimited = checkDiscoveryRateLimit(request, user.id);
    if (rateLimited) return rateLimited;
    const { mbzId } = await context.params;
    const cleanMbid = mbzId?.trim().toLowerCase() ?? '';
    if (!UUID_RE.test(cleanMbid)) {
      return noStoreJson({ error: 'Valid Artist MBID is required' }, { status: 400 });
    }

    const sp = request.nextUrl.searchParams;
    const artistName = sp.get('name')?.trim() || null;
    const shuffle = sp.get('shuffle') === '1';

    const excludeMbids = new Set<string>();
    const rawExclude = sp.get('exclude') || '';
    if (rawExclude) {
      for (const part of rawExclude.split(',')) {
        const clean = part.trim().toLowerCase();
        if (UUID_RE.test(clean) && excludeMbids.size < 60) {
          excludeMbids.add(clean);
        }
      }
    }

    const payload = await getSimilarArtistsForMbz({
      foreignArtistId: cleanMbid,
      artistName,
      userId: user.id,
      shuffle,
      excludeMbids: excludeMbids.size > 0 ? excludeMbids : undefined,
    });

    return noStoreJson(payload);
  } catch (err) {
    const authRes = authErrorResponse(err);
    if (authRes) return authRes;
    return noStoreJson(
      { error: safeErrorMessage(err, 'Failed to load similar artists') },
      { status: 502 }
    );
  }
}
