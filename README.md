# Spotify Stats

A personal listening-analytics site that collects my Spotify play history on a
schedule, enriches it from third-party music databases, and scores new songs
against a profile built from what I actually listen to.

![Next.js](https://img.shields.io/badge/Next.js_16-000000?logo=nextdotjs&logoColor=white)
![React](https://img.shields.io/badge/React_19-20232A?logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_v4-06B6D4?logo=tailwindcss&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-3FCF8E?logo=supabase&logoColor=white)
![Vercel](https://img.shields.io/badge/Deployed_on_Vercel-000000?logo=vercel&logoColor=white)

![Spotify Web API](https://img.shields.io/badge/Spotify_Web_API-1DB954?logo=spotify&logoColor=white)
![Last.fm](https://img.shields.io/badge/Last.fm-D51007?logo=lastdotfm&logoColor=white)
![MusicBrainz](https://img.shields.io/badge/MusicBrainz-BA478F?logo=musicbrainz&logoColor=white)

[![CI](https://github.com/coolkidwrik/Spotify_Stats/actions/workflows/ci.yml/badge.svg)](https://github.com/coolkidwrik/Spotify_Stats/actions/workflows/ci.yml)

**Live:** [ckwrik-spotify-stats.vercel.app](https://ckwrik-spotify-stats.vercel.app)

---

## What it does

- **Live playback** — what's playing now, with a client-side progress bar, and
  what was played last.
- **Daily and weekly reports** — plays, unique tracks, artists and listening
  time, each compared against *the same elapsed point* in the previous period
  rather than the whole of it.
- **Top tracks and artists** across three time ranges, straight from Spotify.
- **Listening clock** — distribution of plays across the hours of the day.
- **Where it comes from** — playlist vs album vs artist page vs search.
- **Musical age** — a histogram of release years for what I play.
- **Cover mosaic** whose dominant colour drives the site's accent colour.
- **"Would I like it?"** — paste a Spotify link and get a similarity score
  against a tag profile derived from my listening, with the reasoning shown.

Every statistic has an expandable "how this is calculated" panel stating its
method and its limitations. Those panels are deliberate: a number without its
caveats is a worse answer than no number.

---

## Architecture

```mermaid
flowchart LR
    CRON["cron-job.org<br/>(hourly)"] -->|Bearer token| API["/api/ingest<br/>Vercel function"]
    API -->|recently-played| SPOT["Spotify Web API"]
    API -->|upsert in one txn| DB[("Supabase<br/>PostgreSQL")]
    API -.->|waitUntil, background| ENR["Enrichment resolver"]
    ENR -->|tags| LFM["Last.fm API"]
    ENR -->|language via ISRC| MB["MusicBrainz"]
    ENR --> DB
    PAGE["Next.js RSC page"] --> DB
    PAGE --> SPOT
    USER["Visitor"] --> PAGE
    USER -->|paste a song| SCORE["/api/score"]
    SCORE --> DB
    SCORE --> SPOT
```

### Collection

Spotify's `recently-played` endpoint is a **50-item rolling buffer**, roughly
2.5 hours of listening, with no backfill and no webhook. Missing a window
means losing those plays permanently, so collection is a scheduled pull rather
than anything event-driven.

An external scheduler hits an authenticated route hourly. The route reads a
stored cursor, fetches everything newer, writes it, and advances the cursor.
Each run is recorded in an audit table — if the scheduler dies, the token
expires, or the database pauses, plays simply stop accumulating with no error
anywhere, so the absence of a recent success row is itself the alarm.

**Idempotency comes from the schema, not the code.** `plays` is keyed on
`(played_at, track_id)`, so a retry, a double-fire, or a lost cursor are all
no-ops. The whole 50-item window could be re-fetched every run and the table
would stay clean. The cursor is a bandwidth optimisation, not a correctness
mechanism.

### Enrichment

Tags and language come from Last.fm and MusicBrainz, resolved in the
background. Because MusicBrainz rate-limits to **one request per second**, the
resolver is budgeted rather than exhaustive: it drains a queue over many runs,
returns partial progress, and never blocks ingestion. A failing enrichment
pass cannot cost a play.

The scheduler caps requests at 30 seconds, so enrichment runs via
`waitUntil()` — the response returns immediately once plays are committed,
while the function stays alive to finish the slow work.

### Rendering

Page sections are React Server Components reading Postgres directly. Spotify
and database reads run concurrently under `Promise.allSettled`, so a database
problem degrades one section instead of failing the page — with rejections
logged, because a section silently falling back to its empty state looks
identical to "you listened to nothing", which is how a dead connection once
went unnoticed for hours.

---

## Database design

![Entity-relationship diagram](docs/spotify_stats_ER_diagram.png)

The schema started denormalized: one wide `plays` row per play, carrying the
track name, album name, release date, a `text[]` of artist IDs, and the
context type alongside the URI. It was migrated to **BCNF** against live data,
with zero loss.

**What was wrong with it**

| Violation | Example | Consequence |
|---|---|---|
| 1NF | `all_artist_ids text[]` | A repeating group in one cell. Unjoinable, and the IDs carried no names. |
| 2NF | Track metadata on every play row | A track played 200 times stored its title and album 200 times. |
| 3NF | `context_type` beside `context_uri` | Type is a function of the URI, so the two could disagree. |

**The resulting design**

- **Reference tables** — `albums`, `artists`, `tracks`, `track_artists`,
  `contexts`. One row per real-world thing.
- **The log** — `plays` holds three columns: `played_at`, `track_id`,
  `context_uri`. Only what varies per play.
- **Enrichment** — `track_enrichment` (1:1 with tracks), plus `track_tags` and
  `artist_tags` as `(owner, tag) → weight` relations. Deliberately *not* a
  `text[]` column; that would repeat the 1NF mistake the migration existed to
  fix.
- **Operational** — `ingest_state`, `ingest_runs`, `player_samples`. These
  describe the collection process rather than the music, and are separated for
  that reason.

Artist credits are a table, not a string. `position = 0` is the primary
credit, and the display form ("A, B feat. C") is derived by ordering rather
than stored — the old schema stored the joined credit next to only the primary
artist's ID, so grouping by artist could render "A, B" for a solo act.

The migration used **expand → migrate → contract**: new tables created and
backfilled while the old columns kept serving reads, the application cut over,
and only then were the old columns dropped. The site stayed up throughout.

---

## Engineering challenges

This section is the honest part. Most of the work was not building features.

### The platform moved under the project

Spotify deprecated the endpoints this kind of project is usually built on:
audio features, recommendations, related artists, and batch lookups were
removed, and `artist.genres` was progressively emptied until it returned `[]`
for everything. A genre breakdown was built, then deleted, because the
underlying field stopped carrying data.

Rather than abandon the idea, descriptive data was re-sourced from **Last.fm**
(community tags) and **MusicBrainz** (lyrics language via ISRC). Community
tags turned out to be *richer* than what was lost — they capture scene, era
and mood, not just genre — at the cost of being far messier.

### A connection pooler that silently stalled

Page loads began hanging for minutes. Query plans looked fine and the queries
were fast in isolation. `pg_stat_activity` showed the answer: the backend's
`wait_event` was `ClientRead` with a 2-minute duration — **Postgres had
finished and was waiting for the driver to read the result.**

The cause was Supabase's pooler in *transaction* mode, which is incompatible
with the prepared statements the driver issues by default. Switching to
session mode fixed it.

Two follow-on lessons came from fixing it wrong first:

- The direct connection also resolved the stall, but it is **IPv6-only**, so
  on Vercel every query failed to connect. Each query caught its own error and
  returned empty, so the site showed "Nothing played yet today" against a full
  database. *A fallback that hides a failure is worse than a crash.*
- Session mode allows 15 connections total. A pool of 5 across several Vercel
  instances exhausted it (`EMAXCONNSESSION`). Serverless concurrency has to be
  reasoned about per-instance, not per-application.

### Clustering colour in the wrong space

The accent colour is extracted from the cover mosaic. K-means over RGB
returned the same muddy brown regardless of input: four of six clusters landed
on the greyscale axis, because album art is mostly dark backgrounds and white
text, and averaging distinct hues in RGB converges on brown.

Rewritten as a **hue histogram** — 36 bins, low-saturation pixels discarded,
covers rank-weighted so the current favourite counts for several times the
twenty-fifth, and the winning hue forced into a lightness range that stays
readable on black.

### One playlist, three rows

A playlist's play counts were split 556 / 20 / 2. Spotify intermittently
appends session parameters to the context URI
(`spotify:playlist:ABC?sessionId=…`), and since the session ID changes per
listening session, each one created a new row. Fixed by truncating at `?` on
write, plus a migration to merge the existing rows.

---

## Data quality: making tags usable

Enrichment produced **97.5% coverage** — almost every track reaches a tag
through a credited artist. But crowd-sourced tags are not clean, and nearly
every assumption made about them turned out to be wrong in a way only the data
revealed.

### Nationality is not language

A Last.fm tag map inferred lyrics language from tags, with entries like
`swedish → swe` and `german → deu`. In production this labelled ABBA's
*Dancing Queen* as Swedish, and C418's instrumental Minecraft tracks too —
overriding a correct "no linguistic content" classification from MusicBrainz.

`swedish` describes where an **artist** is from. `j-pop` describes what the
**music** is. Only the second implies a language. Every bare nationality tag
was removed, leaving scene tags only. The errors vanished.

The bug was amplified by a change made for a different reason: reading
*artist* tags to resolve language, which is precisely where nationality tags
live. A track is rarely tagged `swedish`; a Swedish band always is.

### Han characters are shared

Script detection mapped the Han Unicode range to Mandarin. But kanji, hanzi
and hanja occupy the same range, so a Japanese title written entirely in kanji
— 千本桜, 恋愛裁判 — fell past the Japanese check and came back Chinese.

Han was removed from the decisive set entirely. Those titles now defer to
MusicBrainz, which can tell the difference. **Every error should be an
omission, never a false positive**: a missing label is visibly missing, a
wrong one is not.

### A fragmented vocabulary distorts weighting

`j-pop` sat on 57 artists and `jpop` on 34. `rnb`, `r&b` and `rhythm and
blues` were three separate tags. This hurt twice over: two artists who are
both J-pop shared *zero* dimensions if tagged differently, and — less
obviously — each fragment received a **higher IDF weight than the unified
concept deserved**, so the model silently over-weighted whatever happened to
be spelled inconsistently.

Canonicalization collapses variants onto one label at write time, with a
migration merging existing rows (taking the strongest weight on collision).
Safe by construction: only listed variants are rewritten, so no unlisted pair
can merge by accident.

### Rare tags are mostly junk, and IDF rewards rarity

**710 of 1085 tags sat on exactly one artist.** Those aren't descriptors —
they're artist identifiers (`rhombus` on Rebecca Sugar), one-user junk
(`text`), or album names. "Shares the tag `text`" means "is Steven Universe",
which `artist_id` already says.

They are also *actively dangerous*, because IDF rewards rarity: a tag on one
artist receives the largest possible weight. **Junk has to be removed before
IDF, not after.**

Two filters, both structural rather than hand-curated blocklists:

- **Document frequency ≥ 2**, counted over distinct artist *names* — not IDs,
  because Spotify issues multiple IDs for the same artist, which inflates `df`
  and lets single-artist tags through.
- **A tag matching a library artist's name** at low `df` is an identifier.
  This catches `glee cast` and `minecraft` while keeping `disney`, which
  collides with an artist row but sits on 43 artists and is a real descriptor.

The floor is 2 rather than 3 deliberately. `touhou` sits on two artists and is
a genuine scene — document frequency is relative to *this* library, not to the
world, so real micro-genres legitimately have few representatives, and a
stricter floor discards exactly the tags that make a profile distinctive.

---

## The similarity score

Listening is converted into an IDF-weighted tag vector; a candidate song gets
the same treatment; the score is the cosine between them.

Three weightings, each solving a specific failure:

1. **Recency decay** (90-day half-life) so last spring doesn't outvote last
   week.
2. **`ln(1 + plays)` damping** so one obsessively repeated song doesn't become
   the entire profile.
3. **IDF** so `pop` — on 61% of the library — counts for almost nothing while
   `touhou` counts for a great deal. Without this the vector is dominated by
   tags that are on everything and therefore distinguish nothing.

### Scoring a song against the library

Both vectors live in the same ~300-dimensional space. A song is not a shorter
list — it is the same list with zeros in the ~290 tags it does not carry. Only
shared tags contribute to the numerator; each vector's full length goes in the
denominator.

**That caps the score far below 1.** A cosine reaches 1 only when two vectors
are parallel — identical proportions in every dimension — and a song is zero
wherever the profile has mass it does not share. For a song carrying tag set
`T`, the real ceiling is the length of the profile restricted to `T`:

```
ceiling = √( Σ taste[t]²  for t in T )
```

A song can only ever express the part of a profile living inside its own tags.
In practice a 9-tag song tops out near 0.4–0.5. In testing, a candidate scored
**0.655 against a ceiling of 0.658** — 99.5% of everything physically available
to it — and a raw percentage would have displayed that as "66%".

**Dividing by that ceiling is the obvious fix, and it is wrong.** A song tagged
only `pop` has a ceiling of 0.021, because `pop` is precisely where the profile
has no mass, and it trivially reaches it — ratio 1.000. The most generic song
imaginable would read as a perfect match. Ceiling-normalising answers "did this
song use its tags well?" rather than "is this my kind of music?"

**So the reference population is the library itself.** Every track ever played
is scored by the identical function, the results are sorted, and a candidate is
located in that distribution by binary search. The number displayed is the
fraction of played tracks scoring at or below it.

Sparsity is then cancelled rather than corrected for: every track in the
comparison set faces exactly the same geometry as the candidate.

| displayed | meaning |
|---|---|
| 0% | Scores below every track in the library — usually no tag overlap at all. |
| 100% | Matches or beats the single highest-scoring track ever played. A real, moving bar rather than a theoretical 1.0. |
| 90–100% | Compressed. Library scores cluster at the top, so 96% and 100% are nearly the same song. The lower range discriminates far better. |

The distribution is built once per cache period alongside the vector: one query
for all track/tag pairs, then the same `scoreTags()` the API uses, so a live
score and the distribution can never diverge. Measured at this library's scale
it is ~230 ms for ~1,000 tracks, and it runs concurrently with the Spotify
fetch, so it hides behind a call that takes longer anyway. Placing a candidate
in the sorted array afterwards costs about 2 microseconds.

One deliberate property: this is **not a holdout set**. Those tracks fed the
taste vector, so they score higher than unfamiliar music would. That is the
point — the question being asked is "how does this compare with what I
actually play", and the honest comparison set for that question is what I
actually play.

### Two bugs worth recording

**Filtered ≠ unseen.** The scorer treated any tag missing from the taste
vector as never-before-seen and assigned it the maximum IDF. But excluded junk
tags were still stored on artists, so they were pulled into every candidate
and handed the largest possible weight — four of them contributed ~170 to a
candidate's magnitude where eight real tags contributed ~12. Every score
collapsed by 3–4×. A tag the library *filtered out* carries no information and
must be dropped; only a genuinely *unseen* tag should count against a song.

**A cosine is not a percentage.** The first version displayed the raw cosine,
which made a genuinely strong match read as "30%" for the geometric reasons
above. The second attempt divided by a hand-picked constant — a guess that
would have gone stale as the library grew. Only the third, the percentile
against the library's own distribution, is self-calibrating.

### What it does not do

There are **no negative examples** anywhere in this. The data is a log of what
was played and contains nothing about what was skipped, disliked, or never
encountered — a positive-unlabeled problem. So the score measures *distance
from the centre of existing taste*, not probability of enjoyment. A song dead
in the middle may be predictable rather than good.

The per-tag contributions shown alongside the score are the trustworthy part:
"this is J-pop-adjacent with a soundtrack feel" is a verifiable claim about a
song, where "73%" is a summary statistic with assumptions behind it.

---

## Running locally

```bash
npm install
cp .env.example .env     # fill in the values below
node --env-file=.env scripts/authorize.mjs   # one-time, prints a refresh token
npm run dev
```

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Supabase **session-mode** pooler URI (port 5432) |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | Spotify app credentials |
| `SPOTIFY_REFRESH_TOKEN` | From the authorize script |
| `CRON_SECRET` | Bearer token the scheduler presents |
| `LASTFM_API_KEY` | Enrichment (optional — degrades, doesn't break) |
| `MUSICBRAINZ_CONTACT` | Contact string for the required User-Agent |
| `STATS_TIMEZONE` | Defaults to `America/Vancouver` |

Apply `supabase/schema.sql` to a fresh database. Spotify refresh tokens expire
**180 days** after authorization; the ingest response reports days remaining
and warns from day 165.

---

## Project structure

```
app/
  page.tsx              Server component; composes every section
  api/ingest/           Scheduled collection + background enrichment
  api/score/            Similarity scoring for a pasted track
  api/now-playing/      Short-lived cached playback poll
lib/
  db.ts                 Pooled connection, tuned for session mode
  spotify/              API client, token refresh, context resolution
  plays/                Ingestion and period queries
  enrich/               Last.fm, MusicBrainz, language, tag canonicalization
  stats/                Taste vector, scoring, palette, mosaic
components/             Presentation, including methodology panels
supabase/schema.sql     Complete current schema
```

---

## Design notes

**Timezone handling.** `played_at` is stored in UTC while period boundaries
are computed in the display zone and converted back, so the index on
`played_at` still applies. Writing `where played_at at time zone TZ >= …` puts
a function on the indexed column and forces a sequential scan with a per-row
conversion; converting the *boundary* instead keeps it a constant comparison.

**Estimated listening time is an upper bound.** Spotify reports which tracks
played, not how much of each was heard, so a song skipped at 40 seconds counts
as its full length. Play counts are exact; hours are not. The site says so.

**Period comparisons are clipped to the same elapsed time.** At 9am,
"yesterday" means yesterday up to 9am. Otherwise every morning shows an
80–90% drop that means nothing.