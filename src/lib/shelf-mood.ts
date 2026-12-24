// Mood on the shelf tablet: whoever is standing there says how they feel (or
// taps one of the quick moods) and Claude picks six records from THIS shelf,
// each with a line on why. The same idea as the dashboard's Mood tool, but
// fed from the shelf's snapshot, so it needs no sign-in on the tablet.
//
// The tablet has no account, so it can't go through aiUser(): it is the
// tablet's code (never the friends' link) plus a cap per shelf, in memory.
// A quick mood asked twice on the same snapshot is answered from memory.
import { generateObject } from "ai";
import { z } from "zod";
import { anthropic } from "@/lib/anthropic-client";
import { now } from "@/lib/db";
import { cleanTitle } from "@/lib/optimize-collection";
import { itemsForClient, snapshotItems, type ShelfItem, type ShelfRow } from "@/lib/shelf";
import { closeTitle, norm, sameArtist } from "@/lib/shelf-match";

const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
export const MOOD_PICKS = 6;

/* ── limits: every uncached ask is a Claude call on the Pi's key ────────── */

const PER_HOUR = 12;
const PER_DAY = Number(process.env.SHELF_MOODS_PER_DAY) || 40;
const asked = new Map<number, number[]>();

/** Takes one of the shelf's asks, or says it's used them all. */
export function takeMood(userId: number): boolean {
  const t = now();
  const times = (asked.get(userId) ?? []).filter((x) => t - x < 24 * 3600_000);
  if (times.length >= PER_DAY || times.filter((x) => t - x < 3600_000).length >= PER_HOUR) {
    asked.set(userId, times);
    return false;
  }
  times.push(t);
  asked.set(userId, times);
  return true;
}

/* ── the answer ─────────────────────────────────────────────────────────── */

export interface MoodPick { id: number; reason: string }

const KEEP_MS = 6 * 3600_000;
const kept = new Map<string, { picks: MoodPick[]; at: number }>();
const keyOf = (shelf: ShelfRow, mood: string) => `${shelf.user_id}:${shelf.snapshot_at ?? 0}:${norm(mood)}`;

/** The same mood on the same shelf in the last few hours, if any. */
export function keptPicks(shelf: ShelfRow, mood: string): MoodPick[] | null {
  const k = kept.get(keyOf(shelf, mood));
  return k && now() - k.at < KEEP_MS ? k.picks : null;
}

const SYSTEM = `You are a music expert standing at someone's record shelf, helping whoever is there — the owner or a guest — choose what to put on the turntable right now.

You get the records on this shelf, numbered, then a mood, setting or moment. Pick records from the shelf that fit it.

Rules:
- Only records on this list. Never suggest anything that isn't on it.
- For each pick, give its number exactly as listed, with its artist and album.
- Match through what the music actually does: tempo, instrumentation, era, dynamics, lyrics, feel.
- Vary the picks: different artists, and a spread of eras and styles, unless the mood asks for one lane.
- Lead with the best fit.
- Each reason is one or two short sentences, specific to that record and that mood: something to read on a tablet before pulling the record off the shelf. Name a track when one makes the case. Plain text, no markdown.
- Read the mood generously. If it's a joke, a person's name, or not about music at all, still pick records and have a little fun with it.

Good reason: "Slow, close-miked quartet ballads with nothing in a hurry. 'Say It (Over and Over Again)' is the one for a grey window."
Bad reason: "A great jazz album, perfect for relaxing."`;

const schema = z.object({
  picks: z
    .array(
      z.object({
        n: z.number().int().describe("The record's number in the shelf list"),
        artist: z.string(),
        album: z.string(),
        reason: z.string().describe("One or two short sentences, plain text"),
      })
    )
    .min(1)
    .max(MOOD_PICKS + 2),
});

interface Line { n: number; item: ShelfItem; text: string }

/** The shelf as numbered lines, one per album (a second copy listed once):
 *  "12. Miles Davis - Kind Of Blue (1959) [Jazz; Modal, Cool Jazz]". */
export function shelfLines(items: ShelfItem[]): Line[] {
  const seen = new Set<string>();
  const out: Line[] = [];
  for (const item of items) {
    const artist = item.artist.replace(/\s\(\d+\)/g, "").replace(/\*/g, "").trim();
    const title = cleanTitle(item.title);
    const key = `${norm(artist)}|${norm(title)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const n = out.length + 1;
    const year = item.original ?? item.year;
    const kinds = [item.genres.slice(0, 2).join("/"), item.styles.slice(0, 3).join(", ")].filter(Boolean).join("; ");
    out.push({ n, item, text: `${n}. ${artist} - ${title}${year ? ` (${year})` : ""}${kinds ? ` [${kinds}]` : ""}` });
  }
  return out;
}

/** The record a pick means: its number, if the name agrees; else by name. */
export function resolvePick(p: { n: number; artist: string; album: string }, lines: Line[]): ShelfItem | null {
  const fits = (l: Line) => closeTitle(l.item.title, p.album) > 0 && (sameArtist(l.item.artist, p.artist) || /^various/i.test(l.item.artist));
  const byNumber = lines[p.n - 1];
  if (byNumber && fits(byNumber)) return byNumber.item;
  return lines.find((l) => closeTitle(l.item.title, p.album) === 2 && fits(l))?.item ?? lines.find(fits)?.item ?? null;
}

/** Six records from this shelf for the mood, each with why. `skip`: records
 *  already shown for it ("Six more"). Throws when Claude doesn't answer. */
export async function pickForMood(shelf: ShelfRow, mood: string, skip: number[], signal?: AbortSignal): Promise<MoodPick[]> {
  const lines = shelfLines(itemsForClient(snapshotItems(shelf), shelf.token));
  if (!lines.length) return [];
  const skipped = lines.filter((l) => skip.includes(l.item.id)).map((l) => l.n);
  const want = Math.min(MOOD_PICKS, lines.length - skipped.length);
  if (want <= 0) return [];

  const ask = [
    `Mood / setting: ${mood}`,
    skipped.length ? `Already suggested for this, so pick others: ${skipped.join(", ")}.` : "",
    `Pick ${want} record${want === 1 ? "" : "s"} from the shelf.`,
  ].filter(Boolean).join("\n\n");

  // The instructions and the shelf are each a cached block: the next mood on
  // this shelf pays only for the question and the answer.
  const cache = { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } } };
  const { object } = await generateObject({
    model: anthropic(MODEL),
    schema,
    abortSignal: signal,
    messages: [
      { role: "system", content: SYSTEM, ...cache },
      { role: "system", content: `The shelf (${lines.length} records):\n\n${lines.map((l) => l.text).join("\n")}`, ...cache },
      { role: "user", content: ask },
    ],
  });

  const picks: MoodPick[] = [];
  for (const p of object.picks) {
    const item = resolvePick(p, lines);
    if (!item || skip.includes(item.id) || picks.some((x) => x.id === item.id)) continue;
    picks.push({ id: item.id, reason: p.reason.trim().slice(0, 400) });
    if (picks.length === MOOD_PICKS) break;
  }
  if (!skip.length && picks.length) {
    if (kept.size > 200) kept.clear();
    kept.set(keyOf(shelf, mood), { picks, at: now() });
  }
  return picks;
}
