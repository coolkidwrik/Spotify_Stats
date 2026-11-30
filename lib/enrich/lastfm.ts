// lib/enrich/lastfm.ts
//
// Last.fm tags — the primary feature source.
//
// Spotify emptied artist.genres through 2025, so community tags are the
// practical replacement, and they're richer: mood, era, scene and
// instrumentation, not just genre.
//
// Free API key from https://www.last.fm/api/account/create — set LASTFM_API_KEY.
// Without it every call returns null and the resolver records a partial
// result, so the pipeline degrades rather than breaking.
//
// Last.fm asks for roughly 5 requests/second per key. The resolver runs 20
// tracks per cron run, so that ceiling is never close.

import 'server-only';
import { canonicalTag } from './tags';

const BASE = 'https://ws.audioscrobbler.com/2.0/';
const TIMEOUT_MS = 4000;

/**
 * Floor for a tag to be worth storing. Last.fm weights are 0-100 relative to
 * the most-applied tag on that item.
 *
 * Effectively off, and deliberately so. This went 15 -> 5 -> 1 against real
 * data: at 15 it stored 3.7 tags per artist, at 5 it stored 5.3 with a hard
 * ceiling of 7 and nothing anywhere near the MAX_TAGS cap of 12.
 *
 * That ceiling is a property of Last.fm, not of the library. getTopTags
 * normalizes counts so the top tag is 100, and the dropoff is steep —
 * roughly 100, 87, 45, 30, 18, 12, 8, then a tail at 4, 3, 2, 1. Any floor
 * in the single digits lands on that elbow and truncates every artist to
 * about the same count.
 *
 * So the floor does nothing useful and MAX_TAGS does the real work: the API
 * returns tags sorted by count descending, so the slice below takes the top
 * N by weight and is self-limiting. 1 only excludes degenerate zero-count
 * entries.
 *
 * The weight is stored per row, so a weak tag can be down-weighted or
 * ignored by the SCORER — a tunable, reversible in one line. Dropping it
 * here is neither: recovery means re-walking every artist through Last.fm.
 * Filter late, not early.
 *
 * Genuine noise is handled by JUNK_TAGS and the length checks below, which
 * target it far more precisely than a weight cutoff does.
 */
const MIN_WEIGHT = 1;

/** The real filter: the API sorts by count desc, so this is the top N. */
const MAX_TAGS = 12;

export interface Tag {
  tag: string;
  weight: number;
}

/**
 * Tags that describe the listener rather than the music. Last.fm is full of
 * these and they'd pollute a similarity score badly — "favorites" says
 * nothing about what a track sounds like.
 */
const JUNK_TAGS = new Set([
  'favorites',
  'favourites',
  'favorite songs',
  'seen live',
  'albums i own',
  'my music',
  'spotify',
  'under 2000 listeners',
  'check out',
  'best',
  'awesome',
  'love',
  'love it',
  'good',
  'great',
  'amazing',
  'beautiful',
  'music',
  'song',
  'songs',
  'all',
  // Found in production: 'text' sat on exactly one artist at weight 100,
  // because that artist had so few taggers one nonsense entry topped the
  // scale. A df floor would catch it, but there is no reason to keep storing
  // it. 'my top songs' describes a playlist, not music.
  'text',
  'my top songs',
]);

function clean(raw: { name: string; count: string | number }[]): Tag[] {
  const kept = raw
    .map((t) => ({
      // Canonicalized before filtering, so JUNK_TAGS is matched against the
      // stored label rather than whichever spelling arrived.
      tag: canonicalTag(String(t.name)),
      weight: Number(t.count) || 0,
    }))
    .filter(
      (t) =>
        t.tag.length > 1 &&
        t.tag.length <= 60 &&
        t.weight >= MIN_WEIGHT &&
        !JUNK_TAGS.has(t.tag) &&
        // Tags that are just a year ("2019") add nothing — release_date
        // already covers that, more reliably.
        !/^\d{4}$/.test(t.tag)
    );

  // Canonicalization can map two variants onto one label, so a single
  // response may now contain the same tag twice — an artist tagged both
  // 'j-pop' and 'jpop' yields 'j-pop' twice.
  //
  // This MUST be deduped before it reaches the database: the writes use
  // `insert ... on conflict do update`, and Postgres raises "ON CONFLICT DO
  // UPDATE command cannot affect row a second time" when one statement
  // carries duplicate keys. Same failure mode the ingest hit with uniqueBy.
  const best = new Map<string, number>();
  for (const t of kept) {
    const prev = best.get(t.tag);
    if (prev === undefined || t.weight > prev) best.set(t.tag, t.weight);
  }

  // Sort explicitly rather than trusting the API's order to survive the
  // merge — taking the top N by weight is the point of MAX_TAGS.
  return [...best]
    .map(([tag, weight]) => ({ tag, weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_TAGS);
}

async function call(params: Record<string, string>): Promise<unknown | null> {
  const key = process.env.LASTFM_API_KEY;
  if (!key) return null;

  const qs = new URLSearchParams({
    ...params,
    api_key: key,
    format: 'json',
    autocorrect: '1', // maps misspelled names onto the canonical entry
  });

  try {
    const res = await fetch(`${BASE}?${qs}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': 'ckwrik-spotify-stats/1.0' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Track-level tags. Coverage is patchy for anything obscure — Last.fm only
 * has tags where users applied them — so the caller should fall back to the
 * artist's tags when this comes back thin.
 */
export async function getTrackTags(
  artist: string,
  track: string
): Promise<Tag[] | null> {
  const data = (await call({
    method: 'track.gettoptags',
    artist,
    track,
  })) as { toptags?: { tag?: unknown } } | null;

  if (!data?.toptags) return null;

  // Last.fm returns an object rather than an array when there's exactly one
  // tag, and an empty string when there are none.
  const raw = data.toptags.tag;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];

  return clean(list as { name: string; count: string | number }[]);
}

/**
 * Artist-level tags. Substantially better coverage than track-level, which is
 * why these carry most of the signal.
 */
export async function getArtistTags(artist: string): Promise<Tag[] | null> {
  const data = (await call({
    method: 'artist.gettoptags',
    artist,
  })) as { toptags?: { tag?: unknown } } | null;

  if (!data?.toptags) return null;

  const raw = data.toptags.tag;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];

  return clean(list as { name: string; count: string | number }[]);
}

export const lastfmConfigured = () => Boolean(process.env.LASTFM_API_KEY);