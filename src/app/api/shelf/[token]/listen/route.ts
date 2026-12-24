import { shelfForTablet, shelfOptions } from "@/lib/shelf";
import { auddToken, findOnShelf, logSpin, recognize, takeListen } from "@/lib/shelf-listen";

export const dynamic = "force-dynamic";
export const maxDuration = 40;

const MAX_CLIP = 1_500_000; // ~10 s of compressed audio is 40–90 KB

// The tablet's microphone: one short clip in, the record it is from (if it's
// on this shelf) out. The tablet's code only — never the friends' link — and
// only while the owner has "Hear what's playing" on. The clip is passed to
// AudD and dropped; nothing of it is kept here.
export async function POST(req: Request, { params }: { params: { token: string } }) {
  const shelf = shelfForTablet(params.token);
  if (!shelf) return Response.json({ error: "This shelf isn't on display" }, { status: 404 });
  if (!shelfOptions(shelf).listen || !auddToken()) return Response.json({ error: "Listening is off" }, { status: 409 });

  const form = await req.formData().catch(() => null);
  const clip = form?.get("clip");
  if (!(clip instanceof Blob) || !clip.type.startsWith("audio/") || clip.size < 1000 || clip.size > MAX_CLIP) {
    return Response.json({ error: "Not a clip" }, { status: 400 });
  }
  if (!takeListen(shelf.user_id)) return Response.json({ error: "Enough listening for now" }, { status: 429 });

  let heard;
  try {
    heard = await recognize(clip);
  } catch (e) {
    console.error("Shelf listen:", e instanceof Error ? e.message : e);
    return Response.json({ error: "Couldn't name it right now" }, { status: 502 });
  }
  const found = heard && findOnShelf(shelf, heard);
  if (found) logSpin(shelf.user_id, found.item, "heard");
  return Response.json({
    heard: heard && { artist: heard.artist, title: heard.title },
    match: found ? { id: found.item.id, position: found.match.position, timecode: heard!.timecode } : null,
  });
}
