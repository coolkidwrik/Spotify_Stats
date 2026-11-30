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
  /**
   * EVERY tag present in artist_tags, including the ones the filters above
   * threw out.
   *
   * This exists to separate two cases that look identical from the outside
   * and must not be treated the same:
   *
   *   - a tag the library FILTERED OUT ('rhombus', 'my top songs', 'glee
   *     cast'). It carries no information by construction, so it must be
   *     dropped from a candidate entirely.
   *   - a tag the library has NEVER ENCOUNTERED ('brutal death metal'). That
   *     is real evidence of distance and should count against the score.
   *
   * Conflating them is a serious scoring bug, not a rounding error. An
   * excluded tag given the unknown IDF gets the LARGEST possible weight —
   * ln(650) is about 6.5, against roughly 2.5 for an ordinary tag — so four
   * of them contribute ~170 to a candidate's magnitude where eight real tags
   * contribute ~12. The denominator becomes almost entirely junk and every
   * score collapses by 3-4x.
   */
  libraryTags: Set<string>;
  /** IDF for a tag the library has genuinely never seen. */
  unknownIdf: number;
  /** Distinct tags in the vector, for display. */
  size: number;
  /**
   * Every track in the library, scored against this vector, sorted ascending.
   *
   * The reference population. A raw cosine is close to meaningless on its own
   * here: the vector is normalized across ~300 tags, so its mass is spread
   * thin, and a song carrying 9 tags can only ever touch 9 of those
   * dimensions. The ceiling for a 9-tag candidate is therefore around 0.4-0.5,
   * not 1.0 — which makes a genuinely strong match read as "0.3" and look
   * like a failure.
   *
   * Rather than pick a constant to divide by (a guess, and one that goes
   * stale as the library grows), compare a new song against the distribution
   * of songs actually played. "Higher than 84% of what I listen to" is a
   * statement that means something and that recalibrates itself.
   *
   * These tracks fed the taste vector, so they score higher than a true
   * holdout would. That is not a flaw here: the question being asked is
   * precisely "how does this compare with what I actually play".
   */
  libraryScores: number[];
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
  libraryTags: new Set(),
  unknownIdf: 0,
  size: 0,
  libraryScores: [],
};

/**
 * Where a score falls in the library distribution, 0-1.
 *
 * Binary search over the sorted scores; returns the fraction of played tracks
 * scoring at or below this one.
 */
export function percentileOf(score: number, sorted: number[]): number {
  if (!sorted.length) return 0;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= score) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
}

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

    const [artistCount, allTags] = await Promise.all([
      sql<{ n: number }[]>`
        select count(distinct artist_name)::int as n from artists
      `,
      // Cheap, and needed to tell a filtered-out tag from an unseen one.
      sql<{ tag: string }[]>`select distinct tag from artist_tags`,
    ]);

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
      libraryTags: new Set(allTags.map((t) => t.tag)),
      // A genuinely unseen tag is maximally rare by definition. Giving it the
      // df=1 value lets it reduce a candidate's score through the magnitude
      // term rather than being silently ignored. This applies ONLY to tags
      // absent from libraryTags — see the note on that field.
      unknownIdf: Math.log(n),
      size: weights.size,
      libraryScores: [],
    };

    value.libraryScores = await scoreLibrary(value);

    cached = { value, expires: Date.now() + TTL_MS };
    return value;
  } catch (err) {
    console.error('[taste] failed to build vector:', err);
    return emptyTaste;
  }
}

/**
 * Score every track in the library against the vector, sorted ascending.
 *
 * One query for all track/tag pairs — roughly 8,000 rows — then the same
 * scoreTags() the API uses, so the distribution and a live score are produced
 * by identical arithmetic. Runs once per cache period alongside the vector.
 */
async function scoreLibrary(taste: TasteVector): Promise<number[]> {
  try {
    const rows = await sql<{ track_id: string; tag: string; weight: number }[]>`
      select ta.track_id,
             at2.tag,
             max(coalesce(at2.weight, 0))::int as weight
        from track_artists ta
        join artist_tags at2 on at2.artist_id = ta.artist_id
       group by ta.track_id, at2.tag
    `;

    const byTrack = new Map<string, { tag: string; weight: number }[]>();
    for (const r of rows) {
      const list = byTrack.get(r.track_id);
      if (list) list.push({ tag: r.tag, weight: r.weight });
      else byTrack.set(r.track_id, [{ tag: r.tag, weight: r.weight }]);
    }

    const scores: number[] = [];
    for (const tags of byTrack.values()) {
      const { score } = scoreTags(tags, taste);
      if (score > 0) scores.push(score);
    }

    return scores.sort((a, b) => a - b);
  } catch (err) {
    console.warn('[taste] could not score library:', err);
    return [];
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
    const idf = taste.idf.get(tag);

    if (idf === undefined) {
      // Present in the library but outside the feature space — below the df
      // floor, or an artist identifier. It was excluded precisely because it
      // carries no similarity information, so it must not inflate the
      // candidate's magnitude either. Drop it.
      if (taste.libraryTags.has(tag)) continue;
      // Genuinely novel. This one does count against the score.
      vec.set(tag, (weight / 100) * taste.unknownIdf);
      continue;
    }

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

  return {
    score,
    drivers,
    detractors: detractors.slice(0, 5),
    matched,
    // Tags actually scored: excludes the ones dropped as uninformative, so
    // matched/total reads as real coverage rather than being dragged down by
    // junk the scorer deliberately ignored.
    total: vec.size,
  };
}