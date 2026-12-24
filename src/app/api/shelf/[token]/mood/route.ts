import { shelfForTablet, shelfOptions } from "@/lib/shelf";
import { keptPicks, pickForMood, takeMood } from "@/lib/shelf-mood";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Mood on the tablet: {mood, skip?} in, six records from this shelf out, each
// with a line on why. The tablet's code only — never the friends' link — and
// only while the owner has "Pick by mood" on.
export async function POST(req: Request, { params }: { params: { token: string } }) {
  const shelf = shelfForTablet(params.token);
  if (!shelf) return Response.json({ error: "This shelf isn't on display" }, { status: 404 });
  if (!shelfOptions(shelf).mood) return Response.json({ error: "Mood picks are off" }, { status: 409 });

  const body = await req.json().catch(() => null);
  const mood = typeof body?.mood === "string" ? body.mood.trim().replace(/\s+/g, " ").slice(0, 200) : "";
  if (!mood) return Response.json({ error: "Say a mood first" }, { status: 400 });
  const skip: number[] = Array.isArray(body?.skip) ? body.skip.filter((n: unknown) => Number.isInteger(n)).slice(0, 60) : [];

  const kept = skip.length ? null : keptPicks(shelf, mood);
  if (kept) return Response.json({ mood, picks: kept });
  if (!takeMood(shelf.user_id)) {
    return Response.json({ error: "That's a lot of moods for one day. Try again later, or pick one off the wall." }, { status: 429 });
  }

  const started = Date.now();
  try {
    const picks = await pickForMood(shelf, mood, skip, req.signal);
    console.log(`Shelf mood: ${picks.length} picks in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (!picks.length) return Response.json({ error: "Nothing on the shelf fit that. Try another mood." }, { status: 422 });
    return Response.json({ mood, picks });
  } catch (e) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    console.error("Shelf mood:", e instanceof Error ? e.message : e);
    return Response.json({ error: "The picks didn't come back. Try again in a moment." }, { status: 502 });
  }
}
