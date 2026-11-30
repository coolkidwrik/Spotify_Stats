// lib/enrich/tags.ts
//
// Tag canonicalization.
//
// Last.fm tags are free text, so the same concept arrives under several
// spellings: j-pop and jpop, hip hop and hip-hop, r&b and rnb and rhythm and
// blues. Stored as-is they fragment the vocabulary, and that hurts a
// similarity score twice over:
//
//   1. Two artists who are both J-pop but tagged 'j-pop' and 'jpop'
//      respectively share ZERO dimensions on that concept. Cosine similarity
//      sees no overlap where there should be strong overlap.
//
//   2. Each variant has artificially low document frequency, so IDF inflates
//      BOTH of them. A concept on ~80 artists gets weighted as though it were
//      on 57 and 34 separately — rarer, and therefore more significant, than
//      it actually is.
//
// The second effect is the nastier one, because it is invisible. The ranking
// just quietly over-weights whatever happens to be spelled inconsistently.
//
// SAFE BY CONSTRUCTION: a tag is only rewritten if its squashed form appears
// in CANONICAL below. Everything else keeps its cleaned original text, so no
// unlisted pair can be merged by accident, and nothing becomes unreadable in
// the UI. Unknown variants stay split — add them here when they show up.

import 'server-only';

/**
 * Matching key: lowercase, then drop everything that is not a letter or
 * digit. 'hip hop', 'Hip-Hop' and 'hiphop' all collapse to 'hiphop'.
 *
 * This is ONLY a lookup key. It is never stored — the stored value is the
 * display label on the right-hand side of CANONICAL.
 */
const squash = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * squashed key -> stored label.
 *
 * Every variant of a concept must be listed, INCLUDING the one that is
 * already correct, so that all of them resolve to the same label.
 *
 * Where a concept had an obvious majority spelling in the data, that is the
 * label chosen; the count in each comment is distinct artists carrying that
 * variant at the time this was written.
 */
const CANONICAL: Record<string, string> = {
  // --- punctuation and spacing variants -----------------------------------
  hiphop: 'hip-hop', //  hip-hop 44 + hip hop 31
  jpop: 'j-pop', //       j-pop 57 + jpop 34
  jrock: 'j-rock', //     j-rock 44 + jrock 13
  kpop: 'k-pop', //       k-pop 8 + kpop 5
  cpop: 'c-pop',
  poprock: 'pop rock', // pop rock 74 + pop-rock 5
  singersongwriter: 'singer-songwriter', // 80 + 4
  synthpop: 'synthpop', //  synthpop 20 + synth pop 3
  triphop: 'trip-hop', //   trip-hop 3 + trip hop 2
  powerpop: 'power pop', // power pop 5 + powerpop 3
  alternativehiphop: 'alternative hip-hop',
  lofi: 'lo-fi',
  nowave: 'no wave',

  // --- plural and inflection variants --------------------------------------
  showtunes: 'showtunes', // showtunes 6 + show tunes 6
  showtune: 'showtunes',
  soundtrack: 'soundtrack', // soundtrack 109 + soundtracks 2 + ost 18
  soundtracks: 'soundtrack',
  ost: 'soundtrack',
  girlgroup: 'girl groups',
  girlgroups: 'girl groups',
  boyband: 'boybands',
  boybands: 'boybands',
  composer: 'composers',
  composers: 'composers',
  children: 'children',
  childrens: 'children',
  cover: 'covers',
  covers: 'covers',
  filmscore: 'score',
  score: 'score',

  // --- synonyms -------------------------------------------------------------
  rnb: 'rnb', //            rnb 56 + r&b 19 + rhythm and blues 3
  rb: 'rnb',
  rhythmandblues: 'rnb',
  musical: 'musical', //    musical 59 + musicals 11 + musical theatre 14 + theater 5
  musicals: 'musical',
  musicaltheatre: 'musical',
  musicaltheater: 'musical',
  femalevocalists: 'female vocalists', // 177 + 25 + 3
  femalevocalist: 'female vocalists',
  femalevocals: 'female vocalists',
  malevocalists: 'male vocalists', // 77 + 5
  malevocalist: 'male vocalists',
  videogamemusic: 'video game music', // 16 + vgm 2 + video game soundtrack 2
  vgm: 'video game music',
  videogamesoundtrack: 'video game music',

  // --- country / region ----------------------------------------------------
  // Merged rather than removed. These are weak signals, but they are not
  // WRONG, and after the nationality-tag-as-language incident the instinct to
  // hand-prune on judgment is one to resist. IDF demotes them on its own —
  // once they stop being fragmented across four spellings.
  japanese: 'japanese', //  japanese 90 + japan 30 + japanese music 3
  japan: 'japanese',
  japanesemusic: 'japanese',
  american: 'american', //  american 195 + usa 85 + united states 21 + us 2
  usa: 'american',
  unitedstates: 'american',
  us: 'american',
  british: 'british', //    british 52 + uk 6 + united kingdom 4 + england 3
  uk: 'british',
  unitedkingdom: 'british',
  england: 'british',
  canadian: 'canadian',
  canada: 'canadian',
  australian: 'australian',
  australia: 'australian',
  french: 'french',
  france: 'french',
  german: 'german',
  germany: 'german',
  norwegian: 'norwegian',
  norway: 'norwegian',
  belgian: 'belgian',
  belgium: 'belgian',
  danish: 'danish',
  denmark: 'danish',
  swedish: 'swedish',
  sweden: 'swedish',
  pakistani: 'pakistani',
  pakistan: 'pakistani',
  indian: 'indian',
  india: 'indian',
  filipino: 'filipino',
  philippines: 'filipino',
  asian: 'asian',
  asianmusic: 'asian',

  // --- decades --------------------------------------------------------------
  '00s': '00s',
  '2000s': '00s',
  '10s': '10s',
  '2010s': '10s',
};

/**
 * Normalize a raw Last.fm tag for storage.
 *
 * Returns the canonical label when the tag is a known variant, otherwise the
 * cleaned original (lowercased, trimmed, internal whitespace collapsed) —
 * which is what clean() in lastfm.ts already produced, so this is a no-op for
 * every tag not listed above.
 */
export function canonicalTag(raw: string): string {
  const cleaned = raw.toLowerCase().trim().replace(/\s+/g, ' ');
  return CANONICAL[squash(cleaned)] ?? cleaned;
}

/**
 * The set of labels this map can produce. Useful as a sanity check that a
 * label is not itself an unlisted variant of another label — every value on
 * the right-hand side above should also appear as a key.
 */
export const canonicalLabels = (): string[] => [
  ...new Set(Object.values(CANONICAL)),
];