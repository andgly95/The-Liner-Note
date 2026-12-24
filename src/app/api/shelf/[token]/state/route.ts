import { shelfForTablet, shelfOptions } from "@/lib/shelf";
import { auddToken } from "@/lib/shelf-listen";

export const dynamic = "force-dynamic";

// What the tablet should be doing — the owner's options from their profile —
// small enough to ask every couple of minutes. The tablet's code only.
export async function GET(_req: Request, { params }: { params: { token: string } }) {
  const shelf = shelfForTablet(params.token);
  if (!shelf) return Response.json({ error: "This shelf isn't on display" }, { status: 404 });
  return Response.json({ options: shelfOptions(shelf), canListen: !!auddToken() }, { headers: { "Cache-Control": "no-store" } });
}
