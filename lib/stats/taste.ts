// The taste vector, and scoring a candidate song against it.
//
// WHAT THIS IS
// ------------
// Content-based similarity, not a trained model. Your listening is turned
// into a weighted bag of tags; a candidate song is turned into the same
// shape; the score is the cosine between them.
//
// Saying that plainly matters, because the obvious reading of the number is
// wrong. There are no negative examples here — you have a log of what you
// played and nothing at all about what you skipped, disliked, or never found.
// So this measures DISTANCE FROM YOUR CENTRE, not probability of liking.
// A song dead in the middle of your profile may be dull precisely because it
// is so predictable, and a great song two steps outside it scores poorly.
// The explanation returned alongside the score is the honest part.
//
// THE THREE WEIGHTINGS
// --------------------
// 1. Recency decay (90-day half-life) on plays, so last spring does not
//    outvote last week.
// 2. ln(1 + x) damping on play counts, so one obsessively repeated song does
//    not become the entire profile.
// 3. IDF on tags, so 'pop' — which sits on 61% of your library — counts for
//    almost nothing while 'touhou' counts for a lot.
//
// The third is the one that makes the ranking usable. Without it the vector
// is dominated by Last.fm's backbone tags, which are on everything and
// therefore distinguish nothing.

import 'server-only';
import { sql } from '@/lib/db';

/** Plays decay to half their weight after this long. */
const HALF_LIFE_DAYS = 90;

/**
 * A tag must sit on at least this many distinct artists to be used.
 *
 * 710 of 1085 tags sit on exactly one artist. Those are not descriptors —
 * they are artist identifiers ('rhombus' on Rebecca Sugar), one-user junk
 * ('text'), or album names. They carry no similarity information, because
 * "shares this tag" means "is this artist", which artist_id already says.
 *
 * And they are actively harmful under IDF, which rewards rarity: a df=1 junk
 * tag gets the LARGEST possible weight. Junk must be removed before IDF, not
 * after.
 *
 * Kept at 2 rather than 3 deliberately. 'touhou' sits on two artists and is a
 * real scene; df is relative to this library, not to the world, so a genuine
 * micro-genre legitimately has few representatives here. A floor of 3 would
 * discard exactly the tags that make the profile distinctive.
 */
const MIN_ARTIST_DF = 2;

/**
 * A tag matching the name of an artist in the library is an identifier —
 * 'glee cast', 'one direction', 'minecraft' — UNLESS it is also widespread,
 * in which case the collision is incidental: 'disney' names an artist row but
 * sits on 43 artists and is a real descriptor.
 */
const IDENTIFIER_DF_CEILING = 5;

/** Cache lifetime for the vector. It only moves as you listen. */
const TTL_MS = 10 * 60 * 1000;

export interface TasteVector {
  /** tag -> affinity x idf, L2-normalized. */
  weights: Map<string, number>;
  /** tag -> idf. Needed to weight a candidate on the same scale. */
  idf: Map<string, number>;
  /** IDF for a tag the library has never seen. */
  unknownIdf: number;
  /** Distinct tags in the vector, for display. */
  size: number;
}

export interface TagContribution {
  tag: string;
  /** Share of the final score this tag accounts for, 0-1. */
  share: number;
}

export interface ScoreResult {
  /** Cosine similarity, 0-1. */
  score: number;
  /** Tags that pushed the score up, strongest first. */
  drivers: TagContribution[];
  /** Candidate tags the library has little or no affinity for. */
  detractors: string[];
  /** How many of the candidate's tags the library recognizes at all. */
  matched: number;
  total: number;
}

export const emptyTaste: TasteVector = {
  weights: new Map(),
  idf: new Map(),
  unknownIdf: 0,
  size: 0,
};

// ---------------------------------------------------------------------------
// Building the vector
// ---------------------------------------------------------------------------

interface Row {
  tag: string;
  affinity: number;
  df: number;
}

let cached: { value: TasteVector; expires: number } | null = null;

/**
 * Build the taste vector.
 *
 * Deliberately a plain in-process memo rather than unstable_cache. The Next
 * data cache has already caused one round of "the change isn't showing up"
 * debugging on this project, and the cost here is one query over ~4,800 rows.
 * Per-instance caching on serverless means a cold instance recomputes, which
 * is fine.
 */
export async function getTasteVector(): Promise<TasteVector> {
  if (cached && cached.expires > Date.now()) return cached.value;

  try {
    // Document frequency is counted over distinct artist NAMES, not
    // artist_ids. Spotify issues several ids for the same artist (Rebecca
    // Sugar has two), which inflates df and lets single-artist tags slip past
    // the floor.
    const rows = await sql<Row[]>`
      with artist_df as (
        select at2.tag, count(distinct ar.artist_name) as df
          from artist_tags at2
          join artists ar on ar.artist_id = at2.artist_id
         group by at2.tag
      ),
      identifiers as (
        select d.tag
          from artist_df d
         where d.df <= ${IDENTIFIER_DF_CEILING}
           and exists (
             select 1 from artists a
              where lower(a.artist_name) = d.tag
           )
      ),
      usable as (
        select d.tag, d.df
          from artist_df d
         where d.df >= ${MIN_ARTIST_DF}
           and d.tag not in (select tag from identifiers)
      ),
      track_decay as (
        select p.track_id,
               sum(power(
                 0.5,
                 extract(epoch from (now() - p.played_at))
                   / (${HALF_LIFE_DAYS} * 86400.0)
               )) as decayed
          from plays p
         group by p.track_id
      ),
      tagged as (
        -- max(weight) dedupes the collaboration case: when a track credits
        -- two artists sharing a tag, count it once at its strongest.
        select td.track_id,
               at2.tag,
               max(coalesce(at2.weight, 0)) as weight,
               td.decayed
          from track_decay td
          join track_artists ta on ta.track_id  = td.track_id
          join artist_tags  at2 on at2.artist_id = ta.artist_id
          join usable         u on u.tag         = at2.tag
         group by td.track_id, at2.tag, td.decayed
      )
      select t.tag,
             sum(ln(1 + t.decayed) * t.weight / 100.0)::float8 as affinity,
             max(u.df)::int as df
        from tagged t
        join usable u on u.tag = t.tag
       group by t.tag
       order by affinity desc
    `;

    const artistCount = await sql<{ n: number }[]>`
      select count(distinct artist_name)::int as n from artists
    `;
    const n = artistCount[0]?.n ?? 0;
    if (!rows.length || n === 0) return emptyTaste;

    const idf = new Map<string, number>();
    const raw = new Map<string, number>();

    for (const r of rows) {
      // df is at least MIN_ARTIST_DF and at most n, so this is finite and
      // non-negative. A tag on every artist scores 0 and drops out entirely,
      // which is the correct treatment of a tag that says nothing.
      const weight = Math.log(n / Math.max(r.df, 1));
      idf.set(r.tag, weight);
      raw.set(r.tag, r.affinity * weight);
    }

    // L2-normalize so the cosine denominator is 1 on this side and the score
    // does not drift as the library grows.
    const norm = Math.sqrt([...raw.values()].reduce((s, v) => s + v * v, 0));
    const weights = new Map<string, number>();
    if (norm > 0) for (const [tag, v] of raw) weights.set(tag, v / norm);

    const value: TasteVector = {
      weights,
      idf,
      // An unseen tag is maximally rare by definition. Giving it the df=1
      // value lets it reduce a candidate's score through the magnitude term
      // rather than being silently ignored.
      unknownIdf: Math.log(n),
      size: weights.size,
    };

    cached = { value, expires: Date.now() + TTL_MS };
    return value;
  } catch (err) {
    console.error('[taste] failed to build vector:', err);
    return emptyTaste;
  }
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * Cosine similarity between a candidate's tags and the taste vector.
 *
 * Tags the library has never seen are INCLUDED in the candidate vector. They
 * contribute nothing to the numerator — the taste side is zero there — but
 * they do enlarge the candidate's magnitude, so a song described entirely in
 * unfamiliar terms scores low rather than being quietly judged on whatever
 * fraction happens to overlap. That is the honest behaviour: unfamiliar
 * really is further away.
 */
export function scoreTags(
  candidate: { tag: string; weight: number }[],
  taste: TasteVector
): ScoreResult {
  if (!candidate.length || taste.weights.size === 0) {
    return { score: 0, drivers: [], detractors: [], matched: 0, total: 0 };
  }

  // Dedupe, strongest weight wins — the same tag can arrive from two credited
  // artists.
  const best = new Map<string, number>();
  for (const c of candidate) {
    const prev = best.get(c.tag);
    if (prev === undefined || c.weight > prev) best.set(c.tag, c.weight);
  }

  const vec = new Map<string, number>();
  for (const [tag, weight] of best) {
    const idf = taste.idf.get(tag) ?? taste.unknownIdf;
    vec.set(tag, (weight / 100) * idf);
  }

  const mag = Math.sqrt([...vec.values()].reduce((s, v) => s + v * v, 0));
  if (mag === 0) {
    return {
      score: 0,
      drivers: [],
      detractors: [],
      matched: 0,
      total: best.size,
    };
  }

  let dot = 0;
  const contributions: TagContribution[] = [];
  const detractors: string[] = [];
  let matched = 0;

  for (const [tag, v] of vec) {
    const t = taste.weights.get(tag);
    if (t === undefined || t === 0) {
      detractors.push(tag);
      continue;
    }
    matched++;
    const product = (v / mag) * t;
    dot += product;
    contributions.push({ tag, share: product });
  }

  // taste.weights is already L2-normalized, so dividing the candidate by its
  // own magnitude above completes the cosine.
  const score = Math.max(0, Math.min(1, dot));

  // Express each driver as its share of the final score, which is what makes
  // the explanation readable: "72% of this came from soundtrack and j-pop".
  const drivers = contributions
    .sort((a, b) => b.share - a.share)
    .slice(0, 5)
    .map((c) => ({ tag: c.tag, share: score > 0 ? c.share / score : 0 }));

  return { score, drivers, detractors: detractors.slice(0, 5), matched, total: best.size };
}