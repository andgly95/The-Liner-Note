// Which record on the shelf is playing, from what the music-recognition
// service heard: a song (artist, title) and the album it knows it from
// (often a deluxe edition, a single or a compilation — never trusted alone).
//
// A record counts only with evidence beyond the artist: its title is one of
// the heard album names, or the heard song is on its tracklist. Owning one
// Beatles LP must not make every Beatles song on the radio "spinning".
// Pure: no database, so it can be checked on its own.

export interface HeardSong {
  artist: string;
  title: string;
  /** Every album name the service gave (its own, Apple Music's, Spotify's). */
  albums: string[];
}

export interface MatchRecord { id: number; artist: string; title: string }
export interface MatchTrack { position: string; title: string }

export interface ShelfMatch {
  id: number;
  /** The heard song's place on the record ("B2"), when its tracklist has it. */
  position: string | null;
}

/** Lowercase, no accents, no "(Remastered 2009)", "[Mono]", " - Live",
 *  "= local title", Discogs "(2)"/"*", "the", punctuation. */
export function norm(s: string): string {
  return s
    .normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/\s=\s.*$/, "")                 // "A Hard Day's Night = Вечер Трудного Дня"
    .replace(/\s\(\d+\)/g, "").replace(/\*/g, "")
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")   // (Super Deluxe Version), [Mono]
    .replace(/\s[-–—]\s.*\b(remaster(ed)?|mono|stereo|version|mix|edit|live|demo|take|single)\b.*$/, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/^the\s+/, "")
    .trim();
}

/** The people in an artist credit: "Bach, Glenn Gould", "Eric B. & Rakim",
 *  "Paul McCartney And Wings" → each name, normalised. */
function people(credit: string): string[] {
  const whole = norm(credit);
  const parts = credit
    .replace(/\s=\s.*$/, "")
    .split(/\s*(?:,|&|\/|\s-\s|\band\b|\bfeat\.?|\bfeaturing\b|\bwith\b|\bvs\.?)\s*/i)
    .map(norm)
    .filter((p) => p.length >= 3);
  return Array.from(new Set([whole, ...parts].filter(Boolean)));
}

export function sameArtist(a: string, b: string): boolean {
  const pa = people(a);
  const pb = people(b);
  return pa.some((x) => pb.includes(x));
}

/** "Abbey Road" vs "Abbey Road (Super Deluxe Edition)": equal once normalised;
 *  else one inside the other, if the shorter is a real title (not "Live"). */
export function closeTitle(a: string, b: string): 0 | 1 | 2 {
  let best: 0 | 1 | 2 = 0;
  for (const x of alternatives(a)) {
    for (const y of alternatives(b)) {
      if (x === y) return 2;
      const [short, long] = x.length < y.length ? [x, y] : [y, x];
      if (short.length >= 6 && ` ${long} `.includes(` ${short} `)) best = 1;
    }
  }
  return best;
}

/** Discogs gives local pressings both names, either way round:
 *  "Вечер Трудного Дня = A Hard Day's Night". Each one, normalised. */
const alternatives = (s: string) => s.split(/\s=\s/).map(norm).filter(Boolean);

const VARIOUS = /^various( artists)?$/i;

export function matchHeard(
  heard: HeardSong,
  records: MatchRecord[],
  tracksOf: (id: number) => MatchTrack[] | null
): ShelfMatch | null {
  let best: { m: ShelfMatch; score: number } | null = null;
  for (const r of records) {
    const various = VARIOUS.test(r.artist.trim());
    const artist = !various && sameArtist(r.artist, heard.artist);
    if (!artist && !various) continue;

    const album = Math.max(0, ...heard.albums.map((a) => closeTitle(r.title, a)));
    let position: string | null = null;
    let track = 0;
    for (const t of tracksOf(r.id) ?? []) {
      const c = closeTitle(t.title, heard.title);
      if (c > track) { track = c; position = t.position; }
      if (c === 2) break;
    }
    // A compilation needs both its title and the song; anything else needs
    // its artist and one of the two.
    if (various ? !(album && track) : !(album || track)) continue;
    const score = album * 2 + track * 2 + (artist ? 1 : 0);
    if (!best || score > best.score) best = { m: { id: r.id, position }, score };
  }
  return best?.m ?? null;
}
