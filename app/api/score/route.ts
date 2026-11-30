// Scores a Spotify track against the taste vector.
//
//   GET /api/score?url=https://open.spotify.com/track/3n3Ppam7vgaVa1iaRUc9Lp
//
// Resolution order for each credited artist's tags:
//   1. artist_tags in the database — already canonical, already filtered,
//      and free. Most things worth pasting are by artists already in there.
//   2. Last.fm, live, on a miss.
//
// Never throws. A failure returns a 4xx/5xx with a reason the UI can show,
// because "it broke" is a worse answer than "I don't know this artist".

import { spotifyJson, SpotifyAuthError } from '@/lib/spotify/client';
import { sql } from '@/lib/db';
import { getTasteVector, scoreTags, percentileOf } from '@/lib/stats/taste';
import { getArtistTags, lastfmConfigured } from '@/lib/enrich/lastfm';
import type { RawTrack } from '@/lib/spotify/types';

export const dynamic = 'force-dynamic';

/**
 * Live Last.fm lookups are capped per request. A track credits a handful of
 * artists at most, and this endpoint is public — without a cap, a loop of
 * pasted links becomes an unbounded outbound call rate against a key that is
 * not mine to burn.
 */
const MAX_LIVE_LOOKUPS = 3;

/**
 * Pull a track id out of whatever the user pasted.
 *
 * Accepts the share URL (with or without ?si=), the URI form, and a bare id.
 * Spotify ids are 22 characters of base62.
 */
function parseTrackId(input: string): string | null {
  const s = input.trim();

  if (/^[A-Za-z0-9]{22}$/.test(s)) return s;

  const uri = s.match(/^spotify:track:([A-Za-z0-9]{22})$/);
  if (uri) return uri[1];

  const url = s.match(
    /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?track\/([A-Za-z0-9]{22})/
  );
  if (url) return url[1];

  return null;
}

interface StoredTag {
  tag: string;
  weight: number | null;
}

/** Tags already stored for these artist ids. */
async function storedTags(artistIds: string[]): Promise<Map<string, StoredTag[]>> {
  const out = new Map<string, StoredTag[]>();
  if (!artistIds.length) return out;

  try {
    const rows = await sql<{ artist_id: string; tag: string; weight: number | null }[]>`
      select artist_id, tag, weight
        from artist_tags
       where artist_id in ${sql(artistIds)}
    `;
    for (const r of rows) {
      const list = out.get(r.artist_id) ?? [];
      list.push({ tag: r.tag, weight: r.weight });
      out.set(r.artist_id, list);
    }
  } catch (err) {
    console.warn('[score] stored tag lookup failed:', err);
  }

  return out;
}

export async function GET(req: Request) {
  const input = new URL(req.url).searchParams.get('url') ?? '';

  if (!input) {
    return Response.json(
      { error: 'missing', message: 'Paste a Spotify track link.' },
      { status: 400 }
    );
  }

  const trackId = parseTrackId(input);
  if (!trackId) {
    return Response.json(
      {
        error: 'unparseable',
        message:
          "That doesn't look like a Spotify track link. Copy the share link for a song, not an album or playlist.",
      },
      { status: 400 }
    );
  }

  try {
    const [track, taste] = await Promise.all([
      spotifyJson<RawTrack>(`/tracks/${trackId}`),
      getTasteVector(),
    ]);

    if (!track) {
      return Response.json(
        { error: 'not_found', message: 'Spotify has no track with that id.' },
        { status: 404 }
      );
    }

    if (taste.size === 0) {
      return Response.json(
        {
          error: 'no_taste',
          message: 'Not enough listening history to compare against yet.',
        },
        { status: 503 }
      );
    }

    const artists = (track.artists ?? [])
      .filter((a) => a?.id && a?.name)
      .map((a) => ({ id: a.id, name: a.name }));

    const stored = await storedTags(artists.map((a) => a.id));

    const candidate: { tag: string; weight: number }[] = [];
    const known: string[] = [];
    const looked: string[] = [];
    let liveLookups = 0;

    for (const artist of artists) {
      const have = stored.get(artist.id);

      if (have?.length) {
        known.push(artist.name);
        for (const t of have) {
          candidate.push({ tag: t.tag, weight: t.weight ?? 0 });
        }
        continue;
      }

      if (!lastfmConfigured() || liveLookups >= MAX_LIVE_LOOKUPS) continue;

      liveLookups++;
      // getArtistTags runs its own canonicalization and junk filtering, so
      // these arrive on the same footing as the stored rows.
      const fresh = await getArtistTags(artist.name);
      if (fresh?.length) {
        looked.push(artist.name);
        candidate.push(...fresh);
      }
    }

    const result = scoreTags(candidate, taste);

    return Response.json(
      {
        track: {
          id: track.id,
          name: track.name,
          artists: artists.map((a) => a.name),
          art: track.album?.images?.[0]?.url ?? null,
        },
        score: result.score,
        /**
         * Where this lands against the tracks actually played, 0-1.
         *
         * The number worth showing. A raw cosine of 0.30 sounds poor but can
         * be near the ceiling for a song with few tags, because the taste
         * vector spreads its mass over ~300 dimensions and a candidate can
         * only touch the handful it carries. The percentile answers the
         * question a person is really asking.
         */
        percentile: percentileOf(result.score, taste.libraryScores),
        comparedWith: taste.libraryScores.length,
        drivers: result.drivers,
        detractors: result.detractors,
        // How much of this is grounded in your own listening versus looked up
        // cold. The UI should say so — a score built entirely from a live
        // lookup of an artist you have never played deserves less confidence.
        coverage: {
          matchedTags: result.matched,
          totalTags: result.total,
          knownArtists: known,
          lookedUpArtists: looked,
        },
        vectorSize: taste.size,
      },
      { headers: { 'Cache-Control': 'private, max-age=60' } }
    );
  } catch (err) {
    if (err instanceof SpotifyAuthError) {
      console.error('[score]', err.message);
      return Response.json(
        { error: 'auth', message: 'Spotify authorization needs renewing.' },
        { status: 503 }
      );
    }

    const message = err instanceof Error ? err.message : String(err);
    console.error('[score]', message);
    return Response.json(
      { error: 'failed', message: 'Something went wrong scoring that.' },
      { status: 500 }
    );
  }
}