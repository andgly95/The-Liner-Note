// "Now spinning": the shelf tablet hears a record playing and names it.
//
// The tablet sends ~10-second clips, only when it hears sound and only as
// often as it needs to (see use-listener.ts). The Pi passes each to AudD
// (https://docs.audd.io — $5 a month for 1,000; AUDD_API_TOKEN in
// .env.local, "test" allows 10 a day), keeps nothing of the audio, and
// matches the song to a record on THIS shelf (shelf-match.ts). A match is
// logged in `spins`, the owner's own play history.
import { getDb, now } from "@/lib/db";
import { snapshotItems, storedTracks, type ShelfItem, type ShelfRow } from "@/lib/shelf";
import { matchHeard, type ShelfMatch } from "@/lib/shelf-match";

export const auddToken = () => process.env.AUDD_API_TOKEN?.trim() || null;

/* ── limits: AudD bills per request ─────────────────────────────────────── */

// A busy evening of records is ~5 requests a record; 100 a day is ~$15 a
// month at worst (the tablet backs off long before, on anything unnamed).
const PER_HOUR = 20;
const PER_DAY = Number(process.env.SHELF_LISTENS_PER_DAY) || 100;
const asked = new Map<number, number[]>();

/** Takes one of the shelf's requests, or says it's used them all. */
export function takeListen(userId: number): boolean {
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

/* ── AudD ───────────────────────────────────────────────────────────────── */

export interface Heard {
  artist: string;
  title: string;
  albums: string[];
  /** Where in the song the clip began, in seconds. */
  timecode: number | null;
}

const EXT: Record<string, string> = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/wav": "wav" };

const seconds = (tc: unknown) => {
  if (typeof tc !== "string") return null;
  const parts = tc.split(":").map(Number);
  return parts.every(Number.isFinite) ? parts.reduce((a, b) => a * 60 + b, 0) : null;
};

/** The song in a clip, or null when AudD heard nothing it knows. Throws when
 *  AudD itself fails (bad key, out of requests, down). */
export async function recognize(clip: Blob): Promise<Heard | null> {
  const token = auddToken();
  if (!token) throw new Error("No AUDD_API_TOKEN");
  const type = clip.type.split(";")[0];
  const form = new FormData();
  form.set("api_token", token);
  form.set("return", "apple_music,spotify");
  form.set("file", clip, `clip.${EXT[type] ?? "webm"}`);
  const res = await fetch("https://api.audd.io/", { method: "POST", body: form, signal: AbortSignal.timeout(25_000) });
  const body = (await res.json().catch(() => null)) as {
    status?: string;
    error?: { error_code?: number; error_message?: string };
    result?: {
      artist?: string; title?: string; album?: string; timecode?: string;
      apple_music?: { albumName?: string };
      spotify?: { album?: { name?: string } };
    } | null;
  } | null;
  if (!body || body.status !== "success") {
    const code = body?.error?.error_code;
    // 300: it couldn't fingerprint the clip (too quiet, too short) — that's
    // "heard nothing", not a fault.
    if (code === 300) return null;
    throw new Error(`AudD ${res.status} ${code ?? ""} ${body?.error?.error_message ?? ""}`.trim());
  }
  const r = body.result;
  if (!r?.artist || !r.title) return null;
  const albums = [r.album, r.apple_music?.albumName, r.spotify?.album?.name].filter((a): a is string => !!a);
  return { artist: r.artist, title: r.title, albums: Array.from(new Set(albums)), timecode: seconds(r.timecode) };
}

/** Which record on this shelf the heard song is from. */
export function findOnShelf(shelf: ShelfRow, heard: Heard): { item: ShelfItem; match: ShelfMatch } | null {
  const items = snapshotItems(shelf);
  const match = matchHeard(heard, items, storedTracks);
  const item = match && items.find((i) => i.id === match.id);
  return item && match ? { item, match } : null;
}

/* ── the play log ───────────────────────────────────────────────────────── */

// The same record heard again within this long is the same play (a re-check,
// or the side being turned over).
const SAME_PLAY = 45 * 60_000;

export function logSpin(userId: number, item: Pick<ShelfItem, "id" | "artist" | "title">, how: "heard" | "tapped") {
  const db = getDb();
  const t = now();
  const last = db
    .prepare("SELECT id, release_id, last_at FROM spins WHERE user_id = ? ORDER BY last_at DESC LIMIT 1")
    .get(userId) as { id: number; release_id: number; last_at: number } | undefined;
  if (last && last.release_id === item.id && t - last.last_at < SAME_PLAY) {
    db.prepare("UPDATE spins SET last_at = ? WHERE id = ?").run(t, last.id);
    return;
  }
  db.prepare("INSERT INTO spins (user_id, release_id, artist, title, how, started_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(userId, item.id, item.artist, item.title, how, t, t);
}

export interface Spin { releaseId: number; artist: string; title: string; how: "heard" | "tapped"; startedAt: number }

export function recentSpins(userId: number, limit = 6): Spin[] {
  return (
    getDb()
      .prepare("SELECT release_id, artist, title, how, started_at FROM spins WHERE user_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(userId, limit) as { release_id: number; artist: string; title: string; how: "heard" | "tapped"; started_at: number }[]
  ).map((r) => ({ releaseId: r.release_id, artist: r.artist, title: r.title, how: r.how, startedAt: r.started_at }));
}
