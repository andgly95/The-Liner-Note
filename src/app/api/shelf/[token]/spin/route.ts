import { shelfForTablet, snapshotItems } from "@/lib/shelf";
import { logSpin } from "@/lib/shelf-listen";

export const dynamic = "force-dynamic";

// "Spinning this", tapped on the tablet: into the owner's play log. A record
// on this shelf only, from the tablet's code only.
export async function POST(req: Request, { params }: { params: { token: string } }) {
  const shelf = shelfForTablet(params.token);
  if (!shelf) return Response.json({ error: "This shelf isn't on display" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const item = snapshotItems(shelf).find((i) => i.id === Number(body.id));
  if (!item) return Response.json({ error: "Not on this shelf" }, { status: 404 });
  logSpin(shelf.user_id, item, "tapped");
  return Response.json({ ok: true });
}
