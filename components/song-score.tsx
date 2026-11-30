'use client';

// components/song-score.tsx
//
// Paste a Spotify track link, get a similarity score against the taste
// vector, with the tags that produced it.
//
// The explanation is not decoration. The number alone invites a reading the
// data cannot support — there are no negative examples behind it, so it
// measures proximity to the centre of what you already play, not whether you
// would enjoy something. Showing which tags drove it lets you judge the
// score instead of trusting it.

import Image from 'next/image';
import { useState } from 'react';

interface Driver {
  tag: string;
  share: number;
}

interface ScoreResponse {
  track: { id: string; name: string; artists: string[]; art: string | null };
  score: number;
  percentile: number;
  comparedWith: number;
  drivers: Driver[];
  detractors: string[];
  coverage: {
    matchedTags: number;
    totalTags: number;
    knownArtists: string[];
    lookedUpArtists: string[];
  };
  vectorSize: number;
}

/**
 * The displayed number is a PERCENTILE against tracks actually played, not
 * the raw cosine.
 *
 * The cosine alone is unreadable. The taste vector is normalized across ~300
 * tags, so a song carrying 9 of them can only touch 9 dimensions, and the
 * ceiling for such a candidate sits near 0.4-0.5 rather than 1.0. A genuine
 * favourite scores about 0.30 — which, shown as a percentage, reads as a
 * failing grade.
 *
 * Dividing by a hand-picked constant was the first attempt and it was just a
 * guess that would go stale as the library grew. Comparing against the actual
 * distribution is self-calibrating and says something true: this song sits
 * above N% of what I listen to.
 */
function verdict(percentile: number): string {
  if (percentile >= 0.9) return 'Right in the middle of your taste';
  if (percentile >= 0.7) return 'Very much your kind of thing';
  if (percentile >= 0.45) return 'Fits comfortably';
  if (percentile >= 0.2) return 'Some overlap';
  return 'Unlike most of what you play';
}

export function SongScore() {
  const [input, setInput] = useState('');
  const [result, setResult] = useState<ScoreResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!input.trim() || loading) return;

    setLoading(true);
    setError(null);
    setResult(null);

    try {
      const res = await fetch(`/api/score?url=${encodeURIComponent(input)}`);
      const data = await res.json();
      if (!res.ok) setError(data.message ?? 'Something went wrong.');
      else setResult(data as ScoreResponse);
    } catch {
      setError('Could not reach the scorer.');
    } finally {
      setLoading(false);
    }
  }

  const pct = result ? Math.round(result.percentile * 100) : 0;
  const label = result ? verdict(result.percentile) : null;

  return (
    <div className="mx-auto w-full max-w-2xl">
      <form onSubmit={submit} className="flex flex-col gap-3 sm:flex-row">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Paste a Spotify song link"
          aria-label="Spotify track link"
          className="min-w-0 flex-1 rounded-full border border-white/15 bg-white/5 px-5 py-3 text-base text-white placeholder:text-white/35 focus:border-white/35 focus:outline-none"
        />
        <button
          type="submit"
          disabled={loading || !input.trim()}
          className="rounded-full px-6 py-3 text-base font-semibold text-black transition disabled:opacity-40"
          style={{ background: 'var(--accent)' }}
        >
          {loading ? 'Scoring…' : 'Score it'}
        </button>
      </form>

      {error && <p className="mt-6 text-base text-white/50">{error}</p>}

      {result && label && (
        <div className="mt-10">
          <div className="flex items-center gap-5">
            {result.track.art && (
              <Image
                src={result.track.art}
                alt=""
                width={88}
                height={88}
                className="rounded-lg"
                unoptimized
              />
            )}
            <div className="min-w-0">
              <p className="truncate text-xl font-semibold">
                {result.track.name}
              </p>
              <p className="truncate text-base text-white/50">
                {result.track.artists.join(', ')}
              </p>
            </div>
          </div>

          <div className="mt-8">
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-2xl font-bold tracking-tight">{label}</span>
              <span className="shrink-0 text-base text-white/40">{pct}%</span>
            </div>
            <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full transition-[width] duration-700"
                style={{ width: `${pct}%`, background: 'var(--accent)' }}
              />
            </div>
            <p className="mt-3 text-sm text-white/35">
              Sits above {pct}% of the {result.comparedWith.toLocaleString()}{' '}
              tracks I&rsquo;ve actually played.
            </p>
          </div>

          {result.drivers.length > 0 && (
            <div className="mt-8">
              <p className="text-base text-white/45">Because you listen to</p>
              <ul className="mt-3 flex flex-wrap gap-2">
                {result.drivers.map((d) => (
                  <li
                    key={d.tag}
                    className="rounded-full border border-white/15 px-4 py-1.5 text-base"
                  >
                    {d.tag}
                    <span className="ml-2 text-white/40">
                      {Math.round(d.share * 100)}%
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result.detractors.length > 0 && (
            <div className="mt-6">
              <p className="text-base text-white/45">
                Unfamiliar here: {result.detractors.join(', ')}
              </p>
            </div>
          )}

          {result.coverage.lookedUpArtists.length > 0 && (
            <p className="mt-6 text-sm text-white/35">
              {result.coverage.lookedUpArtists.join(', ')} isn&apos;t in my
              listening history — those tags were looked up live, so take this
              one with more salt.
            </p>
          )}
        </div>
      )}
    </div>
  );
}